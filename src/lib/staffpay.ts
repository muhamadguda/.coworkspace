// Pure helpers for owner shifts & pay. Dates are plain YYYY-MM-DD (Cairo), times HH:MM.

export type ShiftStatus = "planned" | "present" | "late" | "absent" | "excused";
export type MoneyKind = "advance" | "loan" | "repayment" | "deduction" | "bonus";
export type Shift = { id: string; user_id: string; day: string; starts: string; ends: string; status: ShiftStatus; clock_in: string | null; clock_out: string | null; note: string | null; auto_out?: boolean };
export type MoneyEntry = { id: string; user_id: string; kind: MoneyKind; amount: number; month: string; note: string | null; created_at: string };

const r2 = (n: number) => Math.round(n * 100) / 100;

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Weeks start on Saturday. */
export function weekStart(day: string): string {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay(); // 0 Sun .. 6 Sat
  return addDays(day, -((dow + 1) % 7));
}

/** First day of the month, and the first day of the next one. */
export function monthRange(month: string): [string, string] {
  const [y, m] = month.slice(0, 7).split("-").map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  return [`${month.slice(0, 7)}-01`, `${next}-01`];
}

const mins = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + (m || 0);
};

/** Length of a span in minutes; an end before the start means it crosses midnight. */
export function spanMinutes(starts: string, ends: string): number {
  const d = mins(ends) - mins(starts);
  return d <= 0 ? d + 1440 : d;
}

/** Minutes actually worked: clock in/out when both are set, else the planned span if they showed up. */
export function workedMinutes(s: Pick<Shift, "starts" | "ends" | "status" | "clock_in" | "clock_out">): number {
  if (s.status !== "present" && s.status !== "late") return 0;
  return s.clock_in && s.clock_out ? spanMinutes(s.clock_in, s.clock_out) : spanMinutes(s.starts, s.ends);
}

/** Minutes late against the planned start (0 when on time or unknown). Handles a start just before midnight. */
export function lateMinutes(starts: string, clockIn: string | null): number {
  if (!clockIn) return 0;
  let d = mins(clockIn) - mins(starts);
  if (d < -720) d += 1440;
  return Math.max(0, d);
}

export type Payslip = { salary: number; bonus: number; advance: number; deduction: number; repayment: number; net: number };

/** One month for one person. `entries` must already be that person's entries for that month. */
export function payslip(salary: number, entries: Pick<MoneyEntry, "kind" | "amount">[]): Payslip {
  const sum = (k: MoneyKind) => r2(entries.filter((e) => e.kind === k).reduce((a, e) => a + Number(e.amount), 0));
  const p = { salary: r2(salary), bonus: sum("bonus"), advance: sum("advance"), deduction: sum("deduction"), repayment: sum("repayment") };
  return { ...p, net: r2(p.salary + p.bonus - p.advance - p.deduction - p.repayment) };
}

/** What is still owed on loans, across all months. */
export function loanBalance(entries: Pick<MoneyEntry, "kind" | "amount">[]): number {
  return r2(entries.reduce((a, e) => a + (e.kind === "loan" ? Number(e.amount) : e.kind === "repayment" ? -Number(e.amount) : 0), 0));
}

/** One day's pay, for docking an absence: salary / 30. */
export const dayRate = (salary: number) => r2(salary / 30);

/**
 * Stretches of a day that no shift covers, as [from, to] minutes from that day's midnight. The day to cover runs
 * from opening to closing time (both unset: the whole day; a close at or before the open ends the next day).
 * Overnight shifts from the day before count for the early hours. Absent and excused shifts cover nothing.
 */
export function uncovered(day: string, shifts: Pick<Shift, "day" | "starts" | "ends" | "status">[], openTime?: string | null, closeTime?: string | null): [number, number][] {
  const o = openTime ? mins(openTime) : 0;
  const c0 = closeTime ? mins(closeTime) : 1440;
  const c = openTime || closeTime ? (c0 <= o ? c0 + 1440 : c0) : 1440;
  const prev = addDays(day, -1);
  const next = addDays(day, 1);
  const spans = shifts
    .filter((s) => s.status !== "absent" && s.status !== "excused" && (s.day === day || s.day === prev || s.day === next))
    .map((s) => {
      const off = s.day === day ? 0 : s.day === prev ? -1440 : 1440;
      const a = mins(s.starts) + off;
      return [a, a + spanMinutes(s.starts, s.ends)] as [number, number];
    })
    .sort((x, y) => x[0] - y[0]);
  const gaps: [number, number][] = [];
  let at = o;
  for (const [a, b] of spans) {
    if (b <= at) continue;
    if (a >= c) break;
    if (a > at) gaps.push([at, Math.min(a, c)]);
    at = Math.max(at, b);
    if (at >= c) break;
  }
  if (at < c) gaps.push([at, c]);
  return gaps;
}

/** "HH:MM" for minutes from midnight (wraps past 24 h). */
export const hhmm = (m: number) => `${String(Math.floor((((m % 1440) + 1440) % 1440) / 60)).padStart(2, "0")}:${String((((m % 1440) + 1440) % 1440) % 60).padStart(2, "0")}`;
