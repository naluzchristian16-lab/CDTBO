
import { useState } from "react";
import { Order, Shift } from "../../types";
import { buildShiftLabels, shiftIdFor } from "../../utils/shiftLabel";

interface SalesProps {
  orders: Order[];
  shifts: Shift[];
  activeShiftId: string | null;
}

const formatCurrency = (amount: number) =>
  `₱${amount.toLocaleString("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const paymentLabel = (method: Order["paymentMethod"]) => {
  switch (method) {
    case "cash":
      return "Cash";
    case "gcash":
      return "GCash";
    case "card":
      return "Card";
    default:
      return method;
  }
};

const orderTypeLabel = (type: Order["orderType"]) => {
  switch (type) {
    case "dine-in":
      return "Dine In";
    case "pickup":
      return "Pick Up";
    case "delivery":
      return "Delivery";
    default:
      return type;
  }
};

export default function Sales({ orders, shifts, activeShiftId }: SalesProps) {
  const labels = buildShiftLabels(shifts);
  const shiftOptions = [...shifts].sort((a, b) => b.startedAt - a.startedAt);

  // "" = automatic: the open shift, otherwise the most recent one.
  const [selected, setSelected] = useState("");
  const shiftId = selected || activeShiftId || shiftOptions[0]?.id || "none";

  const shiftOrders = orders
    .filter(
      order =>
        order.status === "completed" &&
        (shiftIdFor(shifts, order.createdAt, order.shiftId) ?? "none") === shiftId
    )
    .sort((a, b) => b.createdAt - a.createdAt);

  const totalRevenue = shiftOrders.reduce(
    (sum, order) => sum + order.total,
    0
  );

  const totalDrinks = shiftOrders.reduce(
    (sum, order) =>
      sum + order.items.reduce((itemSum, item) => itemSum + item.qty, 0),
    0
  );

  // One row per drink. Quantity greater than one creates repeated rows.
  const salesRows = shiftOrders.flatMap(order =>
    order.items.flatMap(item =>
      Array.from({ length: Math.max(0, item.qty) }, () => ({
        name: item.name,
        size: item.sizeType,
        // Include the ₱10 Extra Shot add-on, otherwise rows don't add up
        // to the order totals shown in the revenue card.
        price: item.price + (item.addons?.includes("Extra Shot") ? 10 : 0),
        paymentMethod: order.paymentMethod,
        orderType: order.orderType,
      }))
    )
  );

  const summaryCards = [
    {
      label: "Shift Revenue",
      value: formatCurrency(totalRevenue),
      icon: "💰",
    },
    {
      label: "Transactions",
      value: shiftOrders.length.toLocaleString("en-PH"),
      icon: "🧾",
    },
    {
      label: "Drinks Sold",
      value: totalDrinks.toLocaleString("en-PH"),
      icon: "☕",
    },
  ];

  return (
    <div
      style={{
        padding: 20,
        background: "#FAF6EF",
        minHeight: "100%",
        fontFamily: "'Barlow', sans-serif",
        color: "#3B1F0E",
      }}
    >
      <div style={{ marginBottom: 20 }}>
        <div
          style={{
            fontSize: 22,
            fontWeight: 800,
            color: "#3B1F0E",
          }}
        >
          Sales Report
        </div>
        <select
          value={shiftId}
          onChange={e => setSelected(e.target.value)}
          style={{
            marginTop: 8, padding: "7px 10px", border: "1px solid #DDD0C0",
            borderRadius: 7, background: "#fff", color: "#3B1F0E",
            fontFamily: "'Barlow', sans-serif", fontSize: 13, maxWidth: "100%",
          }}
        >
          {shiftOptions.map(sh => (
            <option key={sh.id} value={sh.id}>
              {labels.get(sh.id)}{sh.id === activeShiftId ? " • OPEN" : ""}
            </option>
          ))}
          <option value="none">Walang shift</option>
        </select>
      </div>

      {/* Summary cards */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
          gap: 12,
          marginBottom: 24,
        }}
      >
        {summaryCards.map(card => (
          <div
            key={card.label}
            style={{
              background: "#fff",
              border: "1px solid #E8DDD0",
              borderRadius: 12,
              padding: 18,
            }}
          >
            <div style={{ fontSize: 22, marginBottom: 8 }}>
              {card.icon}
            </div>
            <div style={{ fontSize: 12, color: "#8A6040" }}>
              {card.label}
            </div>
            <div
              style={{
                fontSize: 23,
                fontWeight: 800,
                color: "#3B1F0E",
                marginTop: 5,
                overflowWrap: "anywhere",
              }}
            >
              {card.value}
            </div>
          </div>
        ))}
      </div>

      {/* Itemized sales table */}
      <div
        style={{
          background: "#fff",
          border: "1px solid #E8DDD0",
          borderRadius: 12,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            padding: "16px 18px",
            borderBottom: "1px solid #E8DDD0",
            fontWeight: 700,
            fontSize: 15,
          }}
        >
          Sales Transactions
          <span
            style={{
              marginLeft: 8,
              fontSize: 12,
              fontWeight: 500,
              color: "#8A6040",
            }}
          >
            ({salesRows.length} drinks)
          </span>
        </div>

        {salesRows.length === 0 ? (
          <div
            style={{
              padding: 40,
              textAlign: "center",
              color: "#8A6040",
            }}
          >
            <div style={{ fontSize: 36, marginBottom: 10 }}>☕</div>
            <div style={{ fontWeight: 700 }}>No sales in this shift yet</div>
            <div style={{ fontSize: 12, marginTop: 5 }}>
              Completed transactions will appear here.
            </div>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table
              style={{
                width: "100%",
                borderCollapse: "collapse",
                minWidth: 680,
                fontSize: 13,
              }}
            >
              <thead>
                <tr style={{ background: "#F8F1E8", color: "#8A6040" }}>
                  {["No.", "Drinks", "Size", "Price", "Mode of Payment", "Type"].map(
                    heading => (
                      <th
                        key={heading}
                        style={{
                          padding: "12px 14px",
                          textAlign: "left",
                          fontWeight: 700,
                          whiteSpace: "nowrap",
                          borderBottom: "1px solid #E8DDD0",
                        }}
                      >
                        {heading}
                      </th>
                    )
                  )}
                </tr>
              </thead>
              <tbody>
                {salesRows.map((row, index) => (
                  <tr
                    key={`${index}-${row.name}`}
                    style={{
                      borderBottom: "1px solid #F0E8DE",
                    }}
                  >
                    <td style={{ padding: "12px 14px", color: "#8A6040" }}>
                      {index + 1}
                    </td>
                    <td
                      style={{
                        padding: "12px 14px",
                        fontWeight: 700,
                        color: "#3B1F0E",
                      }}
                    >
                      {row.name}
                    </td>
                    <td style={{ padding: "12px 14px" }}>
                      {row.size}
                    </td>
                    <td
                      style={{
                        padding: "12px 14px",
                        fontWeight: 700,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {formatCurrency(row.price)}
                    </td>
                    <td style={{ padding: "12px 14px" }}>
                      {paymentLabel(row.paymentMethod)}
                    </td>
                    <td style={{ padding: "12px 14px" }}>
                      {orderTypeLabel(row.orderType)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
