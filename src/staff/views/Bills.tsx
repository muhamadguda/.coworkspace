"use client";

import { useEffect, useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, isNetworkError, rpc } from "@/lib/supabase";
import { Button, Card, Empty, Field, Input, SearchInput, SectionTitle, Sheet, VipCrown, useToast } from "@/components/ui";
import { SEARCH_MIN, matchesSearch } from "@/lib/search";
import type { Bill } from "@/lib/types";
import { refresh } from "../store";
import { useIsOwner, useOnline, useWho } from "../hooks";
import { customerById, openBills, placeById } from "../derive";
import { useSnap } from "../hooks";
import { BillCard } from "../components/BillCard";
import { loadBillSessions, printBill, whatsappBill, whatsappReview } from "../receipts";
import { isTakeaway, shownPhone, whoLabel } from "@/lib/takeaway";

export function BillsView() {
  const { t, n, money, time, lang } = useI18n();
  const snap = useSnap();
  const open = openBills(snap).sort((a, b) => {
    const pa = placeById(snap, a.place_id);
    const pb = placeById(snap, b.place_id);
    return (pa?.kind ?? "z").localeCompare(pb?.kind ?? "z") || (pa?.sort ?? 99) - (pb?.sort ?? 99) || a.opened_at.localeCompare(b.opened_at);
  });
  const isOwner = useIsOwner();
  const online = useOnline();
  const who = useWho();
  const toast = useToast();
  const errText = useErrorText();
  const [reopening, setReopening] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  async function reopen() {
    setBusy(true);
    try {
      await rpc("owner_reopen_bill", { p_bill: reopening, p_reason: reason.trim() });
      await refresh();
      toast(t("bl.reopened"));
      setReopening(null);
    } catch (e) {
      toast(errText(isNetworkError(e) ? "network" : errorCode(e)), "error");
    } finally {
      setBusy(false);
    }
  }
  const [q, setQ] = useState("");
  const searching = !!q.trim();
  const billHit = (b: Bill) => {
    const c = customerById(snap, b.customer_id);
    const p = placeById(snap, b.place_id);
    return matchesSearch(q, c?.name, shownPhone(c), c?.code, p?.name_ar, p?.name_en, p ? null : `${t("common.counter")} counter`, isTakeaway(c) ? `${t("bl.takeaway")} takeaway` : null);
  };
  const allClosed = snap.bills.filter((b) => b.status === "closed");
  const closed = allClosed.filter(billHit).sort((a, b) => (b.closed_at ?? "").localeCompare(a.closed_at ?? "")).slice(0, 30);
  const openShown = open.filter(billHit);
  // Reprints and WhatsApp bills show each time session's modes, so fetch the sessions the snapshot dropped.
  const closedKey = closed.map((b) => b.session_id ?? "").join(",");
  useEffect(() => {
    if (closedKey.replaceAll(",", "")) void loadBillSessions(snap, closed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [closedKey]);

  return (
    <div className="grid gap-6">
      {open.length + allClosed.length > SEARCH_MIN ? <SearchInput id="bills-search" value={q} onChange={setQ} placeholder={t("cu.search")} /> : null}
      <section className="grid gap-3">
        <SectionTitle>{t("bl.open")} <span className="num">({searching ? `${openShown.length}/${open.length}` : open.length})</span></SectionTitle>
        {openShown.length ? <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{openShown.map((b) => <BillCard key={b.id} bill={b} />)}</div> : <Empty>{searching ? t("common.noMatch", { q: q.trim() }) : t("bl.none")}</Empty>}
      </section>
      <section className="grid gap-3">
        <SectionTitle>{t("bl.recent")}</SectionTitle>
        {closed.length ? (
          <Card className="divide-y-2 divide-line">
            {closed.map((b) => {
              const c = customerById(snap, b.customer_id);
              const p = placeById(snap, b.place_id);
              return (
                <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div className="grid min-w-0">
                    <span className="font-semibold truncate">{whoLabel(c, t("bl.takeaway"))} <VipCrown c={c} /> · {p ? n(p) : t("common.counter")}</span>
                    <span className="text-xs text-muted">{b.closed_at ? time(b.closed_at) : ""}{b.pay_later > 0 ? ` · ${t("co.payLater")} ${money(b.pay_later)}` : ""}{b.discount_amount > 0 ? ` · ${b.discount_kind === "vip" ? t("vip.discount") : t("co.discount")} ${money(b.discount_amount)}` : ""}</span>
                    <span className="text-xs text-muted" data-stamps>{t("who.closed", { name: who(b.closed_by) })}{b.discount_amount > 0 ? ` · ${t("who.discount", { name: who(b.discount_by) })}` : ""}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="num font-bold">{money(b.total)}</span>
                    <Button size="sm" onClick={() => printBill(snap, b, lang, t)}>{t("bl.reprint")}</Button>
                    {!isTakeaway(c) ? <Button size="sm" onClick={() => whatsappBill(snap, b, lang, t)}>{t("wa.send")}</Button> : null}
                    {snap.settings.google_review_url && !isTakeaway(c) ? <Button size="sm" variant="ghost" onClick={() => whatsappReview(snap, b.customer_id, t)}>{t("wa.askReview")}</Button> : null}
                    {isOwner ? <Button size="sm" disabled={!online} onClick={() => { setReason(""); setReopening(b.id); }}>{t("bl.reopen")}</Button> : null}
                  </div>
                </div>
              );
            })}
          </Card>
        ) : (
          <Empty>{searching ? t("common.noMatch", { q: q.trim() }) : t("common.none")}</Empty>
        )}
      </section>
      <Sheet open={!!reopening} onClose={() => setReopening(null)} title={t("bl.reopen")} footer={<Button variant="danger" busy={busy} disabled={!reason.trim()} onClick={reopen}>{t("bl.reopen")}</Button>}>
        <p className="text-sm">{t("bl.reopenHint")}</p>
        <Field label={t("d.reason")}>
          <Input id="reopen-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
        </Field>
      </Sheet>
    </div>
  );
}
