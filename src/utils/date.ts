/**
 * date.ts
 * -------
 * Date helpers that always use the device's LOCAL clock.
 *
 * Why this exists: `new Date().toISOString()` returns UTC. In the Philippines
 * (UTC+8) that is "yesterday" between 12:00 AM and 8:00 AM local time, so
 * anything keyed by `toISOString().slice(0, 10)` (expenses, restocks, cash
 * reconciliation) was filed under the wrong day for the first 8 hours of the day.
 */

/** Format a Date as "YYYY-MM-DD" using LOCAL time. */
export function localDateStr(d: Date = new Date()): string {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/** Convert a timestamp (ms) to "YYYY-MM-DD" using LOCAL time. */
export function localDateFromTs(ts: number): string {
  return localDateStr(new Date(ts));
}
