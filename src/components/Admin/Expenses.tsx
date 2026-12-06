import { useState } from "react";
import { buildShiftLabels, shiftIdFor } from "../../utils/shiftLabel";
import { useExpenses, EXPENSE_CATEGORIES } from "../../hooks/useExpenses";
import { useShift } from "../../hooks/useShift";
import { Expense } from "../../types";
import { localDateStr } from "../../utils/date";

interface Props {
  expenses: ReturnType<typeof useExpenses>;
  shift: ReturnType<typeof useShift>;
}

const emptyForm = (): Omit<Expense, "id" | "createdAt"> => ({
  date: localDateStr(),
  category: "Fuel",
  description: "",
  amount: 0,
});

export default function Expenses({ expenses: ctx, shift }: Props) {
  const [form, setForm]     = useState(emptyForm());
  const [editId, setEditId] = useState<string | null>(null);
  // "" = automatic: the open shift, otherwise the most recent one.
  const [selectedShift, setSelectedShift] = useState("");
  const [saving, setSaving] = useState(false);
  // Paid out of the open shift's cash drawer?
  const [fromDrawer, setFromDrawer] = useState(false);

  const canUseDrawer = !!shift.activeShiftId && shift.isOnline;

  const set = (k: keyof typeof form, v: string | number) =>
    setForm(prev => ({ ...prev, [k]: v }));

  const handleSave = async () => {
    if (!form.description.trim() || !form.amount) return;
    setSaving(true);

    try {
      if (editId) {
        await ctx.updateExpense(editId, form);
        setEditId(null);
      } else if (fromDrawer && shift.activeShiftId) {
        // Deduct from the shift's drawer first; if that fails nothing is saved.
        const entry = await shift.addCashExpense(form.amount, form.description);
        await ctx.addExpense({
          ...form,
          shiftId: shift.activeShiftId,
          shiftExpenseId: entry.id,
        });
      } else {
        // Tag every expense with the open shift so it shows up under it.
        await ctx.addExpense({ ...form, shiftId: shift.activeShiftId ?? undefined });
      }

      setForm(emptyForm());
      setFromDrawer(false);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "Could not save the expense.");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (e: Expense) => {
    if (e.shiftId && e.shiftExpenseId) {
      if (!window.confirm("This expense was taken from a shift's cash drawer. Deleting it also adds the amount back to that shift's expected cash. Continue?")) return;
      try {
        await shift.removeCashExpense(e.shiftExpenseId, e.shiftId);
      } catch (error) {
        window.alert(error instanceof Error ? error.message : "Could not remove the shift expense.");
        return;
      }
    }
    await ctx.deleteExpense(e.id);
  };

  const handleEdit = (e: Expense) => {
    setEditId(e.id);
    setForm({ date: e.date, category: e.category, description: e.description, amount: e.amount });
  };

  const inputStyle = {
    padding:"7px 10px", border:"1px solid #DDD0C0", borderRadius:7,
    fontFamily:"'Barlow', sans-serif", fontSize:13, color:"#3B1F0E",
    background:"#FAF6EF", outline:"none", width:"100%", boxSizing:"border-box" as const,
  };

  const labels       = buildShiftLabels(shift.shifts);
  const shiftOptions = [...shift.shifts].sort((a, b) => b.startedAt - a.startedAt);
  const shiftId      = selectedShift || shift.activeShiftId || shiftOptions[0]?.id || "none";

  const filtered = ctx.expenses.filter(
    e => (shiftIdFor(shift.shifts, e.createdAt, e.shiftId) ?? "none") === shiftId
  );
  const dayTotal = filtered.reduce((sum, e) => sum + e.amount, 0);

  return (
    <div style={{ padding:16 }}>
      <div style={{ fontFamily:"'Barlow Condensed', sans-serif", fontWeight:800, fontSize:22, color:"#3B1F0E", marginBottom:16 }}>
        DAILY EXPENSES
      </div>

      {/* Add / Edit form */}
      <div style={{ background:"#fff", border:"1px solid #E8DDD0", borderRadius:10, padding:"14px 16px", marginBottom:16 }}>
        <div style={{ fontSize:12, fontWeight:700, color:"#6B4226", marginBottom:10, textTransform:"uppercase", letterSpacing:"0.5px" }}>
          {editId ? "Edit Expense" : "Log Expense"}
        </div>
        <div style={{ display:"grid", gridTemplateColumns:"140px 1fr 2fr 110px", gap:8, marginBottom:8 }}>
          <input
            style={inputStyle} type="date"
            value={form.date}
            onChange={e => set("date", e.target.value)}
          />
          <select style={inputStyle} value={form.category} onChange={e => set("category", e.target.value)}>
            {EXPENSE_CATEGORIES.map(c => <option key={c}>{c}</option>)}
          </select>
          <input
            style={inputStyle} placeholder="Description (e.g. Gas for delivery)"
            value={form.description}
            onChange={e => set("description", e.target.value)}
          />
          <input
            style={inputStyle} type="number" placeholder="Amount ₱"
            value={form.amount || ""}
            onChange={e => set("amount", Number(e.target.value))}
          />
        </div>
        {!editId && (
          <label style={{
            display:"flex", alignItems:"center", gap:8, marginBottom:10,
            fontSize:12, color: canUseDrawer ? "#3B1F0E" : "#A09080",
          }}>
            <input
              type="checkbox" checked={fromDrawer && canUseDrawer}
              disabled={!canUseDrawer}
              onChange={e => setFromDrawer(e.target.checked)}
            />
            💵 Kinuha sa cash drawer ng current shift
            {!shift.activeShiftId && " (walang open shift)"}
            {shift.activeShiftId && !shift.isOnline && " (kailangan ng internet)"}
          </label>
        )}
        <div style={{ display:"flex", gap:8 }}>
          <button
            onClick={handleSave}
            disabled={saving || !form.description.trim() || !form.amount}
            style={{
              padding:"8px 20px", background: saving ? "#DDD0C0" : "#C0622A",
              border:"none", borderRadius:7, color:"#fff",
              fontFamily:"'Barlow Condensed', sans-serif", fontWeight:800,
              fontSize:14, cursor: saving ? "default" : "pointer",
            }}
          >
            {saving ? "Saving…" : editId ? "UPDATE" : "LOG EXPENSE"}
          </button>
          {editId && (
            <button onClick={() => { setEditId(null); setForm(emptyForm()); }} style={{
              padding:"8px 20px", background:"transparent", border:"1px solid #DDD0C0",
              borderRadius:7, color:"#8A6040", fontFamily:"'Barlow', sans-serif",
              fontSize:13, cursor:"pointer",
            }}>Cancel</button>
          )}
        </div>
      </div>

      {/* Date filter + total */}
      <div style={{ display:"flex", alignItems:"center", gap:12, marginBottom:10 }}>
        <div style={{ fontSize:12, fontWeight:700, color:"#6B4226", textTransform:"uppercase", letterSpacing:"0.5px" }}>
          Shift:
        </div>
        <select
          value={shiftId}
          onChange={e => setSelectedShift(e.target.value)}
          style={{
            padding:"6px 10px", border:"1px solid #DDD0C0", borderRadius:7,
            fontFamily:"'Barlow', sans-serif", fontSize:12, color:"#3B1F0E",
            background:"#fff", outline:"none", maxWidth:"100%",
          }}
        >
          {shiftOptions.map(sh => (
            <option key={sh.id} value={sh.id}>
              {labels.get(sh.id)}{sh.id === shift.activeShiftId ? " • OPEN" : ""}
            </option>
          ))}
          <option value="none">Walang shift</option>
        </select>
        <div style={{ marginLeft:"auto", fontFamily:"'Barlow Condensed', sans-serif", fontWeight:800, fontSize:20, color:"#C0622A" }}>
          Total: ₱{dayTotal.toLocaleString("en-PH", { minimumFractionDigits:2 })}
        </div>
      </div>

      {/* Expense table */}
      <div style={{ background:"#fff", border:"1px solid #E8DDD0", borderRadius:10, overflow:"hidden" }}>
        <div style={{
          display:"grid", gridTemplateColumns:"120px 110px 1fr 90px 100px",
          padding:"8px 14px", background:"#F5ECD7",
          fontSize:11, fontWeight:700, color:"#6B4226", textTransform:"uppercase", letterSpacing:"0.5px",
        }}>
          <span>Date</span>
          <span>Category</span>
          <span>Description</span>
          <span style={{ textAlign:"right" }}>Amount</span>
          <span style={{ textAlign:"right" }}>Actions</span>
        </div>

        {filtered.length === 0
          ? <div style={{ padding:24, textAlign:"center", color:"#C8A98A", fontSize:13 }}>
              No expenses logged for this shift.
            </div>
          : filtered.map(e => (
            <div key={e.id} style={{
              display:"grid", gridTemplateColumns:"120px 110px 1fr 90px 100px",
              padding:"10px 14px", borderTop:"1px solid #F0E8DC",
              fontSize:12, color:"#3B1F0E", alignItems:"center",
            }}>
              <span style={{ color:"#8A6040" }}>{e.date}</span>
              <span style={{
                display:"inline-block", padding:"2px 8px",
                background:"#F5ECD7", borderRadius:10,
                fontSize:11, fontWeight:600, color:"#6B4226",
              }}>{e.category}</span>
              <span>
                {e.description}
                {e.shiftExpenseId && (
                  <span style={{ marginLeft:6, fontSize:10, fontWeight:700, color:"#3B6B28", background:"#EAF5E5", padding:"1px 6px", borderRadius:8 }}>
                    💵 SHIFT
                  </span>
                )}
              </span>
              <span style={{ textAlign:"right", fontWeight:700, color:"#C0622A" }}>
                ₱{e.amount.toLocaleString("en-PH", { minimumFractionDigits:2 })}
              </span>
              <div style={{ display:"flex", gap:6, justifyContent:"flex-end" }}>
                {!e.shiftExpenseId && <button onClick={() => handleEdit(e)} style={{
                  fontSize:11, padding:"3px 8px", border:"1px solid #DDD0C0",
                  borderRadius:5, background:"#FAF6EF", cursor:"pointer", color:"#6B4226",
                }}>Edit</button>}
                <button onClick={() => handleDelete(e)} style={{
                  fontSize:11, padding:"3px 8px", border:"1px solid #C0622A40",
                  borderRadius:5, background:"#FFF0E8", cursor:"pointer", color:"#C0622A",
                }}>Del</button>
              </div>
            </div>
          ))
        }
      </div>
    </div>
  );
}
