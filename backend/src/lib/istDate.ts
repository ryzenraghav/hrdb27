/**
 * Calendar dates in India (decision D5). "Today" is the current date in Asia/Kolkata, read from
 * the database clock: now() is the transaction start, so every use within one request agrees.
 */

export const IST_TIME_ZONE = 'Asia/Kolkata';

/** SQL for today's IST date. Used by the contact list and (read once per request) the dashboard. */
export const TODAY_IST = `(now() AT TIME ZONE '${IST_TIME_ZONE}')::date`;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date written YYYY-MM-DD. */
export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Adds whole days to a YYYY-MM-DD date (calendar arithmetic; month and year ends roll over). */
export function addDays(date: string, days: number): string {
  if (!isIsoDate(date)) throw new Error('invalid date');
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (to - from). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}
