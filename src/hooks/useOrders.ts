
import { useLiveQuery } from "dexie-react-hooks";
import { doc, runTransaction } from "firebase/firestore";
import { v4 as uuidv4 } from "uuid";

import { localDb } from "../db/localDb";
import { syncWrite } from "../db/syncEngine";
import { useOnlineStatus } from "./useOnlineStatus";
import { db } from "../firebase";

import {
  Order,
  CartItem,
  OrderType,
  PaymentMethod,
  Shift,
} from "../types";

export function useOrders() {
  const isOnline = useOnlineStatus();

  // ── Live query from IndexedDB — works offline ─────────────────────────────
  // undefined = Dexie still resolving; [] = resolved but empty (no orders yet)
  const rawOrders = useLiveQuery(
    () => localDb.orders.orderBy("createdAt").reverse().toArray(),
    []
  );

  const orders: Order[] = rawOrders ?? [];

  // loading is true ONLY while Dexie hasn't resolved yet
  const loading = rawOrders === undefined;

  // ── WRITE OPS ────────────────────────────────────────────────────────────

  const placeOrder = async (payload: {
    orderNumber: string;
    deviceId: string;
    items: CartItem[];
    orderType: OrderType;
    paymentMethod: PaymentMethod;
    deliveryFee: number;
    discount: number;
    cash: number;
    total: number;
    shiftId?: string;
  }) => {
    const id = uuidv4();

    const order: Order = {
      id,
      ...payload,
      status: "pending",
      createdAt: Date.now(),
    };

    await syncWrite({
      col: "orders",
      docId: id,
      op: "set",
      payload: order,
      isOnline,
    });

    return id;
  };

  // ── MARK COMPLETE ────────────────────────────────────────────────────────
  // Online: update order and shift sales atomically.
  // Offline: preserve the existing queued sync behavior.

  const markComplete = async (orderId: string) => {
    if (!isOnline) {
      return syncWrite({
        col: "orders",
        docId: orderId,
        op: "update",
        payload: { status: "completed" },
        isOnline,
      });
    }

    const orderRef = doc(db, "orders", orderId);

    return runTransaction(db, async transaction => {
      const orderSnapshot = await transaction.get(orderRef);

      if (!orderSnapshot.exists()) {
        throw new Error("Order not found.");
      }

      const order = orderSnapshot.data() as Order;

      // Prevent duplicate sales recording.
      if (order.status === "completed") {
        return;
      }

      if (order.status !== "pending") {
        throw new Error("This order cannot be completed.");
      }

      const shiftId = order.shiftId;

      // Orders without a shift ID remain compatible with older records.
      if (!shiftId) {
        transaction.update(orderRef, {
          status: "completed",
        });

        return;
      }

      const shiftRef = doc(db, "shifts", shiftId);
      const shiftSnapshot = await transaction.get(shiftRef);

      if (!shiftSnapshot.exists()) {
        throw new Error("The shift associated with this order was not found.");
      }

      const shift = shiftSnapshot.data() as Shift;
      const amount = Number(order.total);

      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error("Invalid order total.");
      }

      const paymentMethod = String(order.paymentMethod)
        .toLowerCase()
        .trim();

      let salesField: "cashSales" | "gcashSales" | "cardSales";

      if (paymentMethod.includes("gcash")) {
        salesField = "gcashSales";
      } else if (
        paymentMethod.includes("card") ||
        paymentMethod.includes("debit") ||
        paymentMethod.includes("credit")
      ) {
        salesField = "cardSales";
      } else {
        salesField = "cashSales";
      }

      const updatedSales = (shift[salesField] ?? 0) + amount;

      const cashExpenses = (shift.cashExpenses ?? []).reduce(
        (total, expense) => total + expense.amount,
        0
      );

      const expectedCash =
        shift.openingCash +
        (salesField === "cashSales" ? amount : 0) +
        shift.cashSales -
        cashExpenses;

      transaction.update(orderRef, {
        status: "completed",
      });

      transaction.update(shiftRef, {
        [salesField]: updatedSales,
        expectedCash,
        ...(shift.status === "closed"
          ? {
              difference: shift.actualCash - expectedCash,
            }
          : {}),
      });
    });
  };

  // ── VOID ORDER ───────────────────────────────────────────────────────────

  const voidOrder = async (orderId: string) =>
    syncWrite({
      col: "orders",
      docId: orderId,
      op: "update",
      payload: { status: "voided" },
      isOnline,
    });

  // ── DERIVED ──────────────────────────────────────────────────────────────

  const activeOrders = orders
    .filter(o => o.status === "pending")
    .sort((a, b) => a.createdAt - b.createdAt);

  const completedOrders = orders.filter(
    o => o.status === "completed"
  );

  const todayStr = new Date().toDateString();

  const todayCompleted = completedOrders.filter(
    o => new Date(o.createdAt).toDateString() === todayStr
  );

  const todayRevenue = todayCompleted.reduce(
    (s, o) => s + o.total,
    0
  );

  return {
    orders,
    loading,
    activeOrders,
    completedOrders,
    todayCompleted,
    todayRevenue,
    placeOrder,
    markComplete,
    voidOrder,
  };
}
