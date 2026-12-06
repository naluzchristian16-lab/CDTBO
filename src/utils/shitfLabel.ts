/**
 * shiftLabel.ts
 * -------------
 * Groups work by SHIFT instead of by calendar date, e.g.
 *   "December 6, 2026 – Shift 1 (8:00 AM – 10:00 AM)"
 * Shift numbers restart every day, counted by the day the shift STARTED.
 */

import type { Shift } from "../types";
import { localDateFromTs } from "./date";

const dateText = (ts: number) =>
  new Date(ts).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });

const timeText = (ts: number) =>
  new Date(ts).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

/** "8:00 AM – 10:00 AM" (or "8:00 AM – ongoing" while the shift is open). */
export function shiftTimeRange(s: Shift): string {
  return `${timeText(s.startedAt)} – ${s.endedAt ? timeText(s.endedAt) : "ongoing"}`;
}

/** shiftId -> "December 6, 2026 – Shift 1 (8:00 AM – 10:00 AM)" */
export function buildShiftLabels(shifts: Shift[]): Map<string, string> {
  const labels = new Map<string, string>();
  const countByDay = new Map<string, number>();

  for (const s of [...shifts].sort((a, b) => a.startedAt - b.startedAt)) {
    const day = localDateFromTs(s.startedAt);
    const n = (countByDay.get(day) ?? 0) + 1;
    countByDay.set(day, n);
    labels.set(s.id, `${dateText(s.startedAt)} – Shift ${n} (${shiftTimeRange(s)})`);
  }

  return labels;
}

/**
 * Which shift does a record belong to? Uses its saved shiftId when present;
 * older records (saved before shifts were tracked) fall back to the shift whose
 * time window contains the timestamp. Returns null if none matches.
 */
export function shiftIdFor(
  shifts: Shift[],
  createdAt: number,
  savedShiftId?: string
): string | null {
  if (savedShiftId && shifts.some(s => s.id === savedShiftId)) return savedShiftId;

  const match = shifts.find(
    s => createdAt >= s.startedAt && createdAt <= (s.endedAt ?? Number.MAX_SAFE_INTEGER)
  );

  return match?.id ?? null;
}
