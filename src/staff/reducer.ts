// Optimistic local application of counter operations. Mirrors staff_op() on the server
// closely enough for the UI to keep working offline. Every case is idempotent: applying
// an op whose effect is already in the snapshot changes nothing.
import { billTotals, businessDayAt, round2 } from "@/lib/billing";
import { rateFor } from "@/lib/pricing";
import type { Bill, ChosenOption, MenuItem, Order, OrderItem, Snapshot } from "@/lib/types";
import { takeawayPhone } from "@/lib/takeaway";
import { fnbTotal, vipOff, vipRates, vipWins } from "@/lib/vip";
import { tillDayAt, tillStats } from "@/lib/till";

export type OpType =
  | "open_day"
  | "cash_out"
  | "close_day"
  | "ensure_customer"
  | "rename_customer"
  | "open_bill"
  | "open_takeaway"
  | "start_session"
  | "change_mode"
  | "update_session"
  | "ack_session_alert"
  | "add_member"
  | "end_session"
  | "staff_order"
  | "accept_order"
  | "reject_order"
  | "serve_order"
  | "cancel_order"
  | "move_bill"
  | "move_bill_to_customer"
  | "checkout"
  | "pay_debt"
  | "booking_decide"
  | "booking_create"
  | "set_item_available"
  | "edit_item"
  | "cancel_part"
  | "edit_options"
  | "transfer_booker"
  | "sell_bundle"
  | "stock_adjust"
  | "handle_call"
  | "set_offers"
  | "till_open"
  | "till_handoff"
  | "till_receive";

export type Op = {
  id: string;
  type: OpType;
  at: string;
  payload: Record<string, unknown>;
  by?: string; // user id that queued it
};

/** unit_price only shows on this device until the server answers; the server always sets the price itself. */
export type ItemInput = { id?: string; menu_item_id: string; qty: number; options: { group_id: string; choice_id: string }[]; note?: string; unit_price?: number };

type P = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const upsert = <T extends { id: string }>(arr: T[], row: T) => {
  const i = arr.findIndex((x) => x.id === row.id);
  if (i === -1) return [...arr, row];
  const copy = arr.slice();
  copy[i] = { ...copy[i], ...row };
  return copy;
};
const patch = <T extends { id: string }>(arr: T[], id: string, f: (x: T) => Partial<T>) => arr.map((x) => (x.id === id ? { ...x, ...f(x) } : x));

export const resolveCustomer = (s: Snapshot, id: string) => s.aliases?.[id] ?? id;

/** Picked choices with their names from the menu item; unknown ones are dropped. */
export function chosenOptions(m: MenuItem, sel: { group_id: string; choice_id: string }[]): ChosenOption[] {
  return sel.flatMap((o) => {
    const g = m.options.find((x) => x.id === o.group_id);
    const c = g?.choices.find((x) => x.id === o.choice_id);
    return g && c ? [{ group_id: g.id, choice_id: c.id, group_ar: g.name_ar, group_en: g.name_en, choice_ar: c.name_ar, choice_en: c.name_en }] : [];
  });
}

export function buildOrderItems(s: Snapshot, orderId: string, items: ItemInput[]): OrderItem[] {
  return items.flatMap((it, idx) => {
    const m = s.items.find((x) => x.id === it.menu_item_id);
    if (!m) return [];
    const options = chosenOptions(m, it.options ?? []);
    return [{ id: it.id ?? `${orderId}:${idx}`, order_id: orderId, menu_item_id: m.id, name_ar: m.name_ar, name_en: m.name_en, unit_price: typeof it.unit_price === "number" ? it.unit_price : m.price, qty: it.qty, options, note: it.note ?? "" }];
  });
}

/** What VIP takes off this open bill right now (null when its customer is not VIP). Mirrors bill_vip_off(). */
export function billVipOff(s: Snapshot, bill: Bill, roomFee = bill.room_fee_share) {
  const c = s.customers.find((x) => x.id === (s.aliases?.[bill.customer_id] ?? bill.customer_id));
  return vipOff(vipRates(c, s.settings), roomFee, billFnbTotal(s, bill.id));
}

/** Food & drinks on a bill: accepted or served menu lines (hour packs are not menu lines). */
export function billFnbTotal(s: Snapshot, billId: string) {
  const live = new Set(s.orders.filter((o) => o.bill_id === billId && (o.status === "accepted" || o.status === "served")).map((o) => o.id));
  return fnbTotal(s.order_items.filter((i) => live.has(i.order_id)));
}

export function itemsTotalFor(s: Snapshot, billId: string) {
  const live = new Set(s.orders.filter((o) => o.bill_id === billId && (o.status === "accepted" || o.status === "served")).map((o) => o.id));
  return round2(s.order_items.filter((i) => live.has(i.order_id) && !i.voided_at).reduce((a, i) => a + i.qty * i.unit_price, 0));
}

function openBillOf(s: Snapshot, customerId: string) {
  return s.bills.find((b) => b.customer_id === customerId && b.status === "open");
}

function newBill(id: string, customerId: string, placeId: string | null, sessionId: string | null, at: string): Bill {
  return {
    id, customer_id: customerId, place_id: placeId, session_id: sessionId, status: "open", opened_at: at, closed_at: null, business_day: null,
    room_fee_share: 0, items_total: null, subtotal: null, discount_kind: null, discount_value: null, discount_amount: 0, discount_reason: null, total: null, pay_later: 0,
  };
}

/** Mirrors bundle_void_for_item(): a bundle line removed from a bill takes the unused bundle with it. */
function voidBundles(s: Snapshot, itemIds: string[]) {
  return (s.customer_bundles ?? []).map((b) => (b.order_item_id && itemIds.includes(b.order_item_id) && !b.voided_at && b.minutes_used === 0 ? { ...b, voided_at: new Date().toISOString() } : b));
}

export function applyOp(s: Snapshot, op: Op): Snapshot {
  const p = op.payload as P;
  const at = op.at;
  const rollover = s.settings.day_rollover_hour;
  // A day closed early ends at its close (mirrors public.business_day()).
  const businessDay = (t: string, r: number) => tillDayAt(s, t) ?? businessDayAt(t, r, [s.cash_day, s.last_cash_day]);
  switch (op.type) {
    case "open_day": {
      const day = businessDay(at, rollover);
      if (s.cash_day?.business_day === day) return s;
      // The day being replaced is still needed: it tells which day comes after an early close.
      const last = s.cash_day && s.cash_day.business_day < day ? s.cash_day : s.last_cash_day;
      return { ...s, last_cash_day: last, cash_day: { business_day: day, opening_float: Number(p.opening_float) || 0, opened_at: at, closing_counted: null, expected_cash: null, closed_at: null, note: "" } };
    }
    case "cash_out":
      if (s.cash_outs.some((c) => c.id === p.id)) return s;
      return { ...s, cash_outs: [...s.cash_outs, { id: p.id, business_day: businessDay(at, rollover), amount: round2(Number(p.amount)), reason: p.reason, created_at: at }] };
    case "close_day":
      if (!s.cash_day || s.cash_day.business_day !== p.business_day) return s;
      return { ...s, cash_day: { ...s.cash_day, closing_counted: round2(Number(p.counted)), closed_at: at, note: p.note ?? "" } };
    case "till_open":
    case "till_receive": {
      const tills = s.tills ?? [];
      if (tills.some((t) => t.id === p.id) || tills.some((t) => !t.closed_at)) return s;
      const prev = op.type === "till_receive" ? tills.find((t) => t.id === p.from_till) : undefined;
      if (op.type === "till_receive" && (!prev || !prev.closed_at || prev.received_at)) return s;
      const lastDay = tills.map((t) => t.business_day).sort().at(-1);
      const clockDay = businessDayAt(at, rollover, [s.cash_day, s.last_cash_day]);
      const day = lastDay && lastDay > clockDay ? lastDay : clockDay;
      const cash = round2(Number(p.cash) || 0);
      const counts = (p.counts ?? {}) as Record<string, number>;
      const till = {
        id: p.id, business_day: day, opened_by: s.me.user_id, opened_at: at, opening_cash: cash, opening_counts: counts, from_till: prev?.id ?? null, shift_id: null,
        closed_at: null, closed_by: null, closing_cash: null, closing_counts: null, system_counts: null, expected_cash: null, totals: null, close_note: "",
        handed_to: null, received_at: null, received_by: null, received_cash: null, received_counts: null, receive_note: "", mismatch: false,
      };
      const list = prev
        ? tills.map((t) => (t.id === prev.id ? { ...t, received_at: at, received_by: s.me.user_id, received_cash: cash, received_counts: counts, receive_note: p.note ?? "" } : t))
        : tills;
      const newDay = s.cash_day?.business_day !== day;
      return {
        ...s,
        tills: [...list, till],
        ...(newDay ? { last_cash_day: s.cash_day ?? s.last_cash_day, cash_day: { business_day: day, opening_float: cash, opened_at: at, closing_counted: null, expected_cash: null, closed_at: null, note: "" } } : {}),
      };
    }
    case "till_handoff": {
      const t = (s.tills ?? []).find((x) => x.id === p.till_id);
      if (!t || t.closed_at) return s;
      const totals = tillStats(s, { ...t, closed_at: at }, new Date(at));
      const closed = { ...t, closed_at: at, closed_by: s.me.user_id, closing_cash: round2(Number(p.cash) || 0), closing_counts: p.counts ?? {}, expected_cash: totals.expected, totals, close_note: p.note ?? "", handed_to: p.to ?? null };
      return { ...s, tills: (s.tills ?? []).map((x) => (x.id === t.id ? closed : x)) };
    }
    case "ensure_customer": {
      if (s.customers.some((c) => c.id === p.id || c.phone === p.phone)) return s;
      return { ...s, customers: [...s.customers, { id: p.id, phone: p.phone, name: p.name ?? "", code: null, debt_limit: 0, outstanding: 0 }] };
    }
    case "rename_customer":
      return { ...s, customers: patch(s.customers, resolveCustomer(s, p.customer_id), () => ({ name: p.name })) };
    case "open_bill": {
      const cid = resolveCustomer(s, p.customer_id);
      if (s.bills.some((b) => b.id === p.id) || openBillOf(s, cid)) return s;
      return { ...s, bills: [...s.bills, newBill(p.id, cid, p.place_id ?? null, p.session_id ?? null, at)] };
    }
    case "open_takeaway": {
      // A bill with no phone: its own hidden customer row (see src/lib/takeaway.ts), named by the optional label.
      if (s.bills.some((b) => b.id === p.id)) return s;
      const label = String(p.label ?? "").trim().slice(0, 80);
      const customers = s.customers.some((c) => c.id === p.customer_id)
        ? s.customers
        : [...s.customers, { id: p.customer_id, phone: takeawayPhone(p.customer_id), name: label, code: null, debt_limit: 0, outstanding: 0 }];
      return { ...s, customers, bills: [...s.bills, newBill(p.id, p.customer_id, null, null, at)] };
    }
    case "start_session": {
      if (s.sessions.some((x) => x.id === p.id)) return s;
      const cid = resolveCustomer(s, p.customer_id);
      let bills = s.bills;
      const existing = openBillOf(s, cid);
      if (existing) bills = patch(bills, existing.id, () => ({ place_id: p.place_id, session_id: p.id }));
      else bills = [...bills, newBill(p.bill_id, cid, p.place_id, p.id, at)];
      return {
        ...s,
        sessions: [...s.sessions, {
          id: p.id, place_id: p.place_id, booker_customer_id: cid, booking_id: p.booking_id ?? null, kind: p.kind, planned_end: p.kind === "fixed" ? p.planned_end : null,
          group_size: p.group_size ?? null, status: "active", started_at: at, ended_at: null, alert_ack_for: null, billed_minutes: null, room_fee: null, overstay_charged: null, split_mode: null,
        }],
        segments: [...s.segments, { id: p.segment_id, session_id: p.id, mode_id: p.mode_id, rate: rateFor(s.modes, s.mode_prices, p.place_id, p.mode_id), started_at: at, ended_at: null }],
        bills,
        bookings: p.booking_id ? patch(s.bookings, p.booking_id, () => ({ status: "started" as const, session_id: p.id })) : s.bookings,
      };
    }
    case "change_mode": {
      if (s.segments.some((g) => g.id === p.segment_id)) return s;
      const placeId = s.sessions.find((x) => x.id === p.session_id)?.place_id;
      return {
        ...s,
        segments: [
          ...s.segments.map((g) => (g.session_id === p.session_id && !g.ended_at ? { ...g, ended_at: at } : g)),
          { id: p.segment_id, session_id: p.session_id, mode_id: p.mode_id, rate: rateFor(s.modes, s.mode_prices, placeId, p.mode_id), started_at: at, ended_at: null },
        ],
      };
    }
    case "update_session":
      return {
        ...s,
        sessions: patch(s.sessions, p.session_id, (x) => ({
          kind: p.kind ?? x.kind,
          planned_end: p.kind === "open" ? null : "planned_end" in p ? p.planned_end : x.planned_end,
          group_size: "group_size" in p ? (p.group_size ?? null) : x.group_size,
        })),
      };
    case "ack_session_alert":
      return { ...s, sessions: patch(s.sessions, p.session_id, () => ({ alert_ack_for: p.planned_end })) };
    case "add_member": {
      const cid = resolveCustomer(s, p.customer_id);
      const sess = s.sessions.find((x) => x.id === p.session_id);
      if (!sess) return s;
      const existing = openBillOf(s, cid);
      if (existing) return { ...s, bills: patch(s.bills, existing.id, () => ({ place_id: sess.place_id, session_id: sess.id })) };
      if (s.bills.some((b) => b.id === p.bill_id)) return s;
      return { ...s, bills: [...s.bills, newBill(p.bill_id, cid, sess.place_id, sess.id, at)] };
    }
    case "end_session": {
      const sess = s.sessions.find((x) => x.id === p.session_id);
      if (!sess || sess.status === "ended") return s;
      const shares = (p.shares ?? []) as { bill_id: string; amount: number }[];
      return {
        ...s,
        sessions: patch(s.sessions, sess.id, () => ({ status: "ended" as const, ended_at: at, billed_minutes: p.billed_minutes, room_fee: p.room_fee, overstay_charged: !!p.overstay_charged, split_mode: p.split_mode })),
        segments: s.segments.map((g) => (g.session_id === sess.id && !g.ended_at ? { ...g, ended_at: at } : g)),
        bills: s.bills.map((b) => {
          const sh = shares.find((x) => x.bill_id === b.id);
          return sh ? { ...b, room_fee_share: round2(sh.amount) } : b;
        }),
        ...(p.bundle && !(s.bundle_uses ?? []).some((u) => u.id === p.bundle.id)
          ? {
              customer_bundles: (s.customer_bundles ?? []).map((cb) => (cb.id === p.bundle.bundle_id ? { ...cb, minutes_used: Math.min(cb.minutes_total, cb.minutes_used + Number(p.bundle.minutes)) } : cb)),
              bundle_uses: [...(s.bundle_uses ?? []), { id: p.bundle.id, bundle_id: p.bundle.bundle_id, session_id: sess.id, minutes: Number(p.bundle.minutes), amount: Number(p.bundle.amount), at }],
            }
          : {}),
      };
    }
    case "staff_order": {
      if (s.orders.some((o) => o.id === p.order_id)) return s;
      const bill = s.bills.find((b) => b.id === p.bill_id);
      if (!bill) return s;
      const order: Order = { id: p.order_id, customer_id: bill.customer_id, place_id: bill.place_id, bill_id: bill.id, source: "staff", status: "accepted", note: p.note ?? "", created_at: at, accepted_at: at, served_at: null, cancel_reason: null, created_by: op.by ?? null, accepted_by: op.by ?? null };
      return { ...s, orders: [...s.orders, order], order_items: [...s.order_items, ...buildOrderItems(s, p.order_id, p.items ?? [])] };
    }
    case "accept_order": {
      const o = s.orders.find((x) => x.id === p.order_id);
      if (!o || o.status !== "new") return s;
      let bills = s.bills;
      let bill = openBillOf(s, o.customer_id);
      if (!bill) {
        const sess = o.place_id ? s.sessions.find((x) => x.place_id === o.place_id && x.status === "active") : undefined;
        bill = newBill(p.bill_id, o.customer_id, o.place_id, sess?.id ?? null, at);
        bills = [...bills, bill];
      }
      return { ...s, bills, orders: patch(s.orders, o.id, () => ({ status: "accepted" as const, bill_id: bill!.id, accepted_at: at, accepted_by: op.by ?? null })) };
    }
    case "reject_order":
      return { ...s, orders: s.orders.map((o) => (o.id === p.order_id && o.status === "new" ? { ...o, status: "rejected" as const, cancel_reason: p.reason ?? "", cancelled_by: op.by ?? null } : o)) };
    case "serve_order":
      return { ...s, orders: s.orders.map((o) => (o.id === p.order_id && o.status === "accepted" ? { ...o, status: "served" as const, served_at: at, served_by: op.by ?? null } : o)) };
    case "cancel_order":
      return { ...s, customer_bundles: voidBundles(s, s.order_items.filter((i) => i.order_id === p.order_id).map((i) => i.id)), orders: s.orders.map((o) => (o.id === p.order_id && (o.status === "accepted" || o.status === "served") ? { ...o, status: "cancelled" as const, cancel_reason: p.reason, cancelled_at: at, cancelled_by: op.by ?? null } : o)) };
    case "move_bill": {
      const sess = p.place_id ? s.sessions.find((x) => x.place_id === p.place_id && x.status === "active") : undefined;
      return { ...s, bills: patch(s.bills, p.bill_id, () => ({ place_id: p.place_id ?? null, session_id: sess?.id ?? null })) };
    }
    case "move_bill_to_customer": {
      const src = s.bills.find((b) => b.id === p.bill_id && b.status === "open");
      if (!src) return s;
      const to = resolveCustomer(s, p.customer_id);
      if (to === src.customer_id) return s;
      const sess = src.session_id ? s.sessions.find((x) => x.id === src.session_id && x.status === "active") : undefined;
      const booker = sess?.booker_customer_id === src.customer_id;
      const sessions = booker && sess ? patch(s.sessions, sess.id, () => ({ booker_customer_id: to })) : s.sessions;
      const dst = openBillOf(s, to);
      if (booker && dst?.session_id && dst.session_id !== src.session_id && s.sessions.some((x) => x.id === dst.session_id && x.status === "active")) return s;
      if (!dst) {
        return { ...s, sessions, bills: patch(s.bills, src.id, () => ({ customer_id: to })), orders: s.orders.map((o) => (o.bill_id === src.id ? { ...o, customer_id: to } : o)) };
      }
      return {
        ...s,
        sessions,
        bills: patch(s.bills.filter((b) => b.id !== src.id), dst.id, (b) => ({
          room_fee_share: round2(b.room_fee_share + src.room_fee_share),
          ...(booker ? { place_id: src.place_id, session_id: src.session_id } : {}),
        })),
        orders: s.orders.map((o) => (o.bill_id === src.id ? { ...o, bill_id: dst.id, customer_id: to } : o)),
        payments: s.payments.map((x) => (x.bill_id === src.id ? { ...x, bill_id: dst.id } : x)),
      };
    }
    case "checkout": {
      const bill = s.bills.find((b) => b.id === p.bill_id);
      if (!bill || bill.status !== "open") return s;
      const items = itemsTotalFor(s, bill.id);
      const typed = billTotals(items, bill.room_fee_share, { kind: p.discount_kind ?? null, value: Number(p.discount_value) || 0 });
      // VIP: automatic, and the bigger discount wins (no stacking), as the server does.
      const vip = billVipOff(s, bill);
      const vipOn = vipWins(vip, typed.discountAmount);
      const tot = vipOn ? billTotals(items, bill.room_fee_share, { kind: "amount", value: vip!.total }) : typed;
      const day = businessDay(at, rollover);
      const pays = ((p.payments ?? []) as { id: string; method: "cash" | "instapay" | "vf_cash"; amount: number }[])
        .filter((x) => x.amount > 0)
        .map((x) => ({ id: x.id, bill_id: bill.id, method: x.method, amount: round2(x.amount), kind: "bill" as const, paid_at: at, business_day: day }));
      const payLater = round2(Number(p.pay_later) || 0);
      // Paid before (a reopened bill): only the difference was due; any excess went back from the drawer.
      const prior = round2(s.payments.filter((x) => x.bill_id === bill.id && !x.voided_at).reduce((a, x) => a + x.amount, 0));
      const refund = prior > tot.total + 0.009 && !pays.length && !payLater ? round2(prior - tot.total) : 0;
      return {
        ...s,
        cash_outs: refund > 0 && !s.cash_outs.some((c) => c.id === `refund:${op.id}`)
          ? [...s.cash_outs, { id: `refund:${op.id}`, business_day: day, amount: refund, reason: "Refund", created_at: at }]
          : s.cash_outs,
        bills: patch(s.bills, bill.id, () => ({
          status: "closed" as const, closed_at: at, closed_by: op.by ?? null, business_day: day, items_total: items, subtotal: tot.subtotal,
          discount_kind: vipOn ? "vip" : tot.discountAmount > 0 ? p.discount_kind : null,
          discount_value: vipOn ? null : tot.discountAmount > 0 ? Number(p.discount_value) : null,
          discount_amount: tot.discountAmount, discount_reason: vipOn ? "VIP" : tot.discountAmount > 0 ? p.discount_reason : null, total: tot.total, pay_later: payLater,
          vip_time_off: vipOn ? vip!.time : 0, vip_fnb_off: vipOn ? vip!.fnb : 0,
        })),
        payments: [...s.payments.filter((x) => !pays.some((y) => y.id === x.id)), ...pays],
        customers: payLater > 0 ? patch(s.customers, bill.customer_id, (c) => ({ outstanding: round2(c.outstanding + payLater) })) : s.customers,
      };
    }
    case "pay_debt": {
      const cid = resolveCustomer(s, p.customer_id);
      if (s.payments.some((x) => x.id === op.id)) return s;
      const day = businessDay(at, rollover);
      return {
        ...s,
        customers: patch(s.customers, cid, (c) => ({ outstanding: round2(Math.max(0, c.outstanding - Number(p.amount))) })),
        payments: [...s.payments, { id: op.id, bill_id: "", method: p.method, amount: round2(Number(p.amount)), kind: "debt", paid_at: at, business_day: day }],
      };
    }
    case "booking_decide":
      return { ...s, bookings: patch(s.bookings, p.booking_id, () => ({ status: p.status, decided_by: op.by ?? null })) };
    case "booking_create":
      if (s.bookings.some((b) => b.id === p.id)) return s;
      return {
        ...s,
        bookings: [...s.bookings, {
          id: p.id, customer_id: resolveCustomer(s, p.customer_id), place_id: p.place_id, mode_id: p.mode_id, starts_at: p.starts_at, duration_minutes: p.duration_minutes,
          group_size: p.group_size ?? null, note: p.note ?? "", status: "confirmed", source: "staff", session_id: null, created_at: at, open_ended: !!p.open_ended,
        }],
      };
    case "edit_item": {
      const q = Number(p.qty);
      return {
        ...s,
        customer_bundles: q === 0 ? voidBundles(s, [p.item_id]) : s.customer_bundles,
        order_items: s.order_items.map((i) =>
          i.id !== p.item_id || i.voided_at ? i : q === 0 ? { ...i, voided_at: at, void_reason: p.reason } : { ...i, qty: q },
        ),
      };
    }
    case "cancel_part": {
      // Cancel some of a line: it keeps the rest, and a removed line holds the cancelled count.
      const it = s.order_items.find((i) => i.id === p.item_id);
      const cut = Number(p.qty);
      if (!it || it.voided_at || !(cut >= 1) || cut > it.qty || s.order_items.some((i) => i.id === p.void_id)) return s;
      if (cut === it.qty) {
        return { ...s, customer_bundles: voidBundles(s, [it.id]), order_items: patch(s.order_items, it.id, () => ({ voided_at: at, void_reason: p.reason })) };
      }
      const removed: OrderItem = { ...it, id: p.void_id, qty: cut, voided_at: at, void_reason: p.reason };
      return { ...s, order_items: [...s.order_items.map((i) => (i.id === it.id ? { ...i, qty: it.qty - cut } : i)), removed] };
    }
    case "edit_options": {
      const it = s.order_items.find((i) => i.id === p.item_id);
      const m = it ? s.items.find((x) => x.id === it.menu_item_id) : undefined;
      const o = it ? s.orders.find((x) => x.id === it.order_id) : undefined;
      if (!it || !m || it.voided_at || !o || (o.status !== "new" && o.status !== "accepted")) return s;
      return { ...s, order_items: patch(s.order_items, it.id, () => ({ options: chosenOptions(m, p.options ?? []) })) };
    }
    case "transfer_booker":
      return { ...s, sessions: patch(s.sessions, p.session_id, () => ({ booker_customer_id: resolveCustomer(s, p.customer_id) })) };
    case "sell_bundle": {
      if ((s.customer_bundles ?? []).some((b) => b.id === p.id)) return s;
      const plan = (s.bundle_plans ?? []).find((x) => x.id === p.plan_id);
      if (!plan) return s;
      const cid = resolveCustomer(s, p.customer_id);
      let bills = s.bills;
      let bill = openBillOf(s, cid);
      if (!bill) {
        bill = newBill(p.bill_id, cid, null, null, at);
        bills = [...bills, bill];
      }
      const order: Order = { id: p.order_id, customer_id: cid, place_id: bill.place_id, bill_id: bill.id, source: "staff", status: "accepted", note: "", created_at: at, accepted_at: at, served_at: null, cancel_reason: null };
      return {
        ...s,
        bills,
        orders: [...s.orders, order],
        order_items: [...s.order_items, { id: p.item_id, order_id: p.order_id, menu_item_id: null, name_ar: plan.name_ar, name_en: plan.name_en, unit_price: plan.price, qty: 1, options: [], note: "" }],
        customer_bundles: [...(s.customer_bundles ?? []), {
          id: p.id, customer_id: cid, plan_id: plan.id, name_ar: plan.name_ar, name_en: plan.name_en, mode_id: plan.mode_id, minutes_total: plan.hours * 60, minutes_used: 0,
          price: plan.price, order_item_id: p.item_id, expires_at: new Date(Date.parse(at) + plan.valid_days * 86_400_000).toISOString(), voided_at: null, created_at: at,
        }],
      };
    }
    case "stock_adjust":
      return {
        ...s,
        items: patch(s.items, p.menu_item_id, (m) => {
          const cur = m.stock_qty ?? 0;
          const q = Math.abs(Number(p.qty) || 0);
          const next = round2(p.reason === "count" ? Number(p.qty) || 0 : p.reason === "waste" ? cur - q : cur + q);
          const available = next <= 0 && m.available ? false : next > 0 && !m.available && m.stock_auto_off ? true : m.available;
          return { stock_qty: next, available, stock_auto_off: available !== m.available ? next <= 0 : m.stock_auto_off };
        }),
      };
    case "set_item_available":
      return { ...s, items: patch(s.items, p.menu_item_id, () => ({ available: !!p.available })) };
    case "handle_call":
      return {
        ...s,
        staff_calls: (s.staff_calls ?? []).map((c) =>
          !c.handled_at && (c.id === p.call_id || (p.place_id && c.place_id === p.place_id)) ? { ...c, handled_at: at, handled_by: op.by ?? null } : c,
        ),
      };
    case "set_offers":
      return { ...s, customers: patch(s.customers, resolveCustomer(s, p.customer_id), () => ({ offers_opt_in: !!p.on })) };
    default:
      return s;
  }
}

export { upsert };
