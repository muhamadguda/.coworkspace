// Shift tills on the counter: one person's turn, opened with a count and handed to the next person.
// Mirrors public.business_day() and public.till_totals() closely enough to work offline.
import type { MenuItem, Snapshot, Till, TillCounts, TillTotals } from "./types";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const ms = (t: string) => Date.parse(t);
const HOLD_MS = 12 * 3600_000;

export const tillsOf = (s: Snapshot): Till[] => s.tills ?? [];
export const openTill = (s: Snapshot) => tillsOf(s).find((t) => !t.closed_at) ?? null;
/** Closed and handed over, but not confirmed yet. */
export const waitingTill = (s: Snapshot) => tillsOf(s).find((t) => t.closed_at && !t.received_at) ?? null;

/** The day a moment belongs to by the tills: the till open then, or the till just handed over. Null if neither. */
export function tillDayAt(s: Snapshot, at: Date | string): string | null {
  const x = typeof at === "string" ? ms(at) : at.getTime();
  const list = tillsOf(s);
  const inside = list
    .filter((t) => ms(t.opened_at) <= x && (!t.closed_at || x < ms(t.closed_at)))
    .sort((a, b) => b.opened_at.localeCompare(a.opened_at))[0];
  if (inside) return inside.business_day;
  const handed = list
    .filter((t) => t.closed_at && ms(t.closed_at) <= x && x < ms(t.closed_at) + HOLD_MS)
    .filter((t) => !list.some((n) => ms(n.opened_at) > ms(t.closed_at!) && ms(n.opened_at) <= x))
    .sort((a, b) => b.closed_at!.localeCompare(a.closed_at!))[0];
  return handed?.business_day ?? null;
}

/** What went through a till so far (or up to its close). */
export function tillStats(s: Snapshot, t: Till, now: Date): TillTotals {
  if (t.closed_at && t.totals) return t.totals;
  const from = ms(t.opened_at);
  const to = t.closed_at ? ms(t.closed_at) : now.getTime() + 60_000; // just-made payments carry this device's time
  const inWin = (at: string) => ms(at) >= from && ms(at) < to;
  const pays = s.payments.filter((p) => !p.voided_at && inWin(p.paid_at));
  const sum = (f: (p: (typeof pays)[number]) => boolean) => round2(pays.filter(f).reduce((a, p) => a + p.amount, 0));
  const cash = sum((p) => p.method === "cash");
  const cash_out = round2(s.cash_outs.filter((c) => inWin(c.created_at)).reduce((a, c) => a + c.amount, 0));
  const closed = s.bills.filter((b) => b.status === "closed" && b.closed_at && inWin(b.closed_at));
  return {
    cash,
    instapay: sum((p) => p.method === "instapay"),
    vf_cash: sum((p) => p.method === "vf_cash"),
    debt_in: sum((p) => p.kind === "debt"),
    pay_later: round2(closed.reduce((a, b) => a + (b.pay_later || 0), 0)),
    bills: closed.length,
    cash_out,
    expected: round2(t.opening_cash + cash - cash_out),
  };
}

/** Items the owner picked to count at every handoff. */
export const countItems = (s: Snapshot): MenuItem[] => s.items.filter((i) => i.active && i.count_at_handoff).sort((a, b) => a.sort - b.sort);

export const nameOf = (s: Snapshot, uid: string | null | undefined) =>
  (uid && (s.names?.[uid] ?? (s.team ?? []).find((m) => m.user_id === uid)?.name ?? s.staff.find((m) => m.user_id === uid)?.name)) || "";

/** Changes anyone signed in may make on someone else's shift. Mirrors public.shift_free_op(). */
export const SHIFT_FREE_OPS = ["serve_order", "handle_call", "ack_session_alert", "till_open", "till_handoff", "till_receive"];

/**
 * Whose shift a change at `at` belongs to, when it isn't mine: the till open then (or open now, when `at`
 * falls in a gap), or my own till already handed over. Null when I may act. Owners may always act.
 * Mirrors public.shift_lock_owner().
 */
export function shiftLockOwner(s: Snapshot, at: Date | string = new Date()): string | null {
  if (s.me.role === "owner") return null;
  const me = s.me.user_id;
  const x = typeof at === "string" ? ms(at) : at.getTime();
  const list = tillsOf(s);
  const t =
    list.filter((t) => ms(t.opened_at) <= x && (!t.closed_at || x < ms(t.closed_at))).sort((a, b) => b.opened_at.localeCompare(a.opened_at))[0] ??
    list.find((t) => !t.closed_at);
  if (t) return t.opened_by === me ? null : t.opened_by;
  return list.some((t) => t.closed_at && !t.received_at && t.opened_by === me && ms(t.closed_at) <= x) ? me : null;
}

/** Who may confirm a handoff: the person it was handed to, anyone when it went to the owner (but not the giver), and the owner. */
export function canReceive(s: Snapshot, t: Till, at: Date | string = new Date()): boolean {
  if (s.me.role === "owner") return true;
  if (t.opened_by === s.me.user_id) return false;
  if (!t.handed_to || t.handed_to === s.me.user_id) return true;
  return isTakeover(s, t, at);
}

/** Waited this long, a handoff meant for someone else may be taken over by anyone but the giver. Mirrors staff_till_op. */
export const TAKEOVER_AFTER_MS = 30 * 60_000;

/** I'm taking over a handoff that was meant for someone else (allowed once it has waited TAKEOVER_AFTER_MS). */
export function isTakeover(s: Snapshot, t: Till, at: Date | string = new Date()): boolean {
  if (s.me.role === "owner" || !t.handed_to || t.handed_to === s.me.user_id || t.opened_by === s.me.user_id || !t.closed_at) return false;
  return ms(typeof at === "string" ? at : at.toISOString()) - ms(t.closed_at) >= TAKEOVER_AFTER_MS;
}

/** Changes that wait while a handoff isn't confirmed yet (owners aren't held). Mirrors staff_op10. */
export const HANDOFF_PAUSED_OPS = ["checkout", "pay_debt", "cash_out", "staff_order", "sell_bundle", "start_session", "open_takeaway"];

/** A handoff waits at `at` (a till closed and not taken over yet): non-owners can't sell. */
export function handoffPending(s: Snapshot, at: Date | string = new Date()): boolean {
  if (s.me.role === "owner") return false;
  const x = typeof at === "string" ? ms(at) : at.getTime();
  return tillsOf(s).some((t) => t.closed_at && ms(t.closed_at) <= x && (!t.received_at || ms(t.received_at) > x));
}

/** Counted items that differ between two counts (only items both counted). */
export function countDiffs(a: TillCounts | null | undefined, b: TillCounts | null | undefined): string[] {
  if (!a || !b) return [];
  return Object.keys(a).filter((k) => k in b && Number(a[k]) !== Number(b[k]));
}

/** Keep only finite, non-negative numbers. */
export function cleanCounts(raw: Record<string, string>): TillCounts {
  const out: TillCounts = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === "" || v == null) continue;
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0) out[k] = round2(n);
  }
  return out;
}
