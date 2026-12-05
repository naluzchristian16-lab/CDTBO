
/**
 * syncEngine.ts
 * -------------
 * Bridge between IndexedDB (local) and Firebase (cloud).
 *
 * 1. INITIAL LOAD — pulls Firestore collections into IndexedDB.
 * 2. WRITE        — writes locally first, then Firebase if online.
 * 3. FLUSH        — replays pending writes.
 * 4. REAL-TIME    — onSnapshot keeps IndexedDB updated.
 */

import {
  collection,
  doc,
  setDoc,
  deleteDoc,
  getDocs,
  onSnapshot,
  Unsubscribe,
} from "firebase/firestore";

import { db as firestore } from "../firebase";

import {
  localDb,
  enqueuePendingWrite,
  removePendingWrite,
  getAllPendingWrites,
  setLastSyncedAt,
  PendingWrite,
} from "./localDb";

import { Dexie } from "dexie";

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

export async function flushPendingWrites(): Promise<{
  flushed: number;
  failed: number;
}> {
  const queue = await getAllPendingWrites();

  let flushed = 0;
  let failed = 0;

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

  if (flushed > 0) {
    await setLastSyncedAt(new Date().toISOString());
  }

  return { flushed, failed };
}
