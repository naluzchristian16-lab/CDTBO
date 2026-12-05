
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
  Unsubscribe,
} from "firebase/firestore";

import Dexie, { Table } from "dexie";

import { db as firestore } from "../firebase";

import {
  localDb,
  enqueuePendingWrite,
  removePendingWrite,
  getAllPendingWrites,
  setLastSyncedAt,
  getAllPendingShiftSales,
  removePendingShiftSale,
  PendingWrite,
  PendingShiftSale,
} from "./localDb";

import {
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

// ─── PENDING WRITE HELPERS ──────────────────────────────────────────────────

async function hasPendingWrite(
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

  if (write.op === "set") {
    await setDoc(ref, write.payload!);
  } else if (write.op === "update") {
    await setDoc(ref, write.payload!, {
      merge: true,
    });
  } else if (write.op === "delete") {
    await deleteDoc(ref);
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

export async function syncWrite({
  col,
  docId,
  op,
  payload,
  isOnline,
}: WriteArgs): Promise<void> {
  const pendingWrite: Omit<PendingWrite, "id"> = {
    collection: col,
    docId,
    op,
    payload,
    createdAt: Date.now(),
  };

  // OFFLINE:
  // Local change and pending queue are atomic.
  if (!isOnline) {
    const table = getTable(col);

    await localDb.transaction(
      "rw",
      [table, localDb.pendingWrites],
      async () => {
        await applyLocalWrite(
          col,
          docId,
          op,
          payload
        );

        await localDb.pendingWrites.add(pendingWrite);
      }
    );

    return;
  }

  // ONLINE:
  // If an older write for this document is waiting,
  // queue this write behind it instead of bypassing it.
  const hasOlderPending = await hasPendingWrite(
    col,
    docId
  );

  if (hasOlderPending) {
    await enqueuePendingWrite(pendingWrite);

    await applyLocalWrite(
      col,
      docId,
      op,
      payload
    );

    await flushPendingWrites();

    return;
  }

  // Normal online write.
  await applyLocalWrite(
    col,
    docId,
    op,
    payload
  );

  try {
    await applyFirestoreWrite({
      ...pendingWrite,
    });

    console.info(
      `[syncEngine] Firebase write successful: ${col}/${docId}`
    );
  } catch (error) {
    console.error(
      `[Firestore Write Error] Collection: ${col}, Document: ${docId}`,
      error
    );

    await enqueuePendingWrite(pendingWrite);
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
      break;
    }
  }

  return { flushed, failed };
}

// ─── PENDING WRITE FLUSH ────────────────────────────────────────────────────

let flushInProgress = false;

export async function flushPendingWrites(): Promise<{
  flushed: number;
  failed: number;
}> {
  // Prevent two devices in the same browser from running
  // overlapping flush operations.
  if (flushInProgress) {
    return {
      flushed: 0,
      failed: 0,
    };
  }

  flushInProgress = true;

  let flushed = 0;
  let failed = 0;

  try {
    // Always fetch the current queue in chronological order.
    const queue = await getAllPendingWrites();

    for (const write of queue) {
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
        break;
      }
    }

    // Process shift sales only when all normal writes succeeded.
    if (failed === 0) {
      const shiftSalesResult =
        await flushPendingShiftSales();

      flushed += shiftSalesResult.flushed;
      failed += shiftSalesResult.failed;
    }

    if (flushed > 0) {
      await setLastSyncedAt(
        new Date().toISOString()
      );
    }

    return {
      flushed,
      failed,
    };
  } finally {
    flushInProgress = false;
  }
}
