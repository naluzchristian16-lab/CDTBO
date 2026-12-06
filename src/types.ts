
// ─── Product / Cart ───────────────────────────────────────────────────────────

export interface ProductSize {
  label: string;
  price: number;
}

export interface Product {
  id: string;
  name: string;
  category: string;
  coffee: boolean;
  singleSize?: boolean;
  size?: ProductSize;
  sizes?: ProductSize[];
}

export interface CartItem extends Product {
  qty: number;
  sizeType: string;
  price: number;
  addons: string[];
}

// ─── Orders ───────────────────────────────────────────────────────────────────

export type OrderStatus = "pending" | "completed" | "voided";
export type OrderType = "dine-in" | "pickup" | "delivery";
export type PaymentMethod = "cash" | "gcash" | "card";

export interface Order {
  id: string;
  orderNumber: string;
  deviceId: string;
  items: CartItem[];
  orderType: OrderType;
  paymentMethod: PaymentMethod;
  deliveryFee: number;
  discount: number;
  cash: number;
  total: number;
  status: OrderStatus;

  createdAt: number;

  // Associates the sale with a shift.
  shiftId?: string;
}

// ─── Inventory ────────────────────────────────────────────────────────────────

/**
 * How bulk-purchase conversion works:
 *
 * Two-level example (Emborg Milk):
 *   purchaseUnitName = "Case"
 *   purchaseUnitQty  = 12
 *   subUnitName      = "Carton"
 *   subUnitQty       = 1000
 *   unit             = "ml"
 *   purchasePrice    = ₱2,400
 *
 *   costPerUnit (ml) = 2400 ÷ 12 ÷ 1000 = ₱0.20 per ml
 *
 * One-level example (Strawberry Jam):
 *   purchaseUnitName = "Jar"
 *   purchaseUnitQty  = 1
 *   subUnitName      = ""
 *   subUnitQty       = 3500
 *   unit             = "g"
 *   purchasePrice    = ₱350
 *
 *   costPerUnit (g) = 350 ÷ 1 ÷ 3500 = ₱0.10 per g
 *
 * Simple example (cups):
 *   purchaseUnitName = "Pack"
 *   purchaseUnitQty  = 100
 *   subUnitName      = ""
 *   subUnitQty       = 1
 *   unit             = "pcs"
 *   purchasePrice    = ₱50
 *
 *   costPerUnit (pcs) = 50 ÷ 100 ÷ 1 = ₱0.50 per pcs
 */

export interface Ingredient {
  id: string;
  name: string;

  // Usage unit
  unit: string;
  stock: number;
  costPerUnit: number;
  lowStockThreshold: number;

  // Purchase / bulk info
  purchaseUnitName: string;
  purchaseUnitQty: number;
  subUnitName: string;
  subUnitQty: number;
  purchasePrice: number;
}

// ─── Recipes ──────────────────────────────────────────────────────────────────

export interface RecipeIngredient {
  ingredientId: string;
  qty: number;
}

export interface Recipe {
  id: string;
  productId: string;
  ingredients: RecipeIngredient[];
}

// ─── Suppliers ─────────────────────────────────────────────────────────────────

export interface Supplier {
  id: string;
  name: string;
  contact: string;
  notes: string;
}

// ─── Restock Log ──────────────────────────────────────────────────────────────

export interface RestockEntry {
  id: string;
  ingredientId: string;
  supplierId: string;
  qtyAdded: number;
  purchaseUnitsAdded: number;
  costPerUnit: number;
  totalCost: number;
  date: string;
  notes: string;
  createdAt: number;
}

// ─── Expenses ─────────────────────────────────────────────────────────────────

export interface Expense {
  id: string;
  date: string;
  category: string;
  description: string;
  amount: number;
  createdAt: number;

  // Set when the expense was paid from a shift's cash drawer.
  shiftId?: string;
  shiftExpenseId?: string;
}

// ─── Cash Reconciliation ──────────────────────────────────────────────────────

export interface CashReconciliation {
  id: string;
  date: string;
  expectedCash: number;
  actualCash: number;
  difference: number;
  notes: string;
  submittedBy: string;
  createdAt: number;
}

// ─── Shift Management ─────────────────────────────────────────────────────────

export type ShiftStatus = "active" | "closed";

export interface CashDenomination {
  denomination: number;
  quantity: number;
  subtotal: number;
}

export interface CashAddition {
  id: string;
  amount: number;
  description: string;
  createdAt: number;
}

export interface CashExpenseEntry {
  id: string;
  amount: number;
  description: string;
  createdAt: number;
}

// Records a sale synced after its original shift was already closed.
export interface LateShiftSale {
  orderId: string;
  paymentMethod: PaymentMethod;
  amount: number;
  createdAt: number;
}

export interface Shift {
  id: string;
  status: ShiftStatus;

  // Opening cash
  startingCash: number;
  cashAdditions: CashAddition[];
  openingCash: number;

  // Regular shift sales
  cashSales: number;
  gcashSales: number;
  cardSales: number;
  cashExpenses: CashExpenseEntry[];

  // Closing cash
  expectedCash: number;
  denominations: CashDenomination[];
  actualCash: number;
  difference: number;

  // Audit information
  startedBy: string;
  startedAt: number;
  endedBy?: string;
  endedAt?: number;
  notes?: string;

  // Late offline sales
  // Optional for compatibility with existing Firestore records.
  lateSales?: LateShiftSale[];
  lateCashSales?: number;
  lateGcashSales?: number;
  lateCardSales?: number;

  // Original expectedCash + lateCashSales.
  // Does not overwrite the original closing reconciliation.
  adjustedExpectedCash?: number;
}

// ─── Analytics helpers ─────────────────────────────────────────────────────────

export interface DrinkStat {
  productId: string;
  name: string;
  qtySold: number;
  revenue: number;
  avgMargin: number;
}

export interface DailyStat {
  date: string;
  revenue: number;
  cogs: number;
  expenses: number;
  netProfit: number;
  orderCount: number;
  cupsCount: number;
}

// ─── Unit conversion helper ────────────────────────────────────────────────────

/**
 * Compute cost per usage unit from bulk purchase info.
 */
export function computeCostPerUnit(
  purchasePrice: number,
  purchaseUnitQty: number,
  subUnitQty: number
): number {
  const totalUsageUnits = purchaseUnitQty * subUnitQty;
  if (!totalUsageUnits) return 0;
  return purchasePrice / totalUsageUnits;
}

/**
 * Compute how many usage units are added when purchasing N purchase units.
 */
export function purchaseUnitsToUsageUnits(
  purchaseUnitsAdded: number,
  purchaseUnitQty: number,
  subUnitQty: number
): number {
  return purchaseUnitsAdded * purchaseUnitQty * subUnitQty;
}
