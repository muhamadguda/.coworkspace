"use client";

import { formatClock, formatMoney } from "@/lib/i18n";
import { printHtml, receiptHtml, type ReceiptData, type ReceiptLine } from "@/lib/print";
import { openWhatsApp } from "@/lib/phone";
import type { DictKey } from "@/lib/dict";
import type { Bill, Lang, Segment, Session, Snapshot } from "@/lib/types";
import { activeBundlesOf, billRoomAmount, billItemsTotal, bundleUseOfSession, customerById, dayStats, fmtHours, itemsOf, liveRoomFee, ordersOfBill, placeById } from "./derive";
import { timeRows } from "@/lib/timeBill";
import { supabase } from "@/lib/supabase";
import { billTotals } from "@/lib/billing";
import { billVipOff } from "./reducer";
import { pct, vipWins } from "@/lib/vip";
import { isTakeaway, whoLabel } from "@/lib/takeaway";

type T = (k: DictKey, v?: Record<string, string | number>) => string;

const fmtTime = (iso: string, lang: Lang) =>
  new Date(iso).toLocaleTimeString(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Cairo" });
const fmtDate = (iso: string, lang: Lang) =>
  new Intl.DateTimeFormat(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { timeZone: "Africa/Cairo", dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

// The counter's snapshot only carries sessions of open bills. Sessions of closed bills are kept here
// (seen before checkout, or fetched for the recent bills list) so a reprint still shows the time details.
const seenSessions = new Map<string, { session: Session; segments: Segment[] }>();

function sessionOf(snap: Snapshot, id: string): { session: Session; segments: Segment[] } | null {
  const session = snap.sessions.find((x) => x.id === id);
  if (session) {
    const got = { session, segments: snap.segments.filter((g) => g.session_id === id) };
    seenSessions.set(id, got);
    return got;
  }
  return seenSessions.get(id) ?? null;
}

/** Fetches the sessions of these bills that the snapshot no longer carries. Quietly does nothing offline. */
export async function loadBillSessions(snap: Snapshot, bills: Bill[]): Promise<void> {
  const ids = [...new Set(bills.map((b) => b.session_id).filter((x): x is string => !!x))].filter((id) => !snap.sessions.some((x) => x.id === id) && !seenSessions.has(id));
  if (!ids.length) return;
  try {
    const sb = supabase();
    const [ss, gs] = await Promise.all([sb.from("room_sessions").select("*").in("id", ids), sb.from("session_segments").select("*").in("session_id", ids)]);
    if (ss.error || gs.error) return;
    for (const session of (ss.data ?? []) as Session[]) {
      const segments = ((gs.data ?? []) as Segment[]).filter((g) => g.session_id === session.id).map((g) => ({ ...g, rate: Number(g.rate) }));
      seenSessions.set(session.id, { session, segments });
    }
  } catch {
    // offline: the reprint shows the time line without its breakdown
  }
}

type BillOpts = { preBill?: boolean; discount?: { kind: "amount" | "percent" | null; value: number } };

export function printBill(snap: Snapshot, bill: Bill, lang: Lang, t: T, opts: BillOpts = {}) {
  printHtml(receiptHtml(buildBillReceipt(snap, bill, lang, t, opts)));
}

/** Plain-text receipt in WhatsApp, ready to send to the customer's number. */
export function whatsappBill(snap: Snapshot, bill: Bill, lang: Lang, t: T) {
  const cust = customerById(snap, bill.customer_id);
  if (!cust || isTakeaway(cust)) return; // a takeaway bill has no phone to send to
  const d = buildBillReceipt(snap, bill, lang, t, {});
  const out: string[] = [`*${d.venue.name} · ${d.title}*`];
  for (const m of d.meta) if (m.value) out.push(m.label ? `${m.label}: ${m.value}` : m.value);
  out.push("");
  for (const l of d.lines) {
    out.push(`${l.qty && l.qty > 1 ? `${l.qty}× ` : ""}${l.label}: ${formatMoney(l.amount)}`);
    for (const x of l.details ?? []) out.push(`  ${x.label}${x.amount != null ? `: ${formatMoney(x.amount)}` : ""}${x.note ? `\n  ${x.note}` : ""}`);
    if (l.sub) out.push(`  ${l.sub}`);
  }
  out.push("");
  for (const x of d.totals) out.push(x.strong ? `*${x.label}: ${formatMoney(x.value)}*` : `${x.label}: ${formatMoney(x.value)}`);
  for (const x of d.payments ?? []) out.push(`${x.label}: ${formatMoney(x.value)}`);
  const b = activeBundlesOf(snap, bill.customer_id)[0];
  if (b) out.push("", b.unlimited ? t("wa.msgPass", { name: lang === "ar" ? b.name_ar : b.name_en, d: fmtDay(b.expires_at, lang) }) : t("wa.msgBundle", { h: fmtHours(b.minutes_total - b.minutes_used), d: fmtDay(b.expires_at, lang) }));
  out.push("", t("wa.thanks"));
  if (snap.settings.google_review_url) out.push(t("wa.reviewLine", { url: snap.settings.google_review_url }));
  if (d.venue.footer) out.push(d.venue.footer);
  openWhatsApp(cust.phone, out.join("\n"));
}

/** Asks the customer for a Google review on WhatsApp. */
export function whatsappReview(snap: Snapshot, customerId: string, t: T) {
  const cust = customerById(snap, customerId);
  const url = snap.settings.google_review_url;
  if (!cust || !url || isTakeaway(cust)) return;
  openWhatsApp(cust.phone, t("wa.msgReview", { name: cust.name ? ` ${cust.name}` : "", url }));
}

export const fmtDay = (iso: string, lang: Lang) =>
  new Intl.DateTimeFormat(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { timeZone: "Africa/Cairo", day: "numeric", month: "short" }).format(new Date(iso));

function buildBillReceipt(snap: Snapshot, bill: Bill, lang: Lang, t: T, opts: BillOpts): ReceiptData {
  const nm = (o: { name_ar: string; name_en: string } | undefined | null) => (o ? (lang === "ar" ? o.name_ar : o.name_en) : "");
  const cust = customerById(snap, bill.customer_id);
  const place = placeById(snap, bill.place_id);
  const lines: ReceiptLine[] = [];
  for (const o of ordersOfBill(snap, bill.id)) {
    if (o.status !== "accepted" && o.status !== "served") continue;
    for (const i of itemsOf(snap, o.id).filter((x) => !x.voided_at)) {
      lines.push({ label: nm(i), qty: i.qty, amount: i.qty * i.unit_price, sub: i.options.map((x) => (lang === "ar" ? x.choice_ar : x.choice_en)).join(" · ") || undefined });
    }
  }
  const now = new Date();
  const room = billRoomAmount(snap, bill, now);
  if (bill.session_id && (room.amount > 0 || bundleUseOfSession(snap, bill.session_id).length)) {
    const found = sessionOf(snap, bill.session_id);
    let sub: string | undefined;
    let details: ReceiptLine["details"];
    if (found) {
      const { session: sess, segments } = found;
      const end = sess.ended_at ? new Date(sess.ended_at) : now;
      const fee = liveRoomFee({ ...snap, sessions: [sess, ...snap.sessions.filter((x) => x.id !== sess.id)], segments: [...segments, ...snap.segments.filter((g) => g.session_id !== sess.id)] }, sess, end, sess.overstay_charged ?? true);
      details = timeRows({
        segments,
        fee,
        end: sess.ended_at,
        nowMs: now.getTime(),
        lang,
        modeName: (id) => nm(snap.modes.find((m) => m.id === id)),
        words: { span: t("r.span"), now: t("r.now"), extra: t("ss.minimumOrRounding"), happy: t("hh.title") },
        money: formatMoney,
      });
      const used = bundleUseOfSession(snap, sess.id);
      if (used.length) sub = `${t("bu.used")}: ${used.map((u) => `${formatClock(u.minutes)} −${formatMoney(u.amount)}`).join(", ")}`;
      else if (room.amount !== fee.fee) sub = t("r.shareOf", { total: formatMoney(fee.fee) });
    }
    lines.push({ label: t("ss.roomFee"), amount: room.amount, details, sub });
  }
  const closed = bill.status === "closed";
  const items = billItemsTotal(snap, bill.id);
  // VIP: on a closed bill its two lines as charged; on a pre-bill what VIP takes off now (bigger discount wins, no stacking).
  const typed = billTotals(items, room.amount, opts.discount ?? { kind: null, value: 0 });
  const vip = closed ? null : billVipOff(snap, bill, room.amount);
  const vipOn = !closed && vipWins(vip, typed.discountAmount);
  const tot = closed
    ? { subtotal: bill.subtotal ?? 0, discountAmount: bill.discount_amount, total: bill.total ?? 0 }
    : vipOn ? billTotals(items, room.amount, { kind: "amount", value: vip!.total }) : typed;
  const totals = [{ label: t("common.subtotal"), value: tot.subtotal }];
  if (closed && bill.discount_kind === "vip") {
    if (bill.vip_time_off) totals.push({ label: t("vip.timeLine"), value: -bill.vip_time_off });
    if (bill.vip_fnb_off) totals.push({ label: t("vip.fnbLine"), value: -bill.vip_fnb_off });
  } else if (vipOn) {
    if (vip!.time > 0) totals.push({ label: t("vip.time", { p: pct(vip!.time_pct) }), value: -vip!.time });
    if (vip!.fnb > 0) totals.push({ label: t("vip.fnb", { p: pct(vip!.fnb_pct) }), value: -vip!.fnb });
  } else if (tot.discountAmount > 0) totals.push({ label: `${t("co.discount")}${bill.discount_reason ? ` (${bill.discount_reason})` : ""}`, value: -tot.discountAmount });
  totals.push({ label: t("common.total"), value: tot.total, strong: true } as { label: string; value: number; strong?: boolean });
  const pays = closed ? snap.payments.filter((p) => p.bill_id === bill.id && p.kind === "bill" && !p.voided_at) : [];
  const payments = pays.map((p) => ({ label: t(`co.${p.method}` as DictKey), value: p.amount }));
  if (closed && bill.pay_later > 0) payments.push({ label: t("r.payLater"), value: bill.pay_later });

  return {
      lang,
      title: opts.preBill || !closed ? t("r.preBill") : t("r.receipt"),
      venue: { name: snap.settings.venue_name, address: snap.settings.venue_address, whatsapp: snap.settings.venue_whatsapp, footer: lang === "ar" ? snap.settings.receipt_footer_ar : snap.settings.receipt_footer_en },
      meta: [
        { label: t("r.no"), value: bill.id.slice(0, 8).toUpperCase() },
        { label: t("r.customer"), value: isTakeaway(cust) ? whoLabel(cust, t("bl.takeaway")) : [cust?.name, cust?.phone].filter(Boolean).join(" · ") },
        ...(cust?.code && !isTakeaway(cust) ? [{ label: t("common.code"), value: cust.code }] : []),
        { label: t("r.place"), value: place ? nm(place) : t("common.counter") },
        { label: "", value: fmtDate(bill.closed_at ?? now.toISOString(), lang) },
      ],
      lines,
      totals,
      payments,
  };
}

export function printDayReport(snap: Snapshot, day: string, lang: Lang, t: T, counted?: number) {
  const st = dayStats(snap, day);
  printHtml(
    receiptHtml({
      lang,
      title: `${t("d.title")} · ${day}`,
      venue: { name: snap.settings.venue_name, address: snap.settings.venue_address, whatsapp: "", footer: snap.me.name },
      meta: [
        { label: "", value: fmtDate(new Date().toISOString(), lang) },
        ...(st.takeaway.count ? [{ label: t("bl.takeawayDay"), value: `${st.takeaway.count} · ${formatMoney(st.takeaway.total)}` }] : []),
      ],
      lines: [
        { label: t("co.cash"), amount: st.byMethod.cash },
        { label: t("co.instapay"), amount: st.byMethod.instapay },
        { label: t("co.vf_cash"), amount: st.byMethod.vf_cash },
        { label: t("d.payLater"), amount: st.payLater },
        ...st.outs.map((o) => ({ label: `${t("d.cashOut")}: ${o.reason}`, amount: -o.amount })),
        // Every bill of the day, for the owner to look over.
        ...snap.bills
          .filter((b) => b.status === "closed" && b.business_day === day)
          .sort((a, b) => (a.closed_at ?? "").localeCompare(b.closed_at ?? ""))
          .map((b) => {
            const pays = snap.payments.filter((p) => p.bill_id === b.id && !p.voided_at);
            return {
              label: `${b.closed_at ? fmtTime(b.closed_at, lang) : ""} ${whoLabel(customerById(snap, b.customer_id), t("bl.takeaway"))}`,
              sub: [...pays.map((p) => `${t(`co.${p.method}` as DictKey)} ${formatMoney(p.amount)}`), ...(b.pay_later > 0 ? [`${t("d.payLater")} ${formatMoney(b.pay_later)}`] : [])].join(" · ") || undefined,
              amount: b.total ?? 0,
            };
          }),
      ],
      totals: [
        { label: t("d.opening"), value: st.opening },
        { label: t("d.expected"), value: st.expected, strong: true },
        ...(counted != null ? [{ label: t("d.counted"), value: counted }, { label: t("d.difference"), value: Math.round((counted - st.expected) * 100) / 100 }] : []),
      ],
    }),
  );
}
