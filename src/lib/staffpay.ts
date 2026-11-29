// Pure helpers for owner shifts & pay. Dates are plain YYYY-MM-DD (Cairo), times HH:MM.

export type ShiftStatus = "planned" | "present" | "late" | "absent" | "excused";
export type MoneyKind = "advance" | "loan" | "repayment" | "deduction" | "bonus";
export type Shift = { id: string; user_id: string; day: string; starts: string; ends: string; status: ShiftStatus; clock_in: string | null; clock_out: string | null; note: string | null };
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
