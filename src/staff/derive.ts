import { businessDayAt, computeRoomFee, round2 } from "@/lib/billing";
import type { Bill, Booking, Customer, CustomerBundle, Order, OrderItem, Place, Session, Snapshot } from "@/lib/types";
import { matchesSearch, normalizeSearch } from "@/lib/search";
import { itemsTotalFor } from "./reducer";
import { isTakeaway } from "@/lib/takeaway";
import { tillDayAt } from "@/lib/till";

export const activeSessionAt = (s: Snapshot, placeId: string) => s.sessions.find((x) => x.place_id === placeId && x.status === "active");
export const activeSessionsAt = (s: Snapshot, placeId: string) => s.sessions.filter((x) => x.place_id === placeId && x.status === "active").sort((a, b) => a.started_at.localeCompare(b.started_at));
export const openCalls = (s: Snapshot) => (s.staff_calls ?? []).filter((c) => !c.handled_at).sort((a, b) => a.created_at.localeCompare(b.created_at));
export const segmentsOf = (s: Snapshot, sessionId: string) => s.segments.filter((g) => g.session_id === sessionId).sort((a, b) => a.started_at.localeCompare(b.started_at));
export const customerById = (s: Snapshot, id: string): Customer | undefined => s.customers.find((c) => c.id === (s.aliases?.[id] ?? id));
export const placeById = (s: Snapshot, id: string | null | undefined): Place | undefined => (id ? s.places.find((p) => p.id === id) : undefined);
export const openBills = (s: Snapshot) => s.bills.filter((b) => b.status === "open");
export const billsAtPlace = (s: Snapshot, placeId: string) => openBills(s).filter((b) => b.place_id === placeId);
export const billsInSession = (s: Snapshot, sessionId: string) => s.bills.filter((b) => b.session_id === sessionId && b.status === "open");
export const openBillOfCustomer = (s: Snapshot, customerId: string) => s.bills.find((b) => b.customer_id === (s.aliases?.[customerId] ?? customerId) && b.status === "open");
export const itemsOf = (s: Snapshot, orderId: string): OrderItem[] => s.order_items.filter((i) => i.order_id === orderId);
export const orderTotal = (s: Snapshot, orderId: string) => round2(itemsOf(s, orderId).filter((i) => !i.voided_at).reduce((a, i) => a + i.qty * i.unit_price, 0));
export const ordersOfBill = (s: Snapshot, billId: string): Order[] => s.orders.filter((o) => o.bill_id === billId).sort((a, b) => a.created_at.localeCompare(b.created_at));
export const billItemsTotal = itemsTotalFor;

export function liveRoomFee(s: Snapshot, session: Session, now: Date, chargeOverstay = true) {
  return computeRoomFee({
    segments: segmentsOf(s, session.id),
    kind: session.kind,
    plannedEnd: session.planned_end,
    end: session.status === "ended" && session.ended_at ? session.ended_at : now,
    settings: s.settings,
    chargeOverstay,
    happy: { hours: s.happy_hours ?? [], placeKind: placeById(s, session.place_id)?.kind ?? "room" },
  });
}

/** Room share shown on a bill: final share once the session ended, otherwise a live estimate on the booker's bill. */
export function billRoomAmount(s: Snapshot, bill: Bill, now: Date): { amount: number; live: boolean } {
  if (!bill.session_id) return { amount: bill.room_fee_share, live: false };
  const sess = s.sessions.find((x) => x.id === bill.session_id);
  if (!sess || sess.status === "ended") return { amount: bill.room_fee_share, live: false };
  if (sess.booker_customer_id !== bill.customer_id) return { amount: 0, live: true };
  return { amount: liveRoomFee(s, sess, now).fee, live: true };
}

export function billRunningTotal(s: Snapshot, bill: Bill, now: Date) {
  return round2(billItemsTotal(s, bill.id) + billRoomAmount(s, bill, now).amount);
}

/** Cash to carry into a new business day: yesterday's counted close, or what the drawer should hold. Null if there's no earlier day. */
export function carriedFloat(s: Snapshot, day: string): number | null {
  const prev = [s.cash_day, s.last_cash_day].filter((d): d is NonNullable<typeof d> => !!d && d.business_day < day).sort((a, b) => b.business_day.localeCompare(a.business_day))[0];
  if (!prev) return null;
  if (prev.closing_counted != null) return prev.closing_counted;
  const cashIn = s.payments.filter((p) => p.business_day === prev.business_day && p.method === "cash" && !p.voided_at).reduce((a, p) => a + p.amount, 0);
  const out = s.cash_outs.filter((c) => c.business_day === prev.business_day).reduce((a, c) => a + c.amount, 0);
  return round2(prev.opening_float + cashIn - out);
}

/** The day by the tills (a shift belongs to the day it started on), else by the clock. Mirrors public.business_day(). */
export const businessDayOf = (s: Snapshot, at: Date | string) => tillDayAt(s, at) ?? businessDayAt(at, s.settings.day_rollover_hour, [s.cash_day, s.last_cash_day]);
export const currentBusinessDay = (s: Snapshot, now = new Date()) => businessDayOf(s, now);

/** Already paid on a bill that is still open (it was closed, then reopened). */
export const paidOnBill = (s: Snapshot, billId: string) => round2(s.payments.filter((p) => p.bill_id === billId && !p.voided_at).reduce((a, p) => a + p.amount, 0));

export function dayStats(s: Snapshot, day: string) {
  const pays = s.payments.filter((p) => p.business_day === day && !p.voided_at);
  const byMethod = { cash: 0, instapay: 0, vf_cash: 0 } as Record<"cash" | "instapay" | "vf_cash", number>;
  for (const p of pays) byMethod[p.method] = round2(byMethod[p.method] + p.amount);
  const outs = s.cash_outs.filter((c) => c.business_day === day);
  const cashOut = round2(outs.reduce((a, c) => a + c.amount, 0));
  const opening = s.cash_day?.business_day === day ? s.cash_day.opening_float : 0;
  const tk = s.bills.filter((b) => b.status === "closed" && b.business_day === day && isTakeaway(s.customers.find((c) => c.id === b.customer_id)));
  const takeaway = { count: tk.length, total: round2(tk.reduce((a, b) => a + (b.total ?? 0), 0)) };
  const payLater = round2(s.bills.filter((b) => b.status === "closed" && b.business_day === day).reduce((a, b) => a + (b.pay_later || 0), 0));
  return { byMethod, outs, cashOut, opening, takeaway, payLater, expected: round2(opening + byMethod.cash - cashOut), total: round2(byMethod.cash + byMethod.instapay + byMethod.vf_cash) };
}

export function upcomingBookingFor(s: Snapshot, placeId: string, now: Date, withinMinutes: number): Booking | undefined {
  const limit = now.getTime() + withinMinutes * 60_000;
  return s.bookings
    .filter((b) => b.place_id === placeId && b.status === "confirmed" && Date.parse(b.starts_at) + b.duration_minutes * 60_000 > now.getTime() && Date.parse(b.starts_at) <= limit)
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at))[0];
}

export function searchCustomers(s: Snapshot, q: string, limit = 20): Customer[] {
  const query = normalizeSearch(q);
  if (!query) return [];
  const digits = query.replace(/\D/g, "");
  return s.customers
    .filter((c) => !isTakeaway(c))
    .filter((c) => (digits && (c.phone.includes(digits) || c.code === digits)) || (!!c.name && matchesSearch(query, c.name)))
    .slice(0, limit);
}

export const placeName = (p: Place | undefined, lang: "ar" | "en") => (p ? (lang === "ar" ? p.name_ar : p.name_en) : "");

/** Usable hour bundles of a customer, soonest to expire first. */
export function activeBundlesOf(s: Snapshot, customerId: string, now = new Date(), placeKind?: Place["kind"]): CustomerBundle[] {
  const cid = s.aliases?.[customerId] ?? customerId;
  return (s.customer_bundles ?? [])
    .filter((b) => b.customer_id === cid && !b.voided_at && Date.parse(b.expires_at) > now.getTime() && b.minutes_total - b.minutes_used > 0.5)
    // With a place kind, only what covers it: a pass can be for shared areas or private workspaces only.
    .filter((b) => !placeKind || !b.place_kind || b.place_kind === placeKind)
    // Membership passes first, then the soonest to expire.
    .sort((a, b) => Number(!!b.unlimited) - Number(!!a.unlimited) || a.expires_at.localeCompare(b.expires_at));
}

/** What's left on a bundle: hours, or unlimited time for a membership pass. */
export const bundleLeftText = (b: CustomerBundle, t: (k: "bu.left" | "ms.unlimited", v?: Record<string, string | number>) => string) =>
  b.unlimited || b.minutes_total >= 1_000_000 ? t("ms.unlimited") : t("bu.left", { h: fmtHours(b.minutes_total - b.minutes_used) });

export const bundleOfItem = (s: Snapshot, itemId: string) => (s.customer_bundles ?? []).find((b) => b.order_item_id === itemId);
export const bundleUseOfSession = (s: Snapshot, sessionId: string) => (s.bundle_uses ?? []).filter((u) => u.session_id === sessionId);

/** "7.5" style hours, no trailing zeros. */
export const fmtHours = (minutes: number) => String(Math.round((minutes / 60) * 10) / 10);

export const isLowStock = (m: { track_stock?: boolean; stock_qty?: number; low_stock_at?: number }) => !!m.track_stock && (m.stock_qty ?? 0) <= (m.low_stock_at ?? 0);
