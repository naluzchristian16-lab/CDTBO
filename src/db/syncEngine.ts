
/**
 * syncEngine.ts
 * -------------
 * Bridge between IndexedDB (local) and Firebase (cloud).
 *
 * 1. INITIAL LOAD — safely merges Firestore into IndexedDB.
 * 2. WRITE        — writes locally first, then Firebase if online.
 * 3. FLUSH        — replays pending writes and offline shift sales.
 * 4. REAL-TIME    — onSnapshot keeps IndexedDB updated.
 * 5. SHIFT SALES  — records completed orders exactly once.
 */

import {
  collection,
  doc,
  setDoc,
  deleteDoc,
  getDocs,
  onSnapshot,
  runTransaction,
  type Unsubscribe,
} from "firebase/firestore";

import type { Table } from "dexie";

import { db as firestore } from "../firebase";

import {
  localDb,
  removePendingWrite,
  getAllPendingWrites,
  setLastSyncedAt,
  getAllPendingShiftSales,
  removePendingShiftSale,
  type PendingWrite,
  type PendingShiftSale,
} from "./localDb";

import type {
  Shift,
  LateShiftSale,
  Order,
} from "../types";

// ─── COLLECTIONS ────────────────────────────────────────────────────────────

type CollectionName =
  | "orders"
  | "ingredients"
  | "recipes"
  | "expenses"
  | "restockLog"
  | "suppliers"
  | "cashReconciliation"
  | "products"
  | "categories"
  | "shifts";

function getTable(col: CollectionName): Table<any, any> {
  const map = {
    orders: localDb.orders,
    ingredients: localDb.ingredients,
    recipes: localDb.recipes,
    expenses: localDb.expenses,
    restockLog: localDb.restockLog,
    suppliers: localDb.suppliers,
    cashReconciliation: localDb.cashReconciliations,
    products: localDb.products,
    categories: localDb.categories,
    shifts: localDb.shifts,
  };

  return map[col] as Table<any, any>;
}

let _unsubscribers: Unsubscribe[] = [];

const AUTHORITATIVE_COLLECTIONS: CollectionName[] = [
  "orders",
  "ingredients",
  "recipes",
  "expenses",
  "restockLog",
  "suppliers",
  "cashReconciliation",
  "shifts",
];

const PRESERVE_IF_EMPTY_COLLECTIONS: CollectionName[] = [
  "products",
  "categories",
];

const ALL_COLLECTIONS: CollectionName[] = [
  ...AUTHORITATIVE_COLLECTIONS,
  ...PRESERVE_IF_EMPTY_COLLECTIONS,
];

// ─── ERROR / PAYLOAD HELPERS ────────────────────────────────────────────────

/** How long to wait for Firestore before treating the network as unavailable. */
const FIRESTORE_WRITE_TIMEOUT_MS = 10_000;

/**
 * With offline persistence enabled, Firestore write promises do NOT reject when
 * the network is down — they simply never resolve until the server answers.
 * Without a timeout, one flaky-WiFi moment would freeze the sync queue forever.
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error("Firestore did not respond in time.");
      (err as Error & { code?: string }).code = "timeout";
      reject(err);
    }, ms);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * Network-type failures: stop flushing and retry later.
 * Anything else (bad data, rules rejection) is specific to one document, so we
 * skip that document and keep the rest of the queue moving.
 */
const TRANSIENT_ERROR_CODES = new Set([
  "unavailable",
  "deadline-exceeded",
  "timeout",
  "cancelled",
  "aborted",
  "resource-exhausted",
  "unauthenticated",
  "internal",
  "unknown",
]);

function isTransientError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  if (!code) return true; // e.g. "Failed to fetch" — assume network.
  return TRANSIENT_ERROR_CODES.has(code.replace(/^firestore\//, ""));
}

/** Firestore rejects `undefined` field values; drop them recursively. */
function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefined(item)) as unknown as T;
  }

  if (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const out: Record<string, unknown> = {};

    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[key] = stripUndefined(v);
    }

    return out as T;
  }

  return value;
}

// ─── PENDING WRITE HELPERS ──────────────────────────────────────────────────

/** True if this document still has an un-synced write waiting in the queue. */
export async function hasPendingWrite(
  col: string,
  docId: string
): Promise<boolean> {
  const pending = await localDb.pendingWrites
    .where("collection")
    .equals(col)
    .and((write) => write.docId === docId)
    .first();

  return !!pending;
}

async function applyFirestoreWrite(
  write: PendingWrite
): Promise<void> {
  const ref = doc(
    firestore,
    write.collection,
    write.docId
  );

  const payload = write.payload ? stripUndefined(write.payload) : undefined;

  if (write.op === "set") {
    await withTimeout(setDoc(ref, payload!), FIRESTORE_WRITE_TIMEOUT_MS);
  } else if (write.op === "update") {
    await withTimeout(
      setDoc(ref, payload!, { merge: true }),
      FIRESTORE_WRITE_TIMEOUT_MS
    );
  } else if (write.op === "delete") {
    await withTimeout(deleteDoc(ref), FIRESTORE_WRITE_TIMEOUT_MS);
  }
}

async function applyLocalWrite(
  col: CollectionName,
  docId: string,
  op: PendingWrite["op"],
  payload?: object
): Promise<void> {
  const table = getTable(col);

  if (op === "set") {
    await table.put({
      id: docId,
      ...payload,
    });
  } else if (op === "update") {
    await table.update(docId, payload as object);
  } else if (op === "delete") {
    await table.delete(docId);
  }
}

// ─── INITIAL PULL ───────────────────────────────────────────────────────────

/**
 * Merges Firebase data into IndexedDB.
 *
 * Important:
 * - Does not clear local tables.
 * - Does not overwrite documents with pending writes.
 * - Does not delete local documents that are waiting to sync.
 */
export async function pullFromFirebase(): Promise<void> {
  await Promise.all(
    ALL_COLLECTIONS.map(async (col) => {
      try {
        const snap = await getDocs(
          collection(firestore, col)
        );

        const table = getTable(col);

        const isPreserve =
          PRESERVE_IF_EMPTY_COLLECTIONS.includes(col);

        if (isPreserve && snap.empty) {
          return;
        }

        const cloudIds = new Set(
          snap.docs.map((document) => document.id)
        );

        await localDb.transaction(
          "rw",
          [table, localDb.pendingWrites],
          async () => {
            // Merge cloud documents without overwriting
            // local documents that still have pending writes.
            for (const document of snap.docs) {
              const pending = await localDb.pendingWrites
                .where("collection")
                .equals(col)
                .and((write) => write.docId === document.id)
                .first();

              if (pending) continue;

              await table.put({
                id: document.id,
                ...document.data(),
              });
            }

            // Remove local documents deleted from Firebase,
            // except documents that still have pending writes.
            const localRecords = await table.toArray();

            for (const record of localRecords) {
              if (!record.id || cloudIds.has(record.id)) {
                continue;
              }

              const pending = await localDb.pendingWrites
                .where("collection")
                .equals(col)
                .and((write) => write.docId === record.id)
                .first();

              if (!pending) {
                await table.delete(record.id);
              }
            }
          }
        );

        console.info(
          `[syncEngine] Pulled ${col}: ${snap.size} documents`
        );
      } catch (error) {
        console.error(
          `[Firestore Pull Error] Collection: ${col}`,
          error
        );

        throw error;
      }
    })
  );

  await setLastSyncedAt(new Date().toISOString());
}

// ─── REALTIME LISTENERS ─────────────────────────────────────────────────────

export function startRealtimeListeners(): void {
  stopRealtimeListeners();

  _unsubscribers = ALL_COLLECTIONS.map((col) => {
    const table = getTable(col);

    return onSnapshot(
      collection(firestore, col),

      (snap) => {
        void (async () => {
          for (const change of snap.docChanges()) {
            const docId = change.doc.id;

            try {
              await localDb.transaction(
                "rw",
                [table, localDb.pendingWrites],
                async () => {
                  // Do not let stale cloud data overwrite
                  // local changes waiting to sync.
                  const pending = await localDb.pendingWrites
                    .where("collection")
                    .equals(col)
                    .and((write) => write.docId === docId)
                    .first();

                  if (pending) {
                    return;
                  }

                  if (
                    change.type === "added" ||
                    change.type === "modified"
                  ) {
                    await table.put({
                      id: docId,
                      ...change.doc.data(),
                    });
                  } else if (change.type === "removed") {
                    await table.delete(docId);
                  }
                }
              );
            } catch (error) {
              console.error(
                `[Realtime Local Update Error] ${col}/${docId}`,
                error
              );
            }
          }
        })();
      },

      (error) => {
        console.error(
          `[Firestore Listener Error] Collection: ${col}`,
          error.code,
          error.message
        );
      }
    );
  });

  console.info(
    "[syncEngine] Realtime listeners started:",
    ALL_COLLECTIONS
  );
}

export function stopRealtimeListeners(): void {
  _unsubscribers.forEach((unsubscribe) => unsubscribe());
  _unsubscribers = [];
}

// ─── NORMAL WRITE ───────────────────────────────────────────────────────────

interface WriteArgs {
  col: CollectionName;
  docId: string;
  op: PendingWrite["op"];
  payload?: object;
  isOnline: boolean;
}

/**
 * Offline-first write ("outbox" pattern).
 *
 * 1. The local change and its queue entry are committed in ONE IndexedDB
 *    transaction — the sale is safe on this device the moment this resolves.
 * 2. If online, the queue is flushed in the background. The caller never waits
 *    on the network, so checkout stays instant even on bad WiFi.
 *
 * Because the queue entry exists while the request is in flight, a concurrent
 * pull/realtime update can never delete or overwrite a document that has not
 * reached Firestore yet, and writes for the same document stay in order.
 */
export async function syncWrite({
  col,
  docId,
  op,
  payload,
  isOnline,
}: WriteArgs): Promise<void> {
  const table = getTable(col);
  const cleanPayload = payload ? stripUndefined(payload) : undefined;

  const pendingWrite: Omit<PendingWrite, "id"> = {
    collection: col,
    docId,
    op,
    payload: cleanPayload,
    createdAt: Date.now(),
  };

  await localDb.transaction(
    "rw",
    [table, localDb.pendingWrites],
    async () => {
      await applyLocalWrite(col, docId, op, cleanPayload);
      await localDb.pendingWrites.add(pendingWrite);
    }
  );

  if (isOnline) {
    void flushPendingWrites().catch((error) => {
      console.error("[syncEngine] Background flush failed:", error);
    });
  }
}

// ─── SHIFT SALE TRANSACTION ─────────────────────────────────────────────────

/**
 * Applies a sale to its original shift.
 *
 * Marker:
 * shifts/{shiftId}/sales/{orderId}
 *
 * Marker and shift update are atomic.
 * Repeated processing cannot duplicate the sale.
 */
async function applyShiftSale(
  sale: Omit<PendingShiftSale, "id">
): Promise<Shift | null> {
  if (!sale.orderId || !sale.shiftId) {
    throw new Error(
      "Shift sale is missing orderId or shiftId."
    );
  }

  if (
    !Number.isFinite(sale.amount) ||
    sale.amount < 0
  ) {
    throw new Error("Invalid shift sale amount.");
  }

  if (
    !["cash", "gcash", "card"].includes(
      sale.paymentMethod
    )
  ) {
    throw new Error("Invalid shift sale payment method.");
  }

  const shiftRef = doc(
    firestore,
    "shifts",
    sale.shiftId
  );

  const markerRef = doc(
    firestore,
    "shifts",
    sale.shiftId,
    "sales",
    sale.orderId
  );

  return runTransaction(
    firestore,
    async (transaction) => {
      // All reads before writes.
      const markerSnap = await transaction.get(markerRef);

      if (markerSnap.exists()) {
        return null;
      }

      const shiftSnap = await transaction.get(shiftRef);

      if (!shiftSnap.exists()) {
        throw new Error(
          `Original shift not found: ${sale.shiftId}`
        );
      }

      const shift = {
        id: shiftSnap.id,
        ...shiftSnap.data(),
      } as Shift;

      const amount = sale.amount;
      const createdAt = sale.createdAt || Date.now();

      if (shift.status === "active") {
        const nextCashSales =
          Number(shift.cashSales || 0) +
          (sale.paymentMethod === "cash" ? amount : 0);

        const nextGcashSales =
          Number(shift.gcashSales || 0) +
          (sale.paymentMethod === "gcash" ? amount : 0);

        const nextCardSales =
          Number(shift.cardSales || 0) +
          (sale.paymentMethod === "card" ? amount : 0);

        const cashExpenses = (
          shift.cashExpenses || []
        ).reduce(
          (total, expense) =>
            total + Number(expense.amount || 0),
          0
        );

        const nextExpectedCash =
          Number(shift.openingCash || 0) +
          nextCashSales -
          cashExpenses;

        const updatedShift: Shift = {
          ...shift,
          cashSales: nextCashSales,
          gcashSales: nextGcashSales,
          cardSales: nextCardSales,
          expectedCash: nextExpectedCash,
        };

        transaction.update(shiftRef, {
          cashSales: nextCashSales,
          gcashSales: nextGcashSales,
          cardSales: nextCardSales,
          expectedCash: nextExpectedCash,
        });

        transaction.set(markerRef, {
          orderId: sale.orderId,
          shiftId: sale.shiftId,
          paymentMethod: sale.paymentMethod,
          amount,
          createdAt,
          recordedAt: Date.now(),
          late: false,
        });

        return updatedShift;
      }

      if (shift.status === "closed") {
        const lateSale: LateShiftSale = {
          orderId: sale.orderId,
          paymentMethod: sale.paymentMethod,
          amount,
          createdAt,
        };

        const nextLateSales = [
          ...(shift.lateSales || []),
          lateSale,
        ];

        const nextLateCashSales =
          Number(shift.lateCashSales || 0) +
          (sale.paymentMethod === "cash" ? amount : 0);

        const nextLateGcashSales =
          Number(shift.lateGcashSales || 0) +
          (sale.paymentMethod === "gcash" ? amount : 0);

        const nextLateCardSales =
          Number(shift.lateCardSales || 0) +
          (sale.paymentMethod === "card" ? amount : 0);

        const nextAdjustedExpectedCash =
          Number(shift.expectedCash || 0) +
          nextLateCashSales;

        const updatedShift: Shift = {
          ...shift,
          lateSales: nextLateSales,
          lateCashSales: nextLateCashSales,
          lateGcashSales: nextLateGcashSales,
          lateCardSales: nextLateCardSales,
          adjustedExpectedCash: nextAdjustedExpectedCash,
        };

        transaction.update(shiftRef, {
          lateSales: nextLateSales,
          lateCashSales: nextLateCashSales,
          lateGcashSales: nextLateGcashSales,
          lateCardSales: nextLateCardSales,
          adjustedExpectedCash: nextAdjustedExpectedCash,
        });

        transaction.set(markerRef, {
          orderId: sale.orderId,
          shiftId: sale.shiftId,
          paymentMethod: sale.paymentMethod,
          amount,
          createdAt,
          recordedAt: Date.now(),
          late: true,
        });

        return updatedShift;
      }

      throw new Error(
        `Invalid shift status: ${shift.status}`
      );
    }
  );
}

// ─── COMPLETE ORDER ─────────────────────────────────────────────────────────

/**
 * Completes an order and records its shift sale.
 *
 * ONLINE:
 * Order status, shift totals, and marker are committed
 * in one Firestore transaction.
 *
 * OFFLINE:
 * Order status and both pending queues are saved
 * in one IndexedDB transaction.
 */
export async function completeOrderWithShiftSale(
  orderId: string,
  isOnline: boolean
): Promise<void> {
  if (!orderId) {
    throw new Error("Order ID is required.");
  }

  // ── OFFLINE COMPLETION ──

  if (!isOnline) {
    await localDb.transaction(
      "rw",
      [
        localDb.orders,
        localDb.pendingWrites,
        localDb.pendingShiftSales,
      ],
      async () => {
        const order = await localDb.orders.get(orderId);

        if (!order) {
          throw new Error("Order not found.");
        }

        if (order.status === "completed") {
          return;
        }

        if (order.status !== "pending") {
          throw new Error(
            "This order cannot be completed."
          );
        }

        const amount = Number(order.total);

        if (!Number.isFinite(amount) || amount < 0) {
          throw new Error("Invalid order total.");
        }

        if (
          !["cash", "gcash", "card"].includes(
            order.paymentMethod
          )
        ) {
          throw new Error(
            "Invalid order payment method."
          );
        }

        const now = Date.now();

        await localDb.orders.update(orderId, {
          status: "completed",
        });

        await localDb.pendingWrites.add({
          collection: "orders",
          docId: orderId,
          op: "update",
          payload: {
            status: "completed",
          },
          createdAt: now,
        });

        if (order.shiftId) {
          const existing = await localDb.pendingShiftSales
            .where("orderId")
            .equals(orderId)
            .first();

          if (!existing) {
            await localDb.pendingShiftSales.add({
              orderId: order.id,
              shiftId: order.shiftId,
              paymentMethod: order.paymentMethod,
              amount,
              createdAt: now,
            });
          }
        }
      }
    );

    return;
  }

  // ── ONLINE COMPLETION ──

  const orderRef = doc(
    firestore,
    "orders",
    orderId
  );

  const updatedShift = await runTransaction(
    firestore,
    async (transaction): Promise<Shift | null> => {
      const orderSnap = await transaction.get(orderRef);

      if (!orderSnap.exists()) {
        throw new Error("Order not found.");
      }

      const order = {
        id: orderSnap.id,
        ...orderSnap.data(),
      } as Order;

      if (
        order.status !== "pending" &&
        order.status !== "completed"
      ) {
        throw new Error(
          "This order cannot be completed."
        );
      }

      const amount = Number(order.total);

      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error("Invalid order total.");
      }

      // Older orders without shift association remain supported.
      if (!order.shiftId) {
        if (order.status !== "completed") {
          transaction.update(orderRef, {
            status: "completed",
          });
        }

        return null;
      }

      const shiftRef = doc(
        firestore,
        "shifts",
        order.shiftId
      );

      const markerRef = doc(
        firestore,
        "shifts",
        order.shiftId,
        "sales",
        orderId
      );

      const shiftSnap = await transaction.get(shiftRef);
      const markerSnap = await transaction.get(markerRef);

      if (!shiftSnap.exists()) {
        throw new Error(
          "The shift associated with this order was not found."
        );
      }

      // Already recorded: do not increment again.
      if (markerSnap.exists()) {
        if (order.status !== "completed") {
          transaction.update(orderRef, {
            status: "completed",
          });
        }

        return null;
      }

      const shift = {
        id: shiftSnap.id,
        ...shiftSnap.data(),
      } as Shift;

      const paymentMethod = order.paymentMethod;

      if (
        !["cash", "gcash", "card"].includes(paymentMethod)
      ) {
        throw new Error(
          "Invalid order payment method."
        );
      }

      const createdAt = Date.now();

      const sale: Omit<PendingShiftSale, "id"> = {
        orderId,
        shiftId: order.shiftId,
        paymentMethod,
        amount,
        createdAt,
      };

      let nextShift: Shift;

      if (shift.status === "active") {
        const nextCashSales =
          Number(shift.cashSales || 0) +
          (paymentMethod === "cash" ? amount : 0);

        const nextGcashSales =
          Number(shift.gcashSales || 0) +
          (paymentMethod === "gcash" ? amount : 0);

        const nextCardSales =
          Number(shift.cardSales || 0) +
          (paymentMethod === "card" ? amount : 0);

        const cashExpenses = (
          shift.cashExpenses || []
        ).reduce(
          (total, expense) =>
            total + Number(expense.amount || 0),
          0
        );

        const nextExpectedCash =
          Number(shift.openingCash || 0) +
          nextCashSales -
          cashExpenses;

        nextShift = {
          ...shift,
          cashSales: nextCashSales,
          gcashSales: nextGcashSales,
          cardSales: nextCardSales,
          expectedCash: nextExpectedCash,
        };

        transaction.update(shiftRef, {
          cashSales: nextCashSales,
          gcashSales: nextGcashSales,
          cardSales: nextCardSales,
          expectedCash: nextExpectedCash,
        });
      } else if (shift.status === "closed") {
        const lateSale: LateShiftSale = {
          orderId: sale.orderId,
          paymentMethod: sale.paymentMethod,
          amount: sale.amount,
          createdAt: sale.createdAt,
        };

        const nextLateSales = [
          ...(shift.lateSales || []),
          lateSale,
        ];

        const nextLateCashSales =
          Number(shift.lateCashSales || 0) +
          (paymentMethod === "cash" ? amount : 0);

        const nextLateGcashSales =
          Number(shift.lateGcashSales || 0) +
          (paymentMethod === "gcash" ? amount : 0);

        const nextLateCardSales =
          Number(shift.lateCardSales || 0) +
          (paymentMethod === "card" ? amount : 0);

        const nextAdjustedExpectedCash =
          Number(shift.expectedCash || 0) +
          nextLateCashSales;

        nextShift = {
          ...shift,
          lateSales: nextLateSales,
          lateCashSales: nextLateCashSales,
          lateGcashSales: nextLateGcashSales,
          lateCardSales: nextLateCardSales,
          adjustedExpectedCash: nextAdjustedExpectedCash,
        };

        transaction.update(shiftRef, {
          lateSales: nextLateSales,
          lateCashSales: nextLateCashSales,
          lateGcashSales: nextLateGcashSales,
          lateCardSales: nextLateCardSales,
          adjustedExpectedCash: nextAdjustedExpectedCash,
        });
      } else {
        throw new Error(
          `Invalid shift status: ${shift.status}`
        );
      }

      if (order.status !== "completed") {
        transaction.update(orderRef, {
          status: "completed",
        });
      }

      transaction.set(markerRef, {
        orderId,
        shiftId: order.shiftId,
        paymentMethod,
        amount,
        createdAt,
        recordedAt: Date.now(),
        late: shift.status === "closed",
      });

      return nextShift;
    }
  );

  // Update local cache after Firestore transaction succeeds.
  await localDb.orders.update(orderId, {
    status: "completed",
  });

  if (updatedShift) {
    await localDb.shifts.put(updatedShift);
  }

  console.info(
    `[syncEngine] Order completed: ${orderId}`
  );
}

// ─── PENDING SHIFT SALES ────────────────────────────────────────────────────

export async function recordShiftSale(
  sale: Omit<PendingShiftSale, "id">
): Promise<void> {
  const updatedShift = await applyShiftSale(sale);

  if (updatedShift) {
    await localDb.shifts.put(updatedShift);
  }
}

export async function flushPendingShiftSales(): Promise<{
  flushed: number;
  failed: number;
}> {
  const queue = await getAllPendingShiftSales();

  let flushed = 0;
  let failed = 0;

  for (const sale of queue) {
    try {
      const updatedShift = await applyShiftSale({
        orderId: sale.orderId,
        shiftId: sale.shiftId,
        paymentMethod: sale.paymentMethod,
        amount: sale.amount,
        createdAt: sale.createdAt,
      });

      if (updatedShift) {
        await localDb.shifts.put(updatedShift);
      }

      if (sale.id !== undefined) {
        await removePendingShiftSale(sale.id);
      }

      flushed++;
    } catch (error) {
      console.error(
        `[Shift Sale Flush Error] Order: ${sale.orderId}, Shift: ${sale.shiftId}`,
        error
      );

      failed++;

      // Network problem: stop and retry later.
      // Problem with this one sale only (e.g. shift missing): keep it queued
      // for review but let the other sales through.
      if (isTransientError(error)) break;
    }
  }

  return { flushed, failed };
}

// ─── PENDING WRITE FLUSH ────────────────────────────────────────────────────

interface FlushResult {
  flushed: number;
  failed: number;
}

let flushPromise: Promise<FlushResult> | null = null;

/**
 * Sends everything in the offline queue to Firestore, oldest first.
 *
 * Only one flush runs at a time. A caller that arrives mid-flush waits for it
 * and then runs again, so writes queued in the meantime are never left behind
 * and callers that `await` this (end shift, complete order) really do wait for
 * their data to be synced.
 */
export function flushPendingWrites(): Promise<FlushResult> {
  if (flushPromise) {
    return flushPromise
      .catch(() => undefined)
      .then(() => flushPendingWrites());
  }

  const run = runFlush().finally(() => {
    flushPromise = null;
  });

  flushPromise = run;
  return run;
}

async function runFlush(): Promise<FlushResult> {
  let flushed = 0;
  let failed = 0;
  let networkDown = false;

  // Documents whose write failed for a non-network reason. Later writes to the
  // same document are skipped (to keep order) but other documents continue.
  const blockedDocs = new Set<string>();

  const queue = await getAllPendingWrites();

  for (const write of queue) {
    const key = `${write.collection}/${write.docId}`;

    if (blockedDocs.has(key)) continue;

    try {
      await applyFirestoreWrite(write);

      if (write.id !== undefined) {
        await removePendingWrite(write.id);
      }

      flushed++;
    } catch (error) {
      console.error(
        `[Firestore Flush Error] Collection: ${write.collection}, Document: ${write.docId}`,
        error
      );

      failed++;

      if (isTransientError(error)) {
        networkDown = true;
        break;
      }

      blockedDocs.add(key);
    }
  }

  // Shift sales are independent of ordinary writes, so only a network outage
  // (not one bad document) holds them back.
  if (!networkDown) {
    const shiftSalesResult = await flushPendingShiftSales();

    flushed += shiftSalesResult.flushed;
    failed += shiftSalesResult.failed;
  }

  if (flushed > 0) {
    await setLastSyncedAt(new Date().toISOString());
  }

  return { flushed, failed };
}
