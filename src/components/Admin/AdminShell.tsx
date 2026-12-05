
import { useState } from "react";

import { useOrders }          from "../../hooks/useOrders";
import { useIngredients }     from "../../hooks/useIngredients";
import { useExpenses }        from "../../hooks/useExpenses";
import { useSuppliers }       from "../../hooks/useSuppliers";
import { useProducts }        from "../../hooks/useProducts";
import { useRestock }         from "../../hooks/useRestock";
import { useReconciliation }  from "../../hooks/useReconciliation";
import { useAnalytics }       from "../../hooks/useAnalytics";
import { useShift }           from "../../hooks/useShift";

import Dashboard      from "./Dashboard";
import Sales          from "./Sales";
import Inventory      from "./Inventory";
import Recipes        from "./Recipes";
import Expenses       from "./Expenses";
import RestockLog     from "./RestockLog";
import Reconciliation from "./Reconciliation";
import ProductManager from "./ProductManager";

const TABS = [
  { id: "dashboard",      label: "📊 Dashboard" },
  { id: "sales",          label: "💰 Sales" },
  { id: "shifts",         label: "🕒 Shifts" },
  { id: "products",       label: "🛍 Products" },
  { id: "inventory",      label: "📦 Inventory" },
  { id: "recipes",        label: "📋 Recipes" },
  { id: "expenses",       label: "💸 Expenses" },
  { id: "restock",        label: "🛒 Restock" },
  { id: "reconciliation", label: "🏦 Reconciliation" },
] as const;

type TabId = typeof TABS[number]["id"];
type ShiftContext = ReturnType<typeof useShift>;

const DENOMINATIONS = [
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

const money = (amount: number) =>
  `₱${Number(amount || 0).toLocaleString("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

function ShiftManagement({ shift }: { shift: ShiftContext }) {
  const [startingCash, setStartingCash] = useState("");
  const [additionAmount, setAdditionAmount] = useState("");
  const [additionDescription, setAdditionDescription] = useState("");
  const [expenseAmount, setExpenseAmount] = useState("");
  const [expenseDescription, setExpenseDescription] = useState("");
  const [notes, setNotes] = useState("");

  const [counts, setCounts] = useState<Record<number, string>>(
    Object.fromEntries(DENOMINATIONS.map(d => [d, ""]))
  );

  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const activeShift = shift.activeShift;

  // Safe fallback for older shift records.
  const cashAdditions = activeShift?.cashAdditions ?? [];
  const cashExpenses = activeShift?.cashExpenses ?? [];

  const actualCash = DENOMINATIONS.reduce(
    (total, denomination) =>
      total + denomination * Number(counts[denomination] || 0),
    0
  );

  const updateCount = (denomination: number, value: string) => {
    if (value !== "") {
      const quantity = Number(value);

      // Denomination quantities must be whole numbers.
      if (
        !Number.isFinite(quantity) ||
        !Number.isInteger(quantity) ||
        quantity < 0
      ) {
        return;
      }
    }

    setCounts(prev => ({
      ...prev,
      [denomination]: value,
    }));
  };

  const runAction = async (
    action: () => Promise<unknown>,
    successMessage: string
  ) => {
    setBusy(true);
    setMessage("");

    try {
      await action();
      setMessage(successMessage);
    } catch (error) {
      console.error(error);

      setMessage(
        error instanceof Error
          ? error.message
          : "Something went wrong. Please try again."
      );
    } finally {
      setBusy(false);
    }
  };

  const handleStartShift = async () => {
    const amount = Number(startingCash);

    if (!startingCash || !Number.isFinite(amount) || amount < 0) {
      setMessage("Please enter a valid starting cash amount.");
      return;
    }

    await runAction(
      async () => {
        await shift.startShift(amount);
        setStartingCash("");
      },
      "Shift started successfully."
    );
  };

  const handleCashAddition = async () => {
    const amount = Number(additionAmount);

    if (!additionAmount || !Number.isFinite(amount) || amount <= 0) {
      setMessage("Please enter a valid cash addition amount.");
      return;
    }

    if (!additionDescription.trim()) {
      setMessage("Please enter a description for this cash addition.");
      return;
    }

    await runAction(
      async () => {
        await shift.addCash(amount, additionDescription.trim());

        setAdditionAmount("");
        setAdditionDescription("");
      },
      "Cash addition recorded successfully."
    );
  };

  const handleCashExpense = async () => {
    const amount = Number(expenseAmount);

    if (!expenseAmount || !Number.isFinite(amount) || amount <= 0) {
      setMessage("Please enter a valid cash expense amount.");
      return;
    }

    if (!expenseDescription.trim()) {
      setMessage("Please enter a description for this cash expense.");
      return;
    }

    await runAction(
      async () => {
        await shift.addCashExpense(amount, expenseDescription.trim());

        setExpenseAmount("");
        setExpenseDescription("");
      },
      "Cash expense recorded successfully."
    );
  };

  const handleEndShift = async () => {
    if (
      !window.confirm(
        "Are you sure you want to end this shift? This will close the shift for all POS devices."
      )
    ) {
      return;
    }

    const denominations = DENOMINATIONS.map(denomination => {
      const quantity = Number(counts[denomination] || 0);

      return {
        denomination,
        quantity,
        subtotal: denomination * quantity,
      };
    });

    await runAction(
      async () => {
        await shift.endShift(denominations, notes);

        // Reset only after successful shift closure.
        setCounts(
          Object.fromEntries(DENOMINATIONS.map(d => [d, ""]))
        );
        setNotes("");
      },
      "Shift ended successfully. Reconciliation has been saved."
    );
  };

  const inputStyle: React.CSSProperties = {
    width: "100%",
    boxSizing: "border-box",
    padding: "10px 12px",
    border: "1px solid #DDD0C0",
    borderRadius: 7,
    background: "#fff",
    color: "#3B1F0E",
    fontFamily: "'Barlow', sans-serif",
    fontSize: 13,
    outline: "none",
  };

  const buttonStyle: React.CSSProperties = {
    width: "100%",
    padding: 11,
    border: "none",
    borderRadius: 7,
    background: "#C0622A",
    color: "#fff",
    fontFamily: "'Barlow Condensed', sans-serif",
    fontWeight: 800,
    fontSize: 15,
    cursor: "pointer",
  };

  const sectionStyle: React.CSSProperties = {
    background: "#fff",
    border: "1px solid #E8DDD0",
    borderRadius: 12,
    padding: 16,
  };

  const labelStyle: React.CSSProperties = {
    display: "block",
    fontSize: 11,
    fontWeight: 700,
    color: "#8A6040",
    marginBottom: 5,
  };

  if (shift.loading) {
    return (
      <div style={{ padding: 24, color: "#8A6040" }}>
        Loading shift information...
      </div>
    );
  }

  return (
    <div
      style={{
        padding: 16,
        background: "#FAF6EF",
        minHeight: "100%",
        boxSizing: "border-box",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 10,
          marginBottom: 16,
        }}
      >
        <div>
          <div
            style={{
              fontFamily: "'Barlow Condensed', sans-serif",
              fontWeight: 900,
              fontSize: 25,
              color: "#3B1F0E",
            }}
          >
            SHIFT MANAGEMENT
          </div>

          <div style={{ fontSize: 12, color: "#8A6040" }}>
            Shared shift across all POS devices
          </div>
        </div>

        <span
          style={{
            padding: "6px 12px",
            borderRadius: 20,
            background: shift.isOnline ? "#EAF5E5" : "#FFF0E8",
            color: shift.isOnline ? "#3B6B28" : "#C0622A",
            fontSize: 11,
            fontWeight: 700,
          }}
        >
          {shift.isOnline ? "● ONLINE" : "● OFFLINE"}
        </span>
      </div>

      {message && (
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            background: "#FFF0E8",
            color: "#8A4020",
            fontSize: 12,
            marginBottom: 14,
          }}
        >
          {message}
        </div>
      )}

      {shift.error && (
        <div
          style={{
            padding: 12,
            borderRadius: 8,
            background: "#FFF0E8",
            color: "#8A4020",
            fontSize: 12,
            marginBottom: 14,
          }}
        >
          {shift.error}
        </div>
      )}

      {!activeShift ? (
        /* ─── NO ACTIVE SHIFT ─── */
        <div
          style={{
            ...sectionStyle,
            maxWidth: 500,
            margin: "30px auto",
            textAlign: "center",
          }}
        >
          <div style={{ fontSize: 42, marginBottom: 8 }}>🕒</div>

          <div
            style={{
              fontFamily: "'Barlow Condensed', sans-serif",
              fontSize: 23,
              fontWeight: 800,
              color: "#3B1F0E",
            }}
          >
            NO ACTIVE SHIFT
          </div>

          <p
            style={{
              fontSize: 12,
              color: "#8A6040",
              marginBottom: 20,
            }}
          >
            Start a new shift to begin recording sales across all POS devices.
          </p>

          <div style={{ textAlign: "left" }}>
            <label style={labelStyle}>STARTING CASH</label>

            <input
              style={inputStyle}
              type="number"
              min="0"
              step="0.01"
              placeholder="Enter starting cash"
              value={startingCash}
              onChange={e => setStartingCash(e.target.value)}
              disabled={!shift.isOnline || busy}
            />

            <button
              style={{
                ...buttonStyle,
                marginTop: 12,
                opacity: !shift.isOnline || busy ? 0.5 : 1,
              }}
              disabled={!shift.isOnline || busy}
              onClick={handleStartShift}
            >
              {busy ? "PLEASE WAIT..." : "▶ START SHIFT"}
            </button>

            {!shift.isOnline && (
              <p
                style={{
                  color: "#C0622A",
                  fontSize: 11,
                  marginTop: 10,
                }}
              >
                Internet connection is required to start a shift.
              </p>
            )}
          </div>
        </div>
      ) : (
        /* ─── ACTIVE SHIFT ─── */
        <>
          {/* Shift status */}
          <div
            style={{
              ...sectionStyle,
              marginBottom: 14,
              borderLeft: "4px solid #3B6B28",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 8,
              }}
            >
              <div>
                <div
                  style={{
                    fontSize: 10,
                    fontWeight: 700,
                    color: "#8A6040",
                    letterSpacing: 1,
                  }}
                >
                  CURRENT ACTIVE SHIFT
                </div>

                <div
                  style={{
                    fontFamily: "'Barlow Condensed', sans-serif",
                    fontWeight: 800,
                    fontSize: 21,
                    color: "#3B1F0E",
                  }}
                >
                  {new Date(activeShift.startedAt).toLocaleString("en-PH")}
                </div>

                <div style={{ fontSize: 11, color: "#8A6040" }}>
                  Started by: {activeShift.startedBy}
                </div>
              </div>

              <span
                style={{
                  background: "#EAF5E5",
                  color: "#3B6B28",
                  padding: "6px 12px",
                  borderRadius: 20,
                  fontSize: 11,
                  fontWeight: 700,
                }}
              >
                ACTIVE
              </span>
            </div>
          </div>

          {/* Sales summary */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(145px, 1fr))",
              gap: 10,
              marginBottom: 14,
            }}
          >
            {[
              ["Starting Cash", activeShift.startingCash],
              [
                "Cash Additions",
                cashAdditions.reduce((s, x) => s + x.amount, 0),
              ],
              ["Opening Cash", activeShift.openingCash],
              ["Cash Sales", activeShift.cashSales],
              ["GCash Sales", activeShift.gcashSales],
              ["Card Sales", activeShift.cardSales],
              [
                "Cash Expenses",
                cashExpenses.reduce((s, x) => s + x.amount, 0),
              ],
              ["Expected Cash", activeShift.expectedCash],
            ].map(([label, value]) => (
              <div
                key={String(label)}
                style={{
                  ...sectionStyle,
                  padding: 13,
                }}
              >
                <div
                  style={{
                    fontSize: 10,
                    color: "#8A6040",
                    fontWeight: 700,
                    marginBottom: 5,
                  }}
                >
                  {label}
                </div>

                <div
                  style={{
                    fontFamily: "'Barlow Condensed', sans-serif",
                    fontSize: 21,
                    fontWeight: 800,
                    color: "#3B1F0E",
                  }}
                >
                  {money(Number(value))}
                </div>
              </div>
            ))}
          </div>

          {/* Additions and expenses */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(250px, 1fr))",
              gap: 14,
              marginBottom: 14,
            }}
          >
            <div style={sectionStyle}>
              <div
                style={{
                  fontFamily: "'Barlow Condensed', sans-serif",
                  fontWeight: 800,
                  fontSize: 19,
                  color: "#3B1F0E",
                  marginBottom: 12,
                }}
              >
                ➕ CASH ADDITION
              </div>

              <label style={labelStyle}>AMOUNT</label>

              <input
                style={inputStyle}
                type="number"
                min="0"
                step="0.01"
                placeholder="Amount"
                value={additionAmount}
                onChange={e => setAdditionAmount(e.target.value)}
                disabled={!shift.isOnline || busy}
              />

              <label style={{ ...labelStyle, marginTop: 10 }}>
                DESCRIPTION
              </label>

              <input
                style={inputStyle}
                placeholder="e.g. Additional drawer cash"
                value={additionDescription}
                onChange={e => setAdditionDescription(e.target.value)}
                disabled={!shift.isOnline || busy}
              />

              <button
                style={{
                  ...buttonStyle,
                  marginTop: 12,
                  opacity: !shift.isOnline || busy ? 0.5 : 1,
                }}
                disabled={!shift.isOnline || busy}
                onClick={handleCashAddition}
              >
                ADD CASH
              </button>
            </div>

            <div style={sectionStyle}>
              <div
                style={{
                  fontFamily: "'Barlow Condensed', sans-serif",
                  fontWeight: 800,
                  fontSize: 19,
                  color: "#3B1F0E",
                  marginBottom: 12,
                }}
              >
                ➖ CASH EXPENSE
              </div>

              <label style={labelStyle}>AMOUNT</label>

              <input
                style={inputStyle}
                type="number"
                min="0"
                step="0.01"
                placeholder="Amount"
                value={expenseAmount}
                onChange={e => setExpenseAmount(e.target.value)}
                disabled={!shift.isOnline || busy}
              />

              <label style={{ ...labelStyle, marginTop: 10 }}>
                DESCRIPTION
              </label>

              <input
                style={inputStyle}
                placeholder="e.g. Store supplies"
                value={expenseDescription}
                onChange={e => setExpenseDescription(e.target.value)}
                disabled={!shift.isOnline || busy}
              />

              <button
                style={{
                  ...buttonStyle,
                  marginTop: 12,
                  background: "#8A4020",
                  opacity: !shift.isOnline || busy ? 0.5 : 1,
                }}
                disabled={!shift.isOnline || busy}
                onClick={handleCashExpense}
              >
                RECORD EXPENSE
              </button>
            </div>
          </div>

          {/* Cash addition history */}
          <div style={{ ...sectionStyle, marginBottom: 14 }}>
            <div
              style={{
                fontFamily: "'Barlow Condensed', sans-serif",
                fontWeight: 800,
                fontSize: 19,
                color: "#3B1F0E",
                marginBottom: 10,
              }}
            >
              CASH ADDITIONS & EXPENSES
            </div>

            {cashAdditions.length === 0 && cashExpenses.length === 0 ? (
              <div style={{ color: "#8A6040", fontSize: 12 }}>
                No cash movements recorded yet.
              </div>
            ) : (
              <div style={{ display: "grid", gap: 8 }}>
                {[
                  ...cashAdditions.map(x => ({
                    ...x,
                    type: "Addition",
                  })),
                  ...cashExpenses.map(x => ({
                    ...x,
                    type: "Expense",
                  })),
                ]
                  .sort((a, b) => b.createdAt - a.createdAt)
                  .map(entry => (
                    <div
                      key={`${entry.type}-${entry.id}`}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 10,
                        padding: "9px 0",
                        borderBottom: "1px solid #F0E8DC",
                      }}
                    >
                      <div>
                        <div
                          style={{
                            fontSize: 12,
                            fontWeight: 700,
                            color: "#3B1F0E",
                          }}
                        >
                          {entry.description}
                        </div>

                        <div style={{ fontSize: 10, color: "#8A6040" }}>
                          {entry.type} ·{" "}
                          {new Date(entry.createdAt).toLocaleString("en-PH")}
                        </div>
                      </div>

                      <div
                        style={{
                          fontWeight: 700,
                          fontSize: 13,
                          color:
                            entry.type === "Addition"
                              ? "#3B6B28"
                              : "#C0622A",
                        }}
                      >
                        {entry.type === "Addition" ? "+" : "-"}
                        {money(entry.amount)}
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </div>

          {/* End shift */}
          <div
            style={{
              ...sectionStyle,
              marginBottom: 14,
            }}
          >
            <div
              style={{
                fontFamily: "'Barlow Condensed', sans-serif",
                fontWeight: 800,
                fontSize: 22,
                color: "#3B1F0E",
                marginBottom: 5,
              }}
            >
              🏦 END SHIFT & CASH RECONCILIATION
            </div>

            <p
              style={{
                fontSize: 11,
                color: "#8A6040",
                marginTop: 0,
                marginBottom: 14,
              }}
            >
              Count the actual cash inside the drawer before closing the shift.
            </p>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                gap: 8,
              }}
            >
              {DENOMINATIONS.map(denomination => (
                <div
                  key={denomination}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: 9,
                    border: "1px solid #E8DDD0",
                    borderRadius: 7,
                    background: "#FAF6EF",
                  }}
                >
                  <div
                    style={{
                      minWidth: 55,
                      fontWeight: 800,
                      color: "#3B1F0E",
                      fontSize: 13,
                    }}
                  >
                    ₱{denomination}
                  </div>

                  <input
                    type="number"
                    min="0"
                    step="1"
                    placeholder="Qty"
                    value={counts[denomination]}
                    onChange={e =>
                      updateCount(denomination, e.target.value)
                    }
                    style={{
                      ...inputStyle,
                      padding: "7px 8px",
                      width: 75,
                    }}
                    disabled={!shift.isOnline || busy}
                  />

                  <div
                    style={{
                      flex: 1,
                      textAlign: "right",
                      fontSize: 11,
                      fontWeight: 700,
                      color: "#8A6040",
                    }}
                  >
                    {money(
                      denomination * Number(counts[denomination] || 0)
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div
              style={{
                marginTop: 14,
                padding: 14,
                background: "#F5ECD7",
                borderRadius: 8,
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <span
                style={{
                  fontSize: 12,
                  fontWeight: 700,
                  color: "#6B4226",
                }}
              >
                ACTUAL CASH COUNT
              </span>

              <span
                style={{
                  fontFamily: "'Barlow Condensed', sans-serif",
                  fontWeight: 900,
                  fontSize: 25,
                  color: "#3B1F0E",
                }}
              >
                {money(actualCash)}
              </span>
            </div>

            <div
              style={{
                marginTop: 10,
                padding: 14,
                border: "1px solid #E8DDD0",
                borderRadius: 8,
                display: "grid",
                gap: 8,
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 12,
                }}
              >
                <span>Expected Cash</span>
                <strong>{money(activeShift.expectedCash)}</strong>
              </div>

              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: 12,
                }}
              >
                <span>Actual Cash</span>
                <strong>{money(actualCash)}</strong>
              </div>

              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  borderTop: "1px solid #E8DDD0",
                  paddingTop: 8,
                  fontSize: 14,
                }}
              >
                <strong>Difference</strong>

                <strong
                  style={{
                    color:
                      actualCash - activeShift.expectedCash < 0
                        ? "#C0622A"
                        : actualCash - activeShift.expectedCash > 0
                        ? "#3B6B28"
                        : "#3B1F0E",
                  }}
                >
                  {money(actualCash - activeShift.expectedCash)}
                </strong>
              </div>
            </div>

            <label style={{ ...labelStyle, marginTop: 14 }}>
              SHIFT NOTES (OPTIONAL)
            </label>

            <textarea
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="Add notes about this shift..."
              rows={3}
              style={{
                ...inputStyle,
                resize: "vertical",
              }}
              disabled={!shift.isOnline || busy}
            />

            <button
              onClick={handleEndShift}
              disabled={!shift.isOnline || busy}
              style={{
                ...buttonStyle,
                marginTop: 14,
                background: "#8A4020",
                opacity: !shift.isOnline || busy ? 0.5 : 1,
              }}
            >
              {busy ? "PROCESSING..." : "🔒 END SHIFT"}
            </button>

            {!shift.isOnline && (
              <p
                style={{
                  color: "#C0622A",
                  fontSize: 11,
                  marginTop: 10,
                }}
              >
                Internet connection is required to end a shift.
              </p>
            )}
          </div>
        </>
      )}

      {/* Shift history */}
      <div style={sectionStyle}>
        <div
          style={{
            fontFamily: "'Barlow Condensed', sans-serif",
            fontWeight: 800,
            fontSize: 20,
            color: "#3B1F0E",
            marginBottom: 12,
          }}
        >
          SHIFT HISTORY
        </div>

        {shift.shiftHistory.length === 0 ? (
          <div style={{ fontSize: 12, color: "#8A6040" }}>
            No previous shifts found.
          </div>
        ) : (
          <div style={{ display: "grid", gap: 10 }}>
            {shift.shiftHistory
              .filter(s => s.status === "closed")
              .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
              .map(s => (
                <div
                  key={s.id}
                  style={{
                    padding: 12,
                    border: "1px solid #E8DDD0",
                    borderRadius: 8,
                    background: "#FAF6EF",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 8,
                    }}
                  >
                    <div>
                      <div
                        style={{
                          fontWeight: 700,
                          fontSize: 12,
                          color: "#3B1F0E",
                        }}
                      >
                        {new Date(s.startedAt).toLocaleString("en-PH")}
                      </div>

                      <div
                        style={{
                          fontSize: 10,
                          color: "#8A6040",
                          marginTop: 3,
                        }}
                      >
                        Closed:{" "}
                        {s.endedAt
                          ? new Date(s.endedAt).toLocaleString("en-PH")
                          : "—"}
                      </div>
                    </div>

                    <div
                      style={{
                        fontWeight: 800,
                        fontSize: 13,
                        color:
                          (s.difference ?? 0) < 0
                            ? "#C0622A"
                            : (s.difference ?? 0) > 0
                            ? "#3B6B28"
                            : "#3B1F0E",
                      }}
                    >
                      {money(s.difference ?? 0)}
                    </div>
                  </div>

                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))",
                      gap: 8,
                      marginTop: 10,
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 9, color: "#8A6040" }}>
                        CASH SALES
                      </div>
                      <strong style={{ fontSize: 12 }}>
                        {money(s.cashSales)}
                      </strong>
                    </div>

                    <div>
                      <div style={{ fontSize: 9, color: "#8A6040" }}>
                        GCASH SALES
                      </div>
                      <strong style={{ fontSize: 12 }}>
                        {money(s.gcashSales)}
                      </strong>
                    </div>

                    <div>
                      <div style={{ fontSize: 9, color: "#8A6040" }}>
                        CARD SALES
                      </div>
                      <strong style={{ fontSize: 12 }}>
                        {money(s.cardSales)}
                      </strong>
                    </div>

                    <div>
                      <div style={{ fontSize: 9, color: "#8A6040" }}>
                        EXPECTED CASH
                      </div>
                      <strong style={{ fontSize: 12 }}>
                        {money(s.expectedCash)}
                      </strong>
                    </div>

                    <div>
                      <div style={{ fontSize: 9, color: "#8A6040" }}>
                        ACTUAL CASH
                      </div>
                      <strong style={{ fontSize: 12 }}>
                        {money(s.actualCash)}
                      </strong>
                    </div>
                  </div>

                  {(s.lateSales?.length ?? 0) > 0 && (
                    <div
                      style={{
                        marginTop: 10,
                        padding: 9,
                        background: "#FFF0E8",
                        borderRadius: 6,
                        fontSize: 11,
                        color: "#8A4020",
                      }}
                    >
                      <strong>Late Offline Sales:</strong>{" "}
                      {s.lateSales?.length} sale(s) ·{" "}
                      {money(
                        s.lateSales?.reduce(
                          (sum, sale) => sum + sale.amount,
                          0
                        ) ?? 0
                      )}

                      <div style={{ marginTop: 4 }}>
                        Adjusted Expected Cash:{" "}
                        {money(s.adjustedExpectedCash ?? s.expectedCash)}
                      </div>
                    </div>
                  )}
                </div>
              ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default function AdminShell({
  shift,
}: {
  shift: ShiftContext;
}) {
  const [tab, setTab] = useState<TabId>("dashboard");

  const ordersCtx          = useOrders();
  const ingredientsCtx     = useIngredients();
  const expensesCtx        = useExpenses();
  const suppliersCtx       = useSuppliers();
  const productsCtx        = useProducts();
  const restockCtx         = useRestock(ingredientsCtx.ingredients);
  const reconciliationCtx = useReconciliation(ordersCtx.completedOrders);

  const analyticsCtx = useAnalytics({
    orders: ordersCtx.orders,
    ingredients: ingredientsCtx.ingredients,
    recipes: ingredientsCtx.recipes,
    expenses: expensesCtx.expenses,
  });

  const isLoading =
    ordersCtx.loading ||
    ingredientsCtx.loading ||
    expensesCtx.loading;

  return (
    <div
      style={{
        flex: 1,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        background: "#FAF6EF",
      }}
    >
      {/* Tab bar */}
      <div
        style={{
          display: "flex",
          gap: 2,
          padding: "10px 12px 0",
          borderBottom: "1px solid #E8DDD0",
          background: "#fff",
          overflowX: "auto",
          flexShrink: 0,
        }}
      >
        {TABS.map(t => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            style={{
              padding: "8px 14px",
              border: "none",
              borderBottom:
                tab === t.id
                  ? "2px solid #C0622A"
                  : "2px solid transparent",
              background: "transparent",
              color: tab === t.id ? "#C0622A" : "#8A6040",
              fontFamily: "'Barlow', sans-serif",
              fontWeight: tab === t.id ? 700 : 500,
              fontSize: 12,
              cursor: "pointer",
              whiteSpace: "nowrap",
              transition: "color 0.15s",
            }}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div style={{ flex: 1, overflowY: "auto" }}>
        {tab === "shifts" ? (
          <ShiftManagement shift={shift} />
        ) : isLoading ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              height: "100%",
              color: "#8A6040",
              gap: 12,
              background: "#FAF6EF",
            }}
          >
            <div style={{ fontSize: 48 }}>⏳</div>

            <div
              style={{
                fontSize: 16,
                fontWeight: 600,
                color: "#3B1F0E",
              }}
            >
              Loading admin data...
            </div>

            <div style={{ fontSize: 12, color: "#C8A98A" }}>
              Syncing with Firebase
            </div>
          </div>
        ) : (
          <>
            {tab === "dashboard" && (
              <Dashboard
                orders={ordersCtx}
                expenses={expensesCtx}
                ingredients={ingredientsCtx}
                analytics={analyticsCtx}
                restock={restockCtx}
              />
            )}

            {tab === "sales" && (
              <Sales orders={ordersCtx.orders} />
            )}

            {tab === "products" && <ProductManager />}

            {tab === "inventory" && (
              <Inventory ingredients={ingredientsCtx} />
            )}

            {tab === "recipes" && (
              <Recipes
                ingredients={ingredientsCtx}
                products={productsCtx.products}
              />
            )}

            {tab === "expenses" && (
              <Expenses expenses={expensesCtx} />
            )}

            {tab === "restock" && (
              <RestockLog
                restock={restockCtx}
                suppliers={suppliersCtx}
                ingredients={ingredientsCtx}
              />
            )}

            {tab === "reconciliation" && (
              <Reconciliation
                reconciliation={reconciliationCtx}
                analytics={analyticsCtx}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
