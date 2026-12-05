
import { useLiveQuery } from "dexie-react-hooks";
import { doc, runTransaction } from "firebase/firestore";
import { v4 as uuidv4 } from "uuid";

import {
  localDb,
  enqueuePendingShiftSale,
} from "../db/localDb";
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

  // ── LIVE QUERY ───────────────────────────────────────────────────────────

  const rawOrders = useLiveQuery(
    () => localDb.orders.orderBy("createdAt").reverse().toArray(),
    []
  );

  const orders: Order[] = rawOrders ?? [];
  const loading = rawOrders === undefined;

  // ── PLACE ORDER ──────────────────────────────────────────────────────────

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

  const markComplete = async (orderId: string) => {
    // OFFLINE:
    // Save completed status and sales event in one IndexedDB transaction.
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

          // Queue the normal order update.
          await localDb.pendingWrites.add({
            collection: "orders",
            docId: orderId,
            op: "update",
            payload: {
              status: "completed",
            },
            createdAt: now,
          });

          // Queue the shift sales event separately.
          // The unique orderId index prevents duplicate queue entries.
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

    // ONLINE:
    // Update the order, shift totals, and idempotency marker atomically.
    const orderRef = doc(db, "orders", orderId);

    await runTransaction(db, async transaction => {
      const orderSnapshot = await transaction.get(orderRef);

      if (!orderSnapshot.exists()) {
        throw new Error("Order not found.");
      }

      const order = orderSnapshot.data() as Order;

      if (order.status === "completed") {
        return;
      }

      if (order.status !== "pending") {
        throw new Error("This order cannot be completed.");
      }

      const shiftId = order.shiftId;

      // Older orders without a shift remain supported.
      if (!shiftId) {
        transaction.update(orderRef, {
          status: "completed",
        });

        return;
      }

      const shiftRef = doc(db, "shifts", shiftId);
      const saleRef = doc(
        db,
        "shifts",
        shiftId,
        "sales",
        orderId
      );

      // All transaction reads happen before writes.
      const shiftSnapshot = await transaction.get(shiftRef);
      const saleSnapshot = await transaction.get(saleRef);

      if (!shiftSnapshot.exists()) {
        throw new Error(
          "The shift associated with this order was not found."
        );
      }

      const shift = shiftSnapshot.data() as Shift;

      const amount = Number(order.total);

      if (!Number.isFinite(amount) || amount < 0) {
        throw new Error("Invalid order total.");
      }

      // If this order was already recorded, don't increment sales again.
      if (saleSnapshot.exists()) {
        transaction.update(orderRef, {
          status: "completed",
        });

        return;
      }

      const paymentMethod = String(order.paymentMethod)
        .toLowerCase()
        .trim();

      let salesField:
        | "cashSales"
        | "gcashSales"
        | "cardSales";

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

      const updatedSales =
        (shift[salesField] ?? 0) + amount;

      const cashExpenses = (
        shift.cashExpenses ?? []
      ).reduce(
        (total, expense) => total + expense.amount,
        0
      );

      const updatedCashSales =
        salesField === "cashSales"
          ? updatedSales
          : shift.cashSales;

      const expectedCash =
        shift.openingCash +
        updatedCashSales -
        cashExpenses;

      transaction.update(orderRef, {
        status: "completed",
      });

      transaction.update(shiftRef, {
        [salesField]: updatedSales,
        expectedCash,
        ...(shift.status === "closed"
          ? {
              difference:
                shift.actualCash - expectedCash,
            }
          : {}),
      });

      // Idempotency marker: one recorded sale per order.
      transaction.set(saleRef, {
        orderId,
        amount,
        paymentMethod: order.paymentMethod,
        createdAt: order.createdAt,
        recordedAt: Date.now(),
      });
    });
  };

  // ── VOID ORDER ───────────────────────────────────────────────────────────

  const voidOrder = async (orderId: string) =>
    syncWrite({
      col: "orders",
      docId: orderId,
      op: "update",
      payload: {
        status: "voided",
      },
      isOnline,
    });

  // ── DERIVED DATA ─────────────────────────────────────────────────────────

  const activeOrders = orders
    .filter(order => order.status === "pending")
    .sort((a, b) => a.createdAt - b.createdAt);

  const completedOrders = orders.filter(
    order => order.status === "completed"
  );

  const todayStr = new Date().toDateString();

  const todayCompleted = completedOrders.filter(
    order =>
      new Date(order.createdAt).toDateString() === todayStr
  );

  const todayRevenue = todayCompleted.reduce(
    (total, order) => total + order.total,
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
