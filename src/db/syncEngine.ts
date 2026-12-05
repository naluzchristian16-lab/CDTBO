
/**
 * syncEngine.ts
 * -------------
 * Bridge between IndexedDB (local) and Firebase (cloud).
 *
 * 1. INITIAL LOAD — pulls Firestore collections into IndexedDB.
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

import { db as firestore } from "../firebase";

import {
  localDb,
  enqueuePendingWrite,
  removePendingWrite,
  getAllPendingWrites,
  setLastSyncedAt,
  enqueuePendingShiftSale,
  getAllPendingShiftSales,
  removePendingShiftSale,
  PendingWrite,
  PendingShiftSale,
} from "./localDb";

import { Dexie } from "dexie";
import {
  Shift,
  LateShiftSale,
  Order,
} from "../types";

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

function getTable(col: CollectionName) {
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
  } as const;

  return map[col];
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

// ─── INITIAL PULL ───────────────────────────────────────────────────────────

export async function pullFromFirebase(): Promise<void> {
  await Promise.all(
    ALL_COLLECTIONS.map(async (col) => {
      try {
        const snap = await getDocs(collection(firestore, col));
        const table = getTable(col);

        const isPreserve =
          PRESERVE_IF_EMPTY_COLLECTIONS.includes(col);

        if (isPreserve && snap.empty) return;

        await localDb.transaction(
          "rw",
          table as Dexie.Table,
          async () => {
            await (table as Dexie.Table).clear();

            if (!snap.empty) {
              await (table as Dexie.Table).bulkPut(
                snap.docs.map((d) => ({
                  id: d.id,
                  ...d.data(),
                }))
              );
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
        snap.docChanges().forEach((change) => {
          const data = {
            id: change.doc.id,
            ...change.doc.data(),
          };

          if (
            change.type === "added" ||
            change.type === "modified"
          ) {
            (table as Dexie.Table).put(data);
          } else if (change.type === "removed") {
            (table as Dexie.Table).delete(change.doc.id);
          }
        });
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
}: WriteArgs) {
  const table = getTable(col);

  // Always write locally first.
  if (op === "set") {
    await (table as Dexie.Table).put({
      id: docId,
      ...payload,
    });
  } else if (op === "update") {
    await (table as Dexie.Table).update(
      docId,
      payload as object
    );
  } else if (op === "delete") {
    await (table as Dexie.Table).delete(docId);
  }

  const pendingWrite = {
    collection: col,
    docId,
    op,
    payload,
    createdAt: Date.now(),
  };

  if (isOnline) {
    try {
      const ref = doc(firestore, col, docId);

      if (op === "set") {
        await setDoc(ref, payload!);
      } else if (op === "update") {
        await setDoc(ref, payload!, { merge: true });
      } else if (op === "delete") {
        await deleteDoc(ref);
      }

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
  } else {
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
 * The marker and shift update are atomic.
 * Repeated processing cannot duplicate the sale.
 */
async function applyShiftSale(
  sale: Omit<PendingShiftSale, "id">
): Promise<Shift | null> {
  if (!sale.orderId || !sale.shiftId) {
    throw new Error("Shift sale is missing orderId or shiftId.");
  }

  if (
    !Number.isFinite(sale.amount) ||
    sale.amount < 0
  ) {
    throw new Error("Invalid shift sale amount.");
  }

  if (
    !["cash", "gcash", "card"].includes(sale.paymentMethod)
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

  return runTransaction(firestore, async (transaction) => {
    // All reads must happen before writes.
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
  });
}

// ─── COMPLETE ORDER ─────────────────────────────────────────────────────────

/**
 * Completes an order and records its shift sale.
 *
 * ONLINE:
 * Order status, shift totals, and idempotency marker
 * are committed in one Firestore transaction.
 *
 * OFFLINE:
 * Order status and pending queues are saved in one
 * IndexedDB transaction.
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
          throw new Error("This order cannot be completed.");
        }

        const now = Date.now();

        await localDb.orders.update(orderId, {
          status: "completed",
        });

        // Queue the order status update.
        await localDb.pendingWrites.add({
          collection: "orders",
          docId: orderId,
          op: "update",
          payload: {
            status: "completed",
          },
          createdAt: now,
        });

        // Queue the sale separately.
        // Unique orderId index prevents duplicate queue entries.
        if (order.shiftId) {
          await enqueuePendingShiftSale({
            orderId: order.id,
            shiftId: order.shiftId,
            paymentMethod: order.paymentMethod,
            amount: Number(order.total),
            createdAt: now,
          });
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

      if (order.status === "completed") {
        return null;
      }

      if (order.status !== "pending") {
        throw new Error("This order cannot be completed.");
      }

      const amount = Number(order.total);

      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error("Invalid order total.");
      }

      // Older orders without shift association remain supported.
      if (!order.shiftId) {
        transaction.update(orderRef, {
          status: "completed",
        });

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

      // Read both documents before any writes.
      const shiftSnap = await transaction.get(shiftRef);
      const markerSnap = await transaction.get(markerRef);

      if (!shiftSnap.exists()) {
        throw new Error(
          "The shift associated with this order was not found."
        );
      }

      const shift = {
        id: shiftSnap.id,
        ...shiftSnap.data(),
      } as Shift;

      // If marker already exists, complete the order without
      // adding the sale a second time.
      if (markerSnap.exists()) {
        transaction.update(orderRef, {
          status: "completed",
        });

        return null;
      }

      const paymentMethod = order.paymentMethod;

      const sale: Omit<PendingShiftSale, "id"> = {
        orderId,
        shiftId: order.shiftId,
        paymentMethod,
        amount,
        createdAt: Date.now(),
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

      transaction.update(orderRef, {
        status: "completed",
      });

      // Unique marker is written atomically with the sale.
      transaction.set(markerRef, {
        orderId,
        shiftId: order.shiftId,
        paymentMethod,
        amount,
        createdAt: sale.createdAt,
        recordedAt: Date.now(),
        late: shift.status === "closed",
      });

      return nextShift;
    }
  );

  // Update local cache after the transaction succeeds.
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

export async function flushPendingWrites(): Promise<{
  flushed: number;
  failed: number;
}> {
  const queue = await getAllPendingWrites();

  let flushed = 0;
  let failed = 0;

  // Process normal writes first.
  for (const write of queue) {
    try {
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

      await removePendingWrite(write.id!);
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

  // Do not process shift sales if an earlier normal write failed.
  // This keeps the order status write ahead of its sales event.
  if (failed === 0) {
    const shiftSalesResult =
      await flushPendingShiftSales();

    flushed += shiftSalesResult.flushed;
    failed += shiftSalesResult.failed;
  }

  if (flushed > 0) {
    await setLastSyncedAt(new Date().toISOString());
  }

  return { flushed, failed };
}
