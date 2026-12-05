
/**
 * syncEngine.ts
 * -------------
 * Bridge between IndexedDB (local) and Firebase (cloud).
 *
 * 1. INITIAL LOAD — pulls Firestore collections into IndexedDB.
 * 2. WRITE        — writes locally first, then Firebase if online.
 * 3. FLUSH        — replays pending writes and offline shift sales.
 * 4. REAL-TIME    — onSnapshot keeps IndexedDB updated.
 * 5. SHIFT SALES  — records sales exactly once using Firestore transactions.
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
  getAllPendingShiftSales,
  removePendingShiftSale,
  PendingWrite,
  PendingShiftSale,
} from "./localDb";

import { Dexie } from "dexie";
import { Shift, LateShiftSale } from "../types";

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

    // Firestore uses singular; Dexie table remains plural.
    cashReconciliation: localDb.cashReconciliations,

    products: localDb.products,
    categories: localDb.categories,

    // Shift management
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

// ─── SHIFT SALE PROCESSING ──────────────────────────────────────────────────

/**
 * Records one completed order against its original shift.
 *
 * Marker path:
 * shifts/{shiftId}/sales/{orderId}
 *
 * The marker and shift update are committed in one Firestore transaction.
 * This prevents duplicate sales when synchronization retries.
 *
 * Active shift:
 * - Updates regular payment totals.
 * - Updates expectedCash for cash sales.
 *
 * Closed shift:
 * - Adds the order to lateSales.
 * - Updates late payment totals.
 * - Updates adjustedExpectedCash for late cash sales.
 * - Preserves original expectedCash, actualCash and difference.
 */
async function applyShiftSale(
  sale: Omit<PendingShiftSale, "id">
): Promise<void> {
  if (!sale.orderId || !sale.shiftId) {
    throw new Error("Shift sale is missing orderId or shiftId.");
  }

  if (
    !Number.isFinite(sale.amount) ||
    sale.amount <= 0
  ) {
    throw new Error("Shift sale amount must be greater than zero.");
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

  let updatedShift: Shift | null = null;

  await runTransaction(firestore, async (transaction) => {
    // Check the unique order marker first.
    const markerSnap = await transaction.get(markerRef);

    // This order was already recorded.
    if (markerSnap.exists()) {
      return;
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
    const isLate = shift.status === "closed";

    if (shift.status !== "active" && !isLate) {
      throw new Error(
        `Invalid shift status: ${shift.status}`
      );
    }

    const createdAt = sale.createdAt || Date.now();

    if (!isLate) {
      // ── Active shift ──

      const nextCashSales =
        Number(shift.cashSales || 0) +
        (sale.paymentMethod === "cash" ? amount : 0);

      const nextGcashSales =
        Number(shift.gcashSales || 0) +
        (sale.paymentMethod === "gcash" ? amount : 0);

      const nextCardSales =
        Number(shift.cardSales || 0) +
        (sale.paymentMethod === "card" ? amount : 0);

      const nextExpectedCash =
        Number(shift.openingCash || 0) +
        nextCashSales -
        (shift.cashExpenses || []).reduce(
          (total, expense) =>
            total + Number(expense.amount || 0),
          0
        );

      updatedShift = {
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
    } else {
      // ── Closed shift: late offline sale ──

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

      // Keep the original closing reconciliation unchanged.
      const nextAdjustedExpectedCash =
        Number(shift.expectedCash || 0) +
        nextLateCashSales;

      updatedShift = {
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
    }

    // Create the idempotency marker atomically with the shift update.
    transaction.set(markerRef, {
      orderId: sale.orderId,
      shiftId: sale.shiftId,
      paymentMethod: sale.paymentMethod,
      amount,
      createdAt,
      recordedAt: Date.now(),
      late: isLate,
    });
  });

  // Update the local shift cache after the Firestore transaction succeeds.
  // Realtime listeners will also receive the cloud update.
  if (updatedShift) {
    await localDb.shifts.put(updatedShift);
  }

  console.info(
    `[syncEngine] Shift sale recorded: ${sale.orderId} -> ${sale.shiftId}`
  );
}

/**
 * Public method for recording a sale immediately while online.
 * The caller should enqueue the sale if this function fails.
 */
export async function recordShiftSale(
  sale: Omit<PendingShiftSale, "id">
): Promise<void> {
  await applyShiftSale(sale);
}

/**
 * Replays offline shift sales.
 *
 * A failed sale remains in IndexedDB for the next retry.
 * Processing stops at the first failure to preserve queue order.
 */
export async function flushPendingShiftSales(): Promise<{
  flushed: number;
  failed: number;
}> {
  const queue = await getAllPendingShiftSales();

  let flushed = 0;
  let failed = 0;

  for (const sale of queue) {
    try {
      await applyShiftSale({
        orderId: sale.orderId,
        shiftId: sale.shiftId,
        paymentMethod: sale.paymentMethod,
        amount: sale.amount,
        createdAt: sale.createdAt,
      });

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

  // Process offline shift sales after normal pending writes.
  const shiftSalesResult =
    await flushPendingShiftSales();

  flushed += shiftSalesResult.flushed;
  failed += shiftSalesResult.failed;

  if (flushed > 0) {
    await setLastSyncedAt(new Date().toISOString());
  }

  return { flushed, failed };
}
