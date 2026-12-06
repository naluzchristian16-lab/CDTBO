
import { useLiveQuery } from "dexie-react-hooks";
import { v4 as uuidv4 } from "uuid";

import { localDb } from "../db/localDb";

import {
  syncWrite,
  completeOrderWithShiftSale,
  flushPendingWrites,
  hasPendingWrite,
} from "../db/syncEngine";

import { useOnlineStatus } from "./useOnlineStatus";

import {
  Order,
  CartItem,
  OrderType,
  PaymentMethod,
} from "../types";

export function useOrders() {
  const isOnline = useOnlineStatus();

  const rawOrders = useLiveQuery(
    () =>
      localDb.orders
        .orderBy("createdAt")
        .reverse()
        .toArray(),
    []
  );

  const orders: Order[] = rawOrders ?? [];
  const loading = rawOrders === undefined;

  // ─── PLACE ORDER ────────────────────────────────────────────────────────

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
  }): Promise<string> => {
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

  // ─── COMPLETE ORDER ─────────────────────────────────────────────────────

  const markComplete = async (
    orderId: string
  ): Promise<void> => {
    if (isOnline) {
      // Make sure this order has reached Firestore before attempting its
      // completion transaction. Only THIS order has to be synced: an
      // unrelated record that failed to sync must not block the kitchen.
      await flushPendingWrites();

      if (await hasPendingWrite("orders", orderId)) {
        throw new Error(
          "Hindi pa kumpleto ang sync ng order na ito. Pakisubukan ulit sa ilang sandali."
        );
      }
    }

    await completeOrderWithShiftSale(
      orderId,
      isOnline
    );
  };

  // ─── VOID ORDER ─────────────────────────────────────────────────────────

  /**
   * Voids a PENDING order. Returns true if the order was voided, false if it
   * was already completed/voided (e.g. double-tap, or another device got there
   * first). The caller uses this to restore ingredient stock exactly once.
   */
  const voidOrder = async (
    orderId: string
  ): Promise<boolean> => {
    const order = await localDb.orders.get(orderId);

    if (!order || order.status !== "pending") {
      return false;
    }

    await syncWrite({
      col: "orders",
      docId: orderId,
      op: "update",
      payload: {
        status: "voided",
      },
      isOnline,
    });

    return true;
  };

  // ─── ORDER FILTERS ──────────────────────────────────────────────────────

  const activeOrders = orders
    .filter((order) => order.status === "pending")
    .sort((a, b) => a.createdAt - b.createdAt);

  const completedOrders = orders.filter(
    (order) => order.status === "completed"
  );

  const todayStr = new Date().toDateString();

  const todayCompleted = completedOrders.filter(
    (order) =>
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
