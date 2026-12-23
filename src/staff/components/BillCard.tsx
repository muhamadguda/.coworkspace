"use client";

import { useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { Bill } from "@/lib/types";
import { Button, Card, Field, Input, Pill, Segmented, Sheet, cx } from "@/components/ui";
import { billItemsTotal, bundleOfItem, billRoomAmount, customerById, itemsOf, openBillOfCustomer, ordersOfBill, placeById } from "../derive";
import { dispatch } from "../store";
import { useNow, useSnap } from "../hooks";
import { printBill } from "../receipts";
import { OrderPad } from "./OrderPad";
import { CheckoutSheet } from "./CheckoutSheet";
import { CustomerPicker } from "./CustomerPicker";

export function BillCard({ bill, compact }: { bill: Bill; compact?: boolean }) {
  const { t, n, money, time, lang } = useI18n();
  const snap = useSnap();
  const now = useNow(15000);
  const [pad, setPad] = useState(false);
  const [moving, setMoving] = useState(false);
  const [checkout, setCheckout] = useState(false);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [voiding, setVoiding] = useState<string | null>(null);
  const editingBundle = editing ? !!bundleOfItem(snap, editing) : false;
  const [editQty, setEditQty] = useState("1");
  const [handover, setHandover] = useState(false);
  const cust = customerById(snap, bill.customer_id);
  const place = placeById(snap, bill.place_id);
  const orders = ordersOfBill(snap, bill.id).filter((o) => o.status !== "rejected");
  const liveOrders = orders.filter((o) => o.status !== "cancelled");
  // Every cancelled item once, in its own list: items of cancelled orders (the order's reason) and items
  // removed one by one (their own reason). A struck-out copy inside each order read as a double cancel.
  const cancelled = orders
    .flatMap((o) => itemsOf(snap, o.id).flatMap((i) => (i.voided_at ? [{ i, reason: i.void_reason ?? "", at: i.voided_at }] : o.status === "cancelled" ? [{ i, reason: o.cancel_reason ?? "", at: o.cancelled_at ?? o.created_at }] : [])))
    .sort((a, b) => b.at.localeCompare(a.at));
  const liveItems = (orderId: string) => itemsOf(snap, orderId).filter((i) => !i.voided_at);
  const cancellingItems = cancelling ? liveItems(cancelling) : [];
  const items = billItemsTotal(snap, bill.id);
  const room = billRoomAmount(snap, bill, now);
  const sess = bill.session_id ? snap.sessions.find((s) => s.id === bill.session_id) : undefined;
  const isBooker = sess?.booker_customer_id === bill.customer_id;
  const title = cust?.name || cust?.phone || "—";

  return (
    <Card className="p-3 grid gap-3" data-bill={bill.id}>
      <div className="flex items-start justify-between gap-2">
        <div className="grid min-w-0">
          <span className="font-semibold truncate">
            {title} {isBooker ? <Pill tone="accent">{t("ss.booker")}</Pill> : null}
          </span>
          <span className="num text-xs text-muted">{cust?.phone}{cust?.code ? ` · ${cust.code}` : ""}</span>
        </div>
        <div className="text-end">
          <div className="num font-bold text-lg">{money(items + room.amount)}</div>
          {!compact ? <div className="text-xs text-muted">{place ? n(place) : t("common.counter")}</div> : null}
        </div>
      </div>

      {liveOrders.length ? (
        <ul className="grid gap-1.5">
          {liveOrders.map((o) => {
            const live = liveItems(o.id);
            return (
              <li key={o.id} className={cx("grid gap-0.5 border-s-4 ps-2", o.status === "new" ? "border-warn" : o.status === "served" ? "border-free" : "border-accent")}>
                {live.map((i) => (
                  <div key={i.id} className="flex justify-between gap-2 text-sm" data-item={i.id}>
                    <span className="min-w-0">
                      <span className="num">{i.qty}×</span> {lang === "ar" ? i.name_ar : i.name_en}
                      {i.options.length ? <span className="text-muted"> · {i.options.map((x) => (lang === "ar" ? x.choice_ar : x.choice_en)).join(" · ")}</span> : null}
                      {i.note ? <span className="text-muted"> · {i.note}</span> : null}
                    </span>
                    <span className="flex items-center gap-2 shrink-0">
                      <span className="num">{money(i.qty * i.unit_price)}</span>
                      {o.status === "accepted" || o.status === "served" ? (
                        <>
                          <button type="button" className="text-xs font-semibold underline text-muted" onClick={() => { setEditing(i.id); setEditQty(String(i.qty)); setReason(""); }}>
                            {t("common.edit")}
                          </button>
                          <button type="button" data-cancel-item={i.id} className="text-xs font-semibold underline text-busy" onClick={() => { setReason(""); setVoiding(i.id); }}>
                            {t("bl.cancelItem")}
                          </button>
                        </>
                      ) : null}
                    </span>
                  </div>
                ))}
                <div className="flex items-center gap-2 text-xs text-muted">
                  <span>{time(o.created_at)}</span>
                  {o.status === "accepted" ? (
                    <button type="button" className="font-semibold text-free underline" onClick={() => dispatch("serve_order", { order_id: o.id })}>{t("o.serve")}</button>
                  ) : null}
                  {(o.status === "accepted" || o.status === "served") && live.length ? (
                    <button type="button" data-cancel-order={o.id} className="font-semibold text-busy underline" onClick={() => { setReason(""); setCancelling(o.id); }}>
                      {live.length > 1 ? t("o.cancelAll", { n: live.length }) : t("o.cancel")}
                    </button>
                  ) : null}
                  {o.status === "new" ? <Pill tone="warn">{t("o.new")}</Pill> : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
      {cancelled.length ? (
        <details className="text-sm" data-cancelled-list>
          <summary className="cursor-pointer text-xs font-semibold text-muted">{t("bl.cancelled", { n: cancelled.length })}</summary>
          <ul className="grid gap-1 mt-1.5">
            {cancelled.map(({ i, reason: why, at }) => (
              <li key={i.id} className="flex justify-between gap-2 text-muted">
                <span className="min-w-0">
                  <span className="line-through"><span className="num">{i.qty}×</span> {lang === "ar" ? i.name_ar : i.name_en}</span>
                  <span> · {why || "—"} · <span className="num">{time(at)}</span></span>
                </span>
                <span className="num line-through shrink-0">{money(i.qty * i.unit_price)}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {bill.session_id ? (
        <div className="flex justify-between text-sm">
          <span>{room.live ? (isBooker ? `${t("ss.roomFee")} (${t("b.estimate")})` : t("c.roomOnBooker")) : t("bl.roomShare")}</span>
          <span className="num">{money(room.amount)}</span>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" variant="accent" onClick={() => setPad(true)}>{t("o.addItems")}</Button>
        <Button size="sm" onClick={() => setMoving(true)}>{t("bl.move")}</Button>
        <Button size="sm" onClick={() => printBill(snap, bill, lang, t, { preBill: true })}>{t("r.preBill")}</Button>
        <Button size="sm" variant="primary" disabled={sess?.status === "active" && isBooker} title={sess?.status === "active" && isBooker ? t("bl.roomRunning") : undefined} onClick={() => setCheckout(true)}>
          {t("bl.checkout")}
        </Button>
      </div>
      {sess?.status === "active" && !isBooker ? (
        <Button
          size="sm"
          className="justify-self-start"
          onClick={() => setCheckout(true)}
        >
          {t("bl.leavesNow")}
        </Button>
      ) : null}
      {sess?.status === "active" && isBooker ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-muted">{t("bl.roomRunning")}</p>
          {snap.bills.some((b) => b.session_id === sess.id && b.status === "open" && b.id !== bill.id) ? (
            <Button size="sm" variant="ghost" onClick={() => setHandover(true)}>{t("bl.handover")}</Button>
          ) : null}
        </div>
      ) : null}

      {pad ? <OrderPad billId={bill.id} customerId={bill.customer_id} placeId={bill.place_id} title={title} open={pad} onClose={() => setPad(false)} /> : null}
      {checkout ? <CheckoutSheet bill={bill} onClose={() => setCheckout(false)} /> : null}
      {editing ? (
        <Sheet
          open
          onClose={() => setEditing(null)}
          title={t("bl.editItem")}
          footer={
            <>
              <Button variant="danger" disabled={!reason.trim()} onClick={() => { if (!snap.order_items.find((x) => x.id === editing)?.voided_at) dispatch("edit_item", { item_id: editing, qty: 0, reason: reason.trim() }); setEditing(null); }}>
                {t("bl.removeItem")}
              </Button>
              {editingBundle ? null : <Button
                variant="primary"
                disabled={!reason.trim() || !(Number(editQty) >= 1 && Number(editQty) <= 50)}
                onClick={() => { dispatch("edit_item", { item_id: editing, qty: Number(editQty), reason: reason.trim() }); setEditing(null); }}
              >
                {t("common.save")}
              </Button>}
            </>
          }
        >
          <p className="font-semibold">{(() => { const it = snap.order_items.find((x) => x.id === editing); return it ? (lang === "ar" ? it.name_ar : it.name_en) : ""; })()}</p>
          {editingBundle ? <p className="text-sm text-muted">{t("bu.fixedQty")}</p> : (
            <Field label={t("common.qty")}>
              <Input id="edit-qty" numeric inputMode="numeric" value={editQty} onChange={(e) => setEditQty(e.target.value.replace(/\D/g, "").slice(0, 2))} />
            </Field>
          )}
          <Field label={t("d.reason")}>
            <Input id="edit-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
          </Field>
        </Sheet>
      ) : null}
      {handover && sess ? (
        <Sheet open onClose={() => setHandover(false)} title={t("bl.handover")}>
          <p className="text-sm text-muted">{t("bl.handoverHint")}</p>
          <div className="grid gap-2">
            {snap.bills.filter((b) => b.session_id === sess.id && b.status === "open" && b.id !== bill.id).map((b) => {
              const c = customerById(snap, b.customer_id);
              return (
                <Button key={b.id} onClick={() => { dispatch("transfer_booker", { session_id: sess.id, customer_id: b.customer_id }); setHandover(false); }}>
                  {c?.name || c?.phone}
                </Button>
              );
            })}
          </div>
        </Sheet>
      ) : null}
      {moving ? <MoveSheet open={moving} onClose={() => setMoving(false)} billId={bill.id} currentPlace={bill.place_id} /> : null}

      {voiding ? (
        <Sheet
          open
          onClose={() => setVoiding(null)}
          title={t("bl.cancelItemTitle")}
          footer={
            <Button
              variant="danger"
              disabled={!reason.trim()}
              onClick={() => {
                const it = snap.order_items.find((x) => x.id === voiding);
                if (it && !it.voided_at) dispatch("edit_item", { item_id: it.id, qty: 0, reason: reason.trim() });
                setVoiding(null);
              }}
            >
              {t("bl.cancelItemTitle")}
            </Button>
          }
        >
          <p className="font-semibold">{(() => { const it = snap.order_items.find((x) => x.id === voiding); return it ? `${it.qty}× ${lang === "ar" ? it.name_ar : it.name_en}` : ""; })()}</p>
          <Field label={t("o.cancelReason")}>
            <Input id="void-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
          </Field>
        </Sheet>
      ) : null}
      <Sheet
        open={!!cancelling}
        onClose={() => setCancelling(null)}
        title={t("o.cancel")}
        footer={
          <Button
            variant="danger"
            disabled={!reason.trim()}
            onClick={() => {
              const o = snap.orders.find((x) => x.id === cancelling);
              // One cancel per order: a second tap before the sheet closes sends nothing.
              if (o && (o.status === "accepted" || o.status === "served")) dispatch("cancel_order", { order_id: o.id, reason: reason.trim() });
              setCancelling(null);
            }}
          >
            {cancellingItems.length > 1 ? t("o.cancelAll", { n: cancellingItems.length }) : t("o.cancel")}
          </Button>
        }
      >
        {cancellingItems.length > 1 ? (
          <div className="grid gap-1">
            <p className="text-sm font-semibold">{t("o.cancelAllHint")}</p>
            <ul className="text-sm grid gap-0.5">
              {cancellingItems.map((i) => <li key={i.id}><span className="num">{i.qty}×</span> {lang === "ar" ? i.name_ar : i.name_en}</li>)}
            </ul>
            <p className="text-xs text-muted">{t("o.cancelOneHint")}</p>
          </div>
        ) : null}
        <Field label={t("o.cancelReason")}>
          <Input id="cancel-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
        </Field>
      </Sheet>
    </Card>
  );
}

function MoveSheet({ open, onClose, billId, currentPlace }: { open: boolean; onClose: () => void; billId: string; currentPlace: string | null }) {
  const { t, n, money } = useI18n();
  const snap = useSnap();
  const now = useNow(15000);
  const [tab, setTab] = useState<"place" | "customer">("place");
  const [to, setTo] = useState<string | null>(null);
  const places = snap.places.filter((p) => p.active && p.id !== currentPlace);
  const bill = snap.bills.find((b) => b.id === billId);
  if (!open || !bill) return null;
  const sess = bill.session_id ? snap.sessions.find((s) => s.id === bill.session_id && s.status === "active") : undefined;
  const isBooker = sess?.booker_customer_id === bill.customer_id;
  const from = customerById(snap, bill.customer_id);
  const amount = billItemsTotal(snap, bill.id) + billRoomAmount(snap, bill, now).amount;
  const label = (c?: { name: string; phone: string }) => c?.name || c?.phone || "—";

  function close() {
    setTo(null);
    setTab("place");
    onClose();
  }
  function move(placeId: string | null) {
    const target = placeId ? snap.places.find((p) => p.id === placeId) : null;
    const activeSess = target?.kind === "room" ? snap.sessions.find((s) => s.place_id === target.id && s.status === "active") : undefined;
    if (target?.kind === "room" && !activeSess && bill) {
      // Free room: this customer becomes the booker of a new session there.
      close();
      window.dispatchEvent(new CustomEvent("dot:start-session", { detail: { placeId: target.id, customerId: bill.customer_id } }));
      return;
    }
    dispatch("move_bill", { bill_id: billId, place_id: placeId });
    close();
  }

  const target = to ? customerById(snap, to) : undefined;
  const targetBill = to ? openBillOfCustomer(snap, to) : undefined;
  const targetSess = targetBill?.session_id ? snap.sessions.find((s) => s.id === targetBill.session_id && s.status === "active") : undefined;
  const blocked = isBooker && !!targetSess && targetSess.id !== sess?.id;
  const where = (b?: Bill) => (b ? n(placeById(snap, b.place_id)) || t("common.counter") : "");

  return (
    <Sheet
      open
      onClose={close}
      title={t("bl.moveTo")}
      footer={
        tab === "customer" && to ? (
          <>
            <Button onClick={() => setTo(null)}>{t("common.back")}</Button>
            <Button variant="primary" disabled={blocked} onClick={() => { dispatch("move_bill_to_customer", { bill_id: billId, customer_id: to }); close(); }}>
              {t("mv.confirm")}
            </Button>
          </>
        ) : undefined
      }
    >
      <Segmented
        value={tab}
        onChange={(v) => { setTab(v); setTo(null); }}
        options={[{ value: "place", label: t("mv.place") }, { value: "customer", label: t("mv.customer") }]}
      />
      {tab === "place" ? (
        isBooker ? (
          <p className="text-sm text-muted">{t("mv.bookerStays")}</p>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            {places.map((p) => {
              const busy = p.kind === "room" ? snap.sessions.some((s) => s.place_id === p.id && s.status === "active") : snap.bills.some((b) => b.place_id === p.id && b.status === "open");
              return (
                <Button key={p.id} variant={busy ? "outline" : "free"} onClick={() => move(p.id)} className="h-14">
                  {n(p)}
                </Button>
              );
            })}
            {currentPlace ? <Button className="h-14" onClick={() => move(null)}>{t("common.counter")}</Button> : null}
          </div>
        )
      ) : !to ? (
        <>
          <p className="text-sm text-muted">{t("mv.customerHint", { name: label(from) })}</p>
          <CustomerPicker label={t("mv.newOwner")} exclude={[bill.customer_id]} onPick={setTo} />
        </>
      ) : (
        <div className="grid gap-2">
          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-center">
            <Card className="p-2 grid">
              <span className="font-semibold truncate">{label(from)}</span>
              <span className="num text-sm text-muted">{money(amount)}</span>
            </Card>
            <span aria-hidden className="text-xl">→</span>
            <Card className="p-2 grid">
              <span className="font-semibold truncate">{label(target)}</span>
              <span className="num text-sm text-muted">{target?.phone}</span>
            </Card>
          </div>
          {blocked ? (
            <p className="text-sm text-busy font-semibold">{t("err.target_in_other_room")}</p>
          ) : (
            <ul className="grid gap-1 text-sm list-disc ps-5">
              <li>{targetBill ? t("mv.merge", { name: label(target), where: where(targetBill) }) : t("mv.handsOver", { name: label(target) })}</li>
              {isBooker ? <li>{t("mv.bookerToo", { name: label(target) })}</li> : null}
              <li className="text-muted">{t("mv.audit")}</li>
            </ul>
          )}
        </div>
      )}
    </Sheet>
  );
}
