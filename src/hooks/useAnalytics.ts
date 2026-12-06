import { useMemo } from "react";
import { Order, Ingredient, Recipe, Expense, DrinkStat, DailyStat } from "../types";

interface Props {
  orders:      Order[];
  ingredients: Ingredient[];
  recipes:     Recipe[];
  expenses:    Expense[];
}

// ─── Date helpers (ALL use local time, never UTC) ─────────────────────────────
//
// Root cause of the ₱0 dashboard bug:
//   new Date().toISOString() returns UTC.
//   In PH (UTC+8) that's 8 hours BEHIND local time, so the date string is
//   often yesterday. Every filter that compared UTC "today" against locally-
//   timestamped order dates returned 0 rows → ₱0 revenue.
//
// Fix: every date string in this file is built with local clock, not UTC.

/** Format a Date object as "YYYY-MM-DD" in LOCAL time. */
function localDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Convert a timestamp (ms) to "YYYY-MM-DD" in LOCAL time. */
function dateStr(ts: number): string {
  return localDateStr(new Date(ts));
}

/** Today's date as "YYYY-MM-DD" in LOCAL time. */
function localToday(): string {
  return localDateStr(new Date());
}

/** Build an array of date strings from `from` to `to` (inclusive), LOCAL time. */
function rangeArr(from: string, to: string): string[] {
  const dates: string[] = [];
  // Parse as local midnight to avoid DST/UTC surprises
  const cur = new Date(from + "T00:00:00");
  const end = new Date(to   + "T00:00:00");
  while (cur <= end) {
    dates.push(localDateStr(cur));
    cur.setDate(cur.getDate() + 1);
  }
  return dates;
}

/** Return { from, to } for the last N calendar days in LOCAL time. */
function lastNDays(days: number): { from: string; to: string } {
  const to   = new Date();
  const from = new Date();
  from.setDate(from.getDate() - (days - 1));
  return { from: localDateStr(from), to: localDateStr(to) };
}

function itemCogs(
  item: { id: string; qty: number; sizeType?: string },
  recipes: Recipe[],
  ingredients: Ingredient[]
): number {
  const sizeKey = item.sizeType ? `${item.id}__${item.sizeType}` : null;
  const recipe  =
    (sizeKey && recipes.find(r => r.productId === sizeKey)) ??
    recipes.find(r => r.productId === item.id) ??
    null;

  if (!recipe) return 0;
  return recipe.ingredients.reduce((s, ri) => {
    const ing = ingredients.find(i => i.id === ri.ingredientId);
    return s + (ing ? ing.costPerUnit * ri.qty * item.qty : 0);
  }, 0);
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useAnalytics({ orders, ingredients, recipes, expenses }: Props) {

  // Count pending + completed orders; exclude voided.
  const billedOrders = useMemo(
    () => orders.filter(o => o.status === "pending" || o.status === "completed"),
    [orders]
  );

  // ── Today / week anchors (LOCAL time) ────────────────────────────────────

  const today = localToday();

  const weekStart = localDateStr((() => {
    const d = new Date();
    d.setDate(d.getDate() - 6);
    return d;
  })());

  // ── Cups sold ────────────────────────────────────────────────────────────

  const cupsForDate = useMemo(() => (date: string) =>
    billedOrders
      .filter(o => dateStr(o.createdAt) === date)
      .reduce((s, o) => s + o.items.reduce((a, i) => a + i.qty, 0), 0),
    [billedOrders]
  );

  const cupsToday = useMemo(() => cupsForDate(today), [cupsForDate, today]);

  const cupsThisWeek = useMemo(() =>
    billedOrders
      .filter(o => dateStr(o.createdAt) >= weekStart)
      .reduce((s, o) => s + o.items.reduce((a, i) => a + i.qty, 0), 0),
    [billedOrders, weekStart]
  );

  const cupsAllTime = useMemo(() =>
    billedOrders.reduce((s, o) => s + o.items.reduce((a, i) => a + i.qty, 0), 0),
    [billedOrders]
  );

  // ── Drink stats builder ──────────────────────────────────────────────────

  const buildDrinkStats = useMemo(() => (subset: Order[]): DrinkStat[] => {
    const map = new Map<string, DrinkStat>();

    for (const order of subset) {
      for (const item of order.items) {
        const key      = item.sizeType ? `${item.id}__${item.sizeType}` : item.id;
        const existing = map.get(key);
        const cogs     = itemCogs(item, recipes, ingredients);
        const revenue  = item.price * item.qty +
          (item.addons?.includes("Extra Shot") ? 10 * item.qty : 0);
        const margin   = revenue > 0 ? ((revenue - cogs) / revenue) * 100 : 0;
        const label    = item.sizeType ? `${item.name} (${item.sizeType})` : item.name;

        if (existing) {
          const prevQty = existing.qtySold;
          existing.qtySold  += item.qty;
          existing.revenue  += revenue;
          existing.avgMargin =
            (existing.avgMargin * prevQty + margin * item.qty) / existing.qtySold;
        } else {
          map.set(key, { productId: key, name: label, qtySold: item.qty, revenue, avgMargin: margin });
        }
      }
    }

    return Array.from(map.values()).sort((a, b) => b.qtySold - a.qtySold);
  }, [recipes, ingredients]);

  // ── Top 5 ────────────────────────────────────────────────────────────────

  const top5Today = useMemo(() => {
    const todayOrders = billedOrders.filter(o => dateStr(o.createdAt) === today);
    return buildDrinkStats(todayOrders).slice(0, 5);
  }, [billedOrders, today, buildDrinkStats]);

  const top5AllTime = useMemo(() =>
    buildDrinkStats(billedOrders).slice(0, 5),
    [billedOrders, buildDrinkStats]
  );

  const marginRanking = useMemo(() =>
    buildDrinkStats(billedOrders)
      .filter(d => d.avgMargin > 0)
      .sort((a, b) => b.avgMargin - a.avgMargin)
      .slice(0, 10),
    [billedOrders, buildDrinkStats]
  );

  // ── Daily stats builder ──────────────────────────────────────────────────

  const buildStatsForRange = useMemo(() => (from: string, to: string): DailyStat[] => {
    return rangeArr(from, to).map(date => {
      const dayOrders   = billedOrders.filter(o => dateStr(o.createdAt) === date);
      const revenue     = dayOrders.reduce((s, o) => s + o.total, 0);
      const cogs        = dayOrders.reduce((s, o) =>
        s + o.items.reduce((a, item) => a + itemCogs(item, recipes, ingredients), 0), 0);
      const dayExpenses = expenses
        .filter(e => e.date === date)
        .reduce((s, e) => s + e.amount, 0);
      const cupsCount   = dayOrders.reduce((s, o) =>
        s + o.items.reduce((a, i) => a + i.qty, 0), 0);

      return {
        date,
        revenue,
        cogs,
        expenses:   dayExpenses,
        netProfit:  revenue - cogs - dayExpenses,
        orderCount: dayOrders.length,
        cupsCount,
      };
    });
  }, [billedOrders, recipes, ingredients, expenses]);

  const last7Days = useMemo(() => {
    const { from, to } = lastNDays(7);
    return buildStatsForRange(from, to);
  }, [buildStatsForRange]);

  const last30Days = useMemo(() => {
    const { from, to } = lastNDays(30);
    return buildStatsForRange(from, to);
  }, [buildStatsForRange]);

  // ── Payment breakdown ────────────────────────────────────────────────────

  const paymentBreakdown = useMemo(() => (dateFrom: string, dateTo: string) => {
    const subset = billedOrders.filter(o => {
      const d = dateStr(o.createdAt);
      return d >= dateFrom && d <= dateTo;
    });
    return {
      cash:  subset.filter(o => o.paymentMethod === "cash").reduce((s, o) => s + o.total, 0),
      gcash: subset.filter(o => o.paymentMethod === "gcash").reduce((s, o) => s + o.total, 0),
      card:  subset.filter(o => o.paymentMethod === "card").reduce((s, o) => s + o.total, 0),
    };
  }, [billedOrders]);

  return {
    cupsToday,
    cupsThisWeek,
    cupsAllTime,
    cupsForDate,
    top5Today,
    top5AllTime,
    marginRanking,
    last7Days,
    last30Days,
    buildStatsForRange,
    buildDrinkStats,
    paymentBreakdown,
  };
}
