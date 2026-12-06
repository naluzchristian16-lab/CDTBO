
import { useCallback, useEffect, useMemo, useState } from "react";

import {
  collection,
  doc,
  onSnapshot,
  runTransaction,
} from "firebase/firestore";

import { v4 as uuidv4 } from "uuid";
import { useAuthState } from "react-firebase-hooks/auth";

import { db, auth } from "../firebase";

import {
  localDb,
  getAllPendingWrites,
  getAllPendingShiftSales,
} from "../db/localDb";

import { flushPendingWrites } from "../db/syncEngine";
import { useOnlineStatus } from "./useOnlineStatus";

import {
  Shift,
  CashAddition,
  CashExpenseEntry,
  CashDenomination,
} from "../types";

// Single source of truth for the globally active shift.
const SHIFT_CONTROL_COLLECTION = "shiftControl";
const SHIFT_CONTROL_DOCUMENT = "current";

interface ShiftControl {
  activeShiftId: string | null;
  updatedAt: number;
}

const getCurrentUser = (): string => {
  return (
    auth.currentUser?.email ??
    auth.currentUser?.uid ??
    "unknown"
  );
};

const getTotalExpenses = (
  expenses: CashExpenseEntry[] = []
): number => {
  return expenses.reduce(
    (total, expense) => total + expense.amount,
    0
  );
};

const calculateExpectedCash = (shift: Shift): number => {
  return (
    shift.openingCash +
    shift.cashSales -
    getTotalExpenses(shift.cashExpenses ?? [])
  );
};

export function useShift() {
  const isOnline = useOnlineStatus();

  // The Firestore listeners below must only start once someone is signed in.
  // They used to start at app launch (before login); with auth-protected
  // Firestore rules they were rejected with "permission-denied", Firestore
  // closes a failed listener for good, and nothing restarted it after login —
  // so the active shift never loaded until the page was reloaded.
  const [authUser] = useAuthState(auth);
  const uid = authUser?.uid ?? null;

  const [shifts, setShifts] = useState<Shift[]>([]);
  const [activeShiftId, setActiveShiftId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const activeShift = useMemo(() => {
    if (!activeShiftId) return null;

    return (
      shifts.find(shift => shift.id === activeShiftId) ?? null
    );
  }, [shifts, activeShiftId]);

  const shiftHistory = useMemo(() => {
    return shifts
      .filter(shift => shift.status === "closed")
      .sort((a, b) => b.startedAt - a.startedAt);
  }, [shifts]);

  // ─── REALTIME LISTENERS ─────────────────────────────────────────

  useEffect(() => {
    if (!uid || !db) {
      setShifts([]);
      setActiveShiftId(null);
      return;
    }

    setLoading(true);

    const controlRef = doc(
      db,
      SHIFT_CONTROL_COLLECTION,
      SHIFT_CONTROL_DOCUMENT
    );

    const shiftsRef = collection(db, "shifts");

    const unsubscribeControl = onSnapshot(
      controlRef,
      snapshot => {
        const data = snapshot.exists()
          ? (snapshot.data() as ShiftControl)
          : null;

        setActiveShiftId(data?.activeShiftId ?? null);
      },
      err => {
        console.error("Shift control listener error:", err);
        setError("Unable to load active shift status.");
      }
    );

    const unsubscribeShifts = onSnapshot(
      shiftsRef,
      snapshot => {
        const records = snapshot.docs.map(
          document => ({
            ...document.data(),
            id: document.id,
          } as Shift)
        );

        setShifts(records);

        void localDb.shifts.bulkPut(records).catch(err => {
          console.error("Local shift cache error:", err);
        });

        setLoading(false);
        setError(null);
      },
      err => {
        console.error("Shift listener error:", err);
        setError("Unable to load shift records.");
        setLoading(false);
      }
    );

    return () => {
      unsubscribeControl();
      unsubscribeShifts();
    };
  }, [uid]);

  // ─── START SHIFT ────────────────────────────────────────────────

  const startShift = useCallback(async (startingCash: number) => {
    setError(null);

    if (!isOnline) {
      throw new Error(
        "You must be online to start a shift. Please reconnect and try again."
      );
    }

    if (!Number.isFinite(startingCash) || startingCash < 0) {
      throw new Error("Invalid starting cash amount.");
    }

    const shiftId = uuidv4();
    const now = Date.now();

    const controlRef = doc(
      db,
      SHIFT_CONTROL_COLLECTION,
      SHIFT_CONTROL_DOCUMENT
    );

    const shiftRef = doc(db, "shifts", shiftId);

    const newShift: Shift = {
      id: shiftId,
      status: "active",

      startingCash,
      cashAdditions: [],
      openingCash: startingCash,

      cashSales: 0,
      gcashSales: 0,
      cardSales: 0,
      cashExpenses: [],

      expectedCash: startingCash,
      denominations: [],
      actualCash: 0,
      difference: 0,

      startedBy: getCurrentUser(),
      startedAt: now,
    };

    await runTransaction(db, async transaction => {
      const controlSnapshot = await transaction.get(controlRef);

      const control = controlSnapshot.exists()
        ? (controlSnapshot.data() as ShiftControl)
        : null;

      if (control?.activeShiftId) {
        throw new Error(
          "There is already an active shift. Please end the current shift first."
        );
      }

      transaction.set(shiftRef, newShift);

      transaction.set(controlRef, {
        activeShiftId: shiftId,
        updatedAt: now,
      } satisfies ShiftControl);
    });

    return shiftId;
  }, [isOnline]);

  // ─── ADD CASH FUND ──────────────────────────────────────────────

  const addCash = useCallback(async (
    amount: number,
    description: string
  ) => {
    setError(null);

    if (!isOnline) {
      throw new Error("You must be online to add cash funds.");
    }

    if (!activeShiftId) {
      throw new Error("There is no active shift.");
    }

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Enter a valid cash amount.");
    }

    if (!description.trim()) {
      throw new Error("Please enter a description for this cash addition.");
    }

    const addition: CashAddition = {
      id: uuidv4(),
      amount,
      description: description.trim(),
      createdAt: Date.now(),
    };

    const shiftRef = doc(db, "shifts", activeShiftId);

    const controlRef = doc(
      db,
      SHIFT_CONTROL_COLLECTION,
      SHIFT_CONTROL_DOCUMENT
    );

    await runTransaction(db, async transaction => {
      const controlSnapshot = await transaction.get(controlRef);
      const shiftSnapshot = await transaction.get(shiftRef);

      if (
        !controlSnapshot.exists() ||
        controlSnapshot.data().activeShiftId !== activeShiftId
      ) {
        throw new Error("This shift is no longer active.");
      }

      if (!shiftSnapshot.exists()) {
        throw new Error("Shift record not found.");
      }

      const shift = shiftSnapshot.data() as Shift;

      if (shift.status !== "active") {
        throw new Error("This shift is already closed.");
      }

      const cashAdditions = [
        ...(shift.cashAdditions ?? []),
        addition,
      ];

      const updatedShift: Shift = {
        ...shift,
        cashAdditions,
        openingCash:
          shift.startingCash +
          cashAdditions.reduce(
            (sum, item) => sum + item.amount,
            0
          ),
      };

      updatedShift.expectedCash =
        calculateExpectedCash(updatedShift);

      transaction.update(shiftRef, {
        cashAdditions: updatedShift.cashAdditions,
        openingCash: updatedShift.openingCash,
        expectedCash: updatedShift.expectedCash,
      });
    });

    return addition;
  }, [activeShiftId, isOnline]);

  // ─── RECORD CASH EXPENSE ─────────────────────────────────────────

  const addCashExpense = useCallback(async (
    amount: number,
    description: string
  ) => {
    setError(null);

    if (!isOnline) {
      throw new Error("You must be online to record a shift expense.");
    }

    if (!activeShiftId) {
      throw new Error("There is no active shift.");
    }

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error("Enter a valid expense amount.");
    }

    if (!description.trim()) {
      throw new Error("Please enter a description for this cash expense.");
    }

    const expense: CashExpenseEntry = {
      id: uuidv4(),
      amount,
      description: description.trim(),
      createdAt: Date.now(),
    };

    const shiftRef = doc(db, "shifts", activeShiftId);

    const controlRef = doc(
      db,
      SHIFT_CONTROL_COLLECTION,
      SHIFT_CONTROL_DOCUMENT
    );

    await runTransaction(db, async transaction => {
      const controlSnapshot = await transaction.get(controlRef);
      const shiftSnapshot = await transaction.get(shiftRef);

      if (
        !controlSnapshot.exists() ||
        controlSnapshot.data().activeShiftId !== activeShiftId
      ) {
        throw new Error("This shift is no longer active.");
      }

      if (!shiftSnapshot.exists()) {
        throw new Error("Shift record not found.");
      }

      const shift = shiftSnapshot.data() as Shift;

      if (shift.status !== "active") {
        throw new Error("This shift is already closed.");
      }

      const cashExpenses = [
        ...(shift.cashExpenses ?? []),
        expense,
      ];

      const updatedShift: Shift = {
        ...shift,
        cashExpenses,
      };

      updatedShift.expectedCash =
        calculateExpectedCash(updatedShift);

      transaction.update(shiftRef, {
        cashExpenses: updatedShift.cashExpenses,
        expectedCash: updatedShift.expectedCash,
      });
    });

    return expense;
  }, [activeShiftId, isOnline]);

  // ─── REMOVE CASH EXPENSE (undo, active shift only) ───────────────

  const removeCashExpense = useCallback(async (
    expenseEntryId: string,
    shiftId: string
  ) => {
    setError(null);

    if (!isOnline) {
      throw new Error("You must be online to remove a shift expense.");
    }

    const shiftRef = doc(db, "shifts", shiftId);

    await runTransaction(db, async transaction => {
      const shiftSnapshot = await transaction.get(shiftRef);

      if (!shiftSnapshot.exists()) {
        throw new Error("Shift record not found.");
      }

      const shift = shiftSnapshot.data() as Shift;

      if (shift.status !== "active") {
        throw new Error(
          "That shift is already closed, so its cash expense can't be removed."
        );
      }

      const cashExpenses = (shift.cashExpenses ?? []).filter(
        item => item.id !== expenseEntryId
      );

      const updatedShift: Shift = { ...shift, cashExpenses };

      transaction.update(shiftRef, {
        cashExpenses,
        expectedCash: calculateExpectedCash(updatedShift),
      });
    });
  }, [isOnline]);

  // ─── END SHIFT ───────────────────────────────────────────────────

  const endShift = useCallback(async (
    denominations: CashDenomination[],
    notes = ""
  ) => {
    setError(null);

    if (!isOnline) {
      throw new Error("You must be online to end a shift.");
    }

    if (!activeShiftId) {
      throw new Error("There is no active shift to end.");
    }

    // A sale is added to the shift's cash totals when its order is marked DONE,
    // but the customer's cash is already in the drawer at checkout. Closing
    // with orders still open in the Kitchen would make the count look like an
    // overage, and those sales would be booked as "late" afterwards.
    const openOrderCount = await localDb.orders
      .where("status")
      .equals("pending")
      .filter(order => order.shiftId === activeShiftId)
      .count();

    if (openOrderCount > 0) {
      throw new Error(
        `${openOrderCount} order(s) in the Kitchen are not marked DONE yet. ` +
        "Mark them DONE (or void them) before ending the shift."
      );
    }

    // Flush this device's pending writes and shift sales.
    const syncResult = await flushPendingWrites();

    if (syncResult.failed > 0) {
      throw new Error(
        "Unable to sync pending POS data. Please check your internet connection and try ending the shift again."
      );
    }

    // Verify BOTH queues after flushing.
    const [remainingWrites, remainingSales] = await Promise.all([
      getAllPendingWrites(),
      getAllPendingShiftSales(),
    ]);

    if (
      remainingWrites.length > 0 ||
      remainingSales.length > 0
    ) {
      throw new Error(
        "There are still unsynced POS records. Please sync them before ending the shift."
      );
    }

    // Validate denominations before transaction.
    const normalizedDenominations = denominations.map(item => {
      if (
        !Number.isFinite(item.denomination) ||
        item.denomination <= 0 ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 0
      ) {
        throw new Error("Invalid cash denomination or quantity.");
      }

      if (
        !Number.isFinite(item.subtotal) ||
        item.subtotal !== item.denomination * item.quantity
      ) {
        throw new Error("Invalid denomination subtotal.");
      }

      return {
        denomination: item.denomination,
        quantity: item.quantity,
        subtotal: item.denomination * item.quantity,
      };
    });

    const allowedDenominations = [
      1000,
      500,
      200,
      100,
      50,
      20,
      10,
      5,
      1,
      0.25,
    ];

    if (
      normalizedDenominations.some(
        item => !allowedDenominations.includes(item.denomination)
      )
    ) {
      throw new Error("Unsupported cash denomination.");
    }

    const actualCash = normalizedDenominations.reduce(
      (sum, item) => sum + item.subtotal,
      0
    );

    const shiftRef = doc(db, "shifts", activeShiftId);

    const controlRef = doc(
      db,
      SHIFT_CONTROL_COLLECTION,
      SHIFT_CONTROL_DOCUMENT
    );

    const endedAt = Date.now();
    const endedBy = getCurrentUser();

    await runTransaction(db, async transaction => {
      const controlSnapshot = await transaction.get(controlRef);
      const shiftSnapshot = await transaction.get(shiftRef);

      if (
        !controlSnapshot.exists() ||
        controlSnapshot.data().activeShiftId !== activeShiftId
      ) {
        throw new Error("This shift is no longer active.");
      }

      if (!shiftSnapshot.exists()) {
        throw new Error("Shift record not found.");
      }

      const shift = shiftSnapshot.data() as Shift;

      if (shift.status !== "active") {
        throw new Error("This shift has already been closed.");
      }

      // Always calculate using the latest Firestore snapshot.
      const expectedCash = calculateExpectedCash(shift);
      const difference = actualCash - expectedCash;

      transaction.update(shiftRef, {
        status: "closed",
        denominations: normalizedDenominations,
        actualCash,
        expectedCash,
        difference,
        endedBy,
        endedAt,
        notes,
      });

      transaction.update(controlRef, {
        activeShiftId: null,
        updatedAt: endedAt,
      });
    });

    return {
      actualCash,
      endedAt,
    };
  }, [activeShiftId, isOnline]);

  return {
    activeShift,
    activeShiftId,
    shiftHistory,
    shifts,
    loading,
    error,

    isOnline,

    startShift,
    addCash,
    addCashExpense,
    removeCashExpense,
    endShift,
  };
}
