"use client";

import { useMemo, useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { billTotals, discountWithinCap, round2 } from "@/lib/billing";
import { errorCode, isNetworkError, rpc } from "@/lib/supabase";
import { normalizePhone } from "@/lib/phone";
import type { Bill, PayMethod } from "@/lib/types";
import { Button, Field, Input, Segmented, Sheet, Toggle, VipCrown, cx, useToast } from "@/components/ui";
import { billItemsTotal, customerById, itemsOf, ordersOfBill, paidOnBill } from "../derive";
import { billVipOff } from "../reducer";
import { pct, vipWins } from "@/lib/vip";
import { dispatch, dispatchOnline, getState, uuid } from "../store";
import { useIsOwner, useOnline, useSnap } from "../hooks";
import { printBill, whatsappBill } from "../receipts";
import { isTakeaway, whoLabel } from "@/lib/takeaway";

const METHODS: PayMethod[] = ["cash", "instapay", "vf_cash"];

export function CheckoutSheet({ bill, onClose }: { bill: Bill; onClose: () => void }) {
  const { t, money, lang } = useI18n();
  const errText = useErrorText();
  const toast = useToast();
  const snap = useSnap();
  const isOwner = useIsOwner();
  const online = useOnline();
  const cust = customerById(snap, bill.customer_id);
  const items = billItemsTotal(snap, bill.id);
  const pendingNew = ordersOfBill(snap, bill.id).some((o) => o.status === "new");

  const [discKind, setDiscKind] = useState<"none" | "amount" | "percent">("none");
  const [discValue, setDiscValue] = useState("");
  const [discReason, setDiscReason] = useState("");
  const [vCode, setVCode] = useState("");
  const [voucher, setVoucher] = useState<{ code: string; kind: "amount" | "percent"; value: number; min_bill: number } | null>(null);
  const [vBusy, setVBusy] = useState(false);
  const [vError, setVError] = useState<string | null>(null);
  const [amounts, setAmounts] = useState<Record<PayMethod, string>>({ cash: "", instapay: "", vf_cash: "" });
  const [payLaterOn, setPayLater] = useState(false);
  // No phone, no debt: a takeaway bill is paid in full (the server refuses pay later too).
  const noPhone = isTakeaway(cust);
  const payLater = payLaterOn && !noPhone;
  const [cashGiven, setCashGiven] = useState("");
  const [ownerPhone, setOwnerPhone] = useState("");
  const [ownerPw, setOwnerPw] = useState("");
  const [print, setPrint] = useState(true);
  const [wa, setWa] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const typed = voucher
    ? billTotals(items, bill.room_fee_share, { kind: voucher.kind, value: voucher.value })
    : billTotals(items, bill.room_fee_share, { kind: discKind === "none" ? null : discKind, value: Number(discValue) || 0 });
  // VIP: automatic. The bigger discount wins; VIP and a typed discount or voucher never add up (the server does the same).
  const vip = billVipOff(snap, bill);
  const vipOn = vipWins(vip, typed.discountAmount);
  const tot = vipOn ? billTotals(items, bill.room_fee_share, { kind: "amount", value: vip!.total }) : typed;
  const vShort = !!voucher && !vipOn && tot.subtotal < voucher.min_bill;
  // A reopened bill keeps what was paid: only the difference is due, and any excess goes back.
  const paidBefore = paidOnBill(snap, bill.id);
  const refund = paidBefore > tot.total + 0.009 ? round2(paidBefore - tot.total) : 0;
  const due = refund > 0 ? 0 : round2(tot.total - paidBefore);
  const paid = round2(METHODS.reduce((a, m) => a + (Number(amounts[m]) || 0), 0));
  const remaining = round2(due - paid);
  const laterAmount = payLater && remaining > 0 ? remaining : 0;
  const overpaid = remaining < -0.001;
  const outstanding = cust?.outstanding ?? 0;
  const limit = cust?.debt_limit ?? 0;
  const overLimit = laterAmount > 0 && outstanding + laterAmount > limit + 0.009;
  const overCap = !voucher && !vipOn && tot.discountAmount > 0 && !discountWithinCap(tot, snap.settings);
  const needsOwner = !isOwner && (overLimit || overCap);
  const cashChange = cashGiven ? round2((Number(cashGiven) || 0) - (Number(amounts.cash) || 0)) : 0;
  const balanced = refund > 0 ? paid === 0 && laterAmount === 0 : Math.abs(paid + laterAmount - due) < 0.005;
  const canSubmit = balanced && !overpaid && !pendingNew && !vShort && (!voucher || online) && (voucher || vipOn || tot.discountAmount === 0 || discReason.trim()) && (!needsOwner || (ownerPhone && ownerPw && online));

  async function applyVoucher() {
    setVBusy(true);
    setVError(null);
    try {
      const v = await rpc<{ code: string; kind: "amount" | "percent"; value: number; min_bill: number }>("staff_check_voucher", { p_code: vCode });
      setVoucher({ ...v, value: Number(v.value), min_bill: Number(v.min_bill) });
      setDiscKind("none");
    } catch (e) {
      setVError(errText(isNetworkError(e) ? "network" : errorCode(e)));
    } finally {
      setVBusy(false);
    }
  }

  const lines = useMemo(
    () => ordersOfBill(snap, bill.id).filter((o) => o.status === "accepted" || o.status === "served").flatMap((o) => itemsOf(snap, o.id).filter((i) => !i.voided_at)),
    [snap, bill.id],
  );

  function fillRest(m: PayMethod) {
    const others = round2(METHODS.filter((x) => x !== m).reduce((a, x) => a + (Number(amounts[x]) || 0), 0));
    setAmounts((a) => ({ ...a, [m]: String(Math.max(0, round2(due - others))) }));
  }

  async function submit() {
    setBusy(true);
    setError(null);
    const payload = {
      bill_id: bill.id,
      // The typed discount or voucher goes as typed; the server lets VIP win when it is bigger.
      discount_kind: typed.discountAmount > 0 ? (voucher ? voucher.kind : discKind) : null,
      discount_value: typed.discountAmount > 0 ? (voucher ? voucher.value : Number(discValue)) : null,
      discount_reason: typed.discountAmount > 0 ? (voucher ? `Voucher ${voucher.code}` : discReason.trim() || (vipOn ? "VIP" : "")) : null,
      ...(voucher && !vipOn ? { voucher_code: voucher.code } : {}),
      payments: METHODS.filter((m) => (Number(amounts[m]) || 0) > 0).map((m) => ({ id: uuid(), method: m, amount: round2(Number(amounts[m])) })),
      pay_later: laterAmount,
    };
    try {
      // A voucher is checked and counted on the server, so it needs internet.
      if (needsOwner) await dispatchOnline("checkout", payload, { phone: normalizePhone(ownerPhone), password: ownerPw });
      else if (voucher && !vipOn) await dispatchOnline("checkout", payload);
      else dispatch("checkout", payload);
      toast(t("co.done"));
      const closed = getState().view?.bills.find((b) => b.id === bill.id);
      if (closed && getState().view) {
        if (wa) whatsappBill(getState().view!, closed, lang, t);
        if (print) printBill(getState().view!, closed, lang, t);
      }
      onClose();
    } catch (e) {
      setError(errText(isNetworkError(e) ? "offline_owner" : errorCode(e)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      open
      onClose={onClose}
      wide
      title={<>{t("co.title", { name: whoLabel(cust, t("bl.takeaway"), "") })} <VipCrown c={cust} /></>}
      footer={
        <>
          <Toggle checked={print} onChange={setPrint} label={t("co.autoPrint")} />
          {!isTakeaway(cust) ? <Toggle checked={wa} onChange={setWa} label={t("wa.receipt")} /> : null}
          <Button variant="accent" size="lg" busy={busy} disabled={!canSubmit} onClick={submit}>
            {t("co.confirm")} · <span className="num">{money(due)}</span>
          </Button>
        </>
      }
    >
      {pendingNew ? <p className="text-busy font-semibold">{t("err.pending_orders")}</p> : null}
      <div className="grid gap-1 text-sm">
        {lines.map((i) => (
          <div key={i.id} className="flex justify-between gap-2">
            <span><span className="num">{i.qty}×</span> {lang === "ar" ? i.name_ar : i.name_en}</span>
            <span className="num">{money(i.qty * i.unit_price)}</span>
          </div>
        ))}
        {bill.room_fee_share > 0 ? (
          <div className="flex justify-between gap-2">
            <span>{t("ss.roomFee")}</span>
            <span className="num">{money(bill.room_fee_share)}</span>
          </div>
        ) : null}
        <div className="flex justify-between gap-2 font-semibold border-t-2 border-line pt-1 mt-1">
          <span>{t("common.subtotal")}</span>
          <span className="num">{money(tot.subtotal)}</span>
        </div>
        {vipOn && vip!.time > 0 ? (
          <div className="flex justify-between gap-2 text-warn font-semibold" data-vip-time>
            <span>{t("vip.time", { p: pct(vip!.time_pct) })}</span>
            <span className="num">− {money(vip!.time)}</span>
          </div>
        ) : null}
        {vipOn && vip!.fnb > 0 ? (
          <div className="flex justify-between gap-2 text-warn font-semibold" data-vip-fnb>
            <span>{t("vip.fnb", { p: pct(vip!.fnb_pct) })}</span>
            <span className="num">− {money(vip!.fnb)}</span>
          </div>
        ) : null}
      </div>
      {vip && vip.total > 0 ? (
        <p className="text-sm text-muted" data-vip-rule>
          {vipOn ? (voucher ? t("vip.voucherUnused") : t("vip.wins", { amount: money(vip.total) })) : t("vip.beaten", { amount: money(vip.total) })}
        </p>
      ) : null}

      <fieldset className="grid gap-2">
        <legend className="font-semibold mb-1">{t("vc.title")}</legend>
        {voucher ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-bold num" dir="ltr">{voucher.code}</span>
            <span className="text-sm">{voucher.kind === "percent" ? `${voucher.value}%` : money(voucher.value)}</span>
            {typed.discountAmount > 0 ? <span className={cx("text-sm text-muted num", vipOn && "line-through")}>− {money(typed.discountAmount)}</span> : null}
            <Button size="sm" variant="outline" onClick={() => setVoucher(null)}>{t("vc.remove")}</Button>
            {vShort ? <p className="text-busy text-sm font-semibold w-full">{t("err.voucher_min_bill")} ({money(voucher.min_bill)})</p> : null}
            {!online ? <p className="text-busy text-sm font-semibold w-full">{t("vc.online")}</p> : null}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Input id="voucher-code" className="w-44 uppercase" dir="ltr" value={vCode} maxLength={24} onChange={(e) => setVCode(e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ""))} onKeyDown={(e) => e.key === "Enter" && vCode.length >= 3 && applyVoucher()} placeholder={t("vc.code")} />
            <Button size="sm" busy={vBusy} disabled={vCode.length < 3 || !online} onClick={applyVoucher}>{t("vc.apply")}</Button>
            {vError ? <span className="text-busy text-sm font-semibold">{vError}</span> : null}
          </div>
        )}
      </fieldset>

      {!voucher ? <fieldset className="grid gap-2">
        <legend className="font-semibold mb-1">{t("co.discount")}</legend>
        <Segmented value={discKind} onChange={setDiscKind} options={[{ value: "none", label: t("common.none") }, { value: "amount", label: t("co.discountAmount") }, { value: "percent", label: t("co.discountPercent") }]} />
        {discKind !== "none" ? (
          <div className="grid gap-2 sm:grid-cols-2">
            <Input id="disc-value" numeric value={discValue} onChange={(e) => setDiscValue(e.target.value)} placeholder="0" />
            <Input id="disc-reason" value={discReason} onChange={(e) => setDiscReason(e.target.value)} placeholder={t("co.discountReason")} maxLength={200} />
            {typed.discountAmount > 0 ? <span className={cx("text-sm text-muted num", vipOn && "line-through")}>− {money(typed.discountAmount)}</span> : null}
          </div>
        ) : null}
      </fieldset> : null}

      <div className="flex justify-between items-baseline gap-2 border-y-2 border-strong py-2">
        <span className="font-display text-xl font-bold">{t("common.total")}</span>
        <span className="num text-2xl font-bold">{money(tot.total)}</span>
      </div>

      {paidBefore > 0 ? (
        <div className="grid gap-1 text-sm">
          <div className="flex justify-between gap-2"><span>{t("co.paidBefore")}</span><span className="num">− {money(paidBefore)}</span></div>
          {refund > 0 ? (
            <p className="font-semibold text-warn">{t("co.refund", { amount: money(refund) })}</p>
          ) : (
            <div className="flex justify-between gap-2 font-semibold"><span>{t("co.dueNow")}</span><span className="num">{money(due)}</span></div>
          )}
        </div>
      ) : null}

      <fieldset className="grid gap-2">
        <legend className="font-semibold mb-1">{t("co.payments")}</legend>
        {METHODS.map((m) => (
          <div key={m} className="grid grid-cols-[7.5rem_1fr_auto] gap-2 items-center">
            <label htmlFor={`pay-${m}`} className="font-semibold">{t(`co.${m}` as const)}</label>
            <Input id={`pay-${m}`} numeric value={amounts[m]} onChange={(e) => setAmounts((a) => ({ ...a, [m]: e.target.value }))} placeholder="0" />
            <Button size="sm" onClick={() => fillRest(m)}>{t("co.fillRest")}</Button>
          </div>
        ))}
        {Number(amounts.cash) > 0 ? (
          <div className="grid grid-cols-[7.5rem_1fr_auto] gap-2 items-center">
            <label htmlFor="cash-given" className="text-sm text-muted">{t("co.cashGiven")}</label>
            <Input id="cash-given" numeric value={cashGiven} onChange={(e) => setCashGiven(e.target.value)} placeholder="0" />
            <span className={cx("num text-sm font-semibold", cashChange < 0 ? "text-busy" : "")}>{cashGiven ? `${t("co.change")}: ${money(cashChange)}` : ""}</span>
          </div>
        ) : null}
        <div className={cx("flex justify-between gap-2 font-semibold", overpaid ? "text-busy" : remaining > 0 ? "text-warn" : "text-free")}>
          <span>{t("co.remaining")}</span>
          <span className="num">{money(remaining)}</span>
        </div>
        {remaining > 0 && noPhone ? <p className="text-sm text-warn font-semibold" data-no-phone-later>{t("co.noPhoneLater")}</p> : null}
        {remaining > 0 && !noPhone ? (
          <div className="grid gap-1">
            <Toggle checked={payLater} onChange={setPayLater} label={`${t("co.payLater")} · ${money(remaining)}`} />
            <span className="text-xs text-muted">{t("co.limitInfo", { owed: money(outstanding), limit: money(limit) })}</span>
          </div>
        ) : null}
      </fieldset>

      {needsOwner ? (
        <fieldset className="grid gap-2 border-2 border-warn rounded-[2px] p-3">
          <legend className="font-semibold px-1">{t("co.ownerApproval")}</legend>
          <p className="text-sm">{overCap ? t("err.discount_over_cap") : t("err.debt_limit")}</p>
          {!online ? <p className="text-sm text-busy font-semibold">{t("err.offline_owner")}</p> : null}
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label={t("co.ownerPhone")}>
              <Input id="owner-phone" type="tel" value={ownerPhone} onChange={(e) => setOwnerPhone(e.target.value)} autoComplete="off" />
            </Field>
            <Field label={t("co.ownerPassword")}>
              <Input id="owner-pw" type="password" value={ownerPw} onChange={(e) => setOwnerPw(e.target.value)} autoComplete="off" />
            </Field>
          </div>
        </fieldset>
      ) : null}
      {error ? <p className="text-busy font-semibold">{error}</p> : null}
    </Sheet>
  );
}
