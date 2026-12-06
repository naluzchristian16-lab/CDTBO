
import Dexie from "dexie";
import type { Table } from "dexie";
import {
  Order,
  Ingredient,
  Recipe,
  Expense,
  RestockEntry,
  Supplier,
  CashReconciliation,
  Product,
  Shift,
  PaymentMethod,
} from "../types";

export type WriteOp = "set" | "update" | "delete";

export interface PendingWrite {
  id?: number;
  collection: string;
  docId: string;
  op: WriteOp;
  payload?: object;
  createdAt: number;
}

// Offline sales event waiting to be recorded in its shift.
export interface PendingShiftSale {
  id?: number;
  orderId: string;
  shiftId: string;
  paymentMethod: PaymentMethod;
  amount: number;
  createdAt: number;
}

class BrewPosDb extends Dexie {
  orders!: Table<Order>;
  ingredients!: Table<Ingredient>;
  recipes!: Table<Recipe>;
  expenses!: Table<Expense>;
  restockLog!: Table<RestockEntry>;
  suppliers!: Table<Supplier>;
  cashReconciliations!: Table<CashReconciliation>;
  pendingWrites!: Table<PendingWrite>;
  pendingShiftSales!: Table<PendingShiftSale>;
  meta!: Table<{ key: string; value: string }>;

  // Dynamic product catalog
  products!: Table<Product>;
  categories!: Table<{ id: string; name: string; sortOrder: number }>;

  // Shift management
  shifts!: Table<Shift>;

  constructor() {
    super("BrewPosDb");

    // Version 1
    this.version(1).stores({
      orders: "id, status, createdAt, deviceId",
      ingredients: "id, name",
      recipes: "id, productId",
      expenses: "id, date, category, createdAt",
      restockLog: "id, ingredientId, date, createdAt",
      suppliers: "id, name",
      cashReconciliations: "id, date",
      pendingWrites: "++id, collection, docId, createdAt",
      meta: "key",
    });

    // Version 2
    this.version(2).stores({
      orders: "id, status, createdAt, deviceId",
      ingredients: "id, name",
      recipes: "id, productId",
      expenses: "id, date, category, createdAt",
      restockLog: "id, ingredientId, date, createdAt",
      suppliers: "id, name",
      cashReconciliations: "id, date",
      pendingWrites: "++id, collection, docId, createdAt",
      meta: "key",
    });

    // Version 3: Dynamic product and category tables
    this.version(3).stores({
      orders: "id, status, createdAt, deviceId",
      ingredients: "id, name",
      recipes: "id, productId",
      expenses: "id, date, category, createdAt",
      restockLog: "id, ingredientId, date, createdAt",
      suppliers: "id, name",
      cashReconciliations: "id, date",
      pendingWrites: "++id, collection, docId, createdAt",
      meta: "key",
      products: "id, name, category",
      categories: "id, name, sortOrder",
    });

    // Version 4: Shift management
    this.version(4).stores({
      orders: "id, status, createdAt, deviceId",
      ingredients: "id, name",
      recipes: "id, productId",
      expenses: "id, date, category, createdAt",
      restockLog: "id, ingredientId, date, createdAt",
      suppliers: "id, name",
      cashReconciliations: "id, date",
      pendingWrites: "++id, collection, docId, createdAt",
      meta: "key",
      products: "id, name, category",
      categories: "id, name, sortOrder",
      shifts: "id, status, startedAt",
    });

    // Version 5: Offline shift sales queue
    this.version(5).stores({
      orders: "id, status, createdAt, deviceId",
      ingredients: "id, name",
      recipes: "id, productId",
      expenses: "id, date, category, createdAt",
      restockLog: "id, ingredientId, date, createdAt",
      suppliers: "id, name",
      cashReconciliations: "id, date",
      pendingWrites: "++id, collection, docId, createdAt",
      pendingShiftSales: "++id, &orderId, shiftId, createdAt",
      meta: "key",
      products: "id, name, category",
      categories: "id, name, sortOrder",
      shifts: "id, status, startedAt",
    });
  }
}

export const localDb = new BrewPosDb();

// ─── LAST SYNCED ───────────────────────────────────────────────────────────

export async function getLastSyncedAt(): Promise<string | null> {
  const row = await localDb.meta.get("lastSyncedAt");
  return row?.value ?? null;
}

export async function setLastSyncedAt(iso: string) {
  await localDb.meta.put({
    key: "lastSyncedAt",
    value: iso,
  });
}

// ─── PENDING WRITES ────────────────────────────────────────────────────────

export async function enqueuePendingWrite(
  write: Omit<PendingWrite, "id">
) {
  await localDb.pendingWrites.add(write);
}

export async function removePendingWrite(id: number) {
  await localDb.pendingWrites.delete(id);
}

export async function getAllPendingWrites(): Promise<PendingWrite[]> {
  // Primary-key (auto-increment) order = exact insertion order. Safer than
  // ordering by timestamp, which can tie or go backwards if the clock changes.
  return localDb.pendingWrites.toArray();
}

// ─── PENDING SHIFT SALES ───────────────────────────────────────────────────

export async function enqueuePendingShiftSale(
  sale: Omit<PendingShiftSale, "id">
) {
  const existing = await localDb.pendingShiftSales
    .where("orderId")
    .equals(sale.orderId)
    .first();

  if (existing) return existing.id;

  return localDb.pendingShiftSales.add(sale);
}

export async function removePendingShiftSale(id: number) {
  await localDb.pendingShiftSales.delete(id);
}

export async function getAllPendingShiftSales(): Promise<
  PendingShiftSale[]
> {
  return localDb.pendingShiftSales
    .orderBy("createdAt")
    .toArray();
}
