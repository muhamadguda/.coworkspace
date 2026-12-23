"use client";

import { useEffect, useMemo, useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, rpc } from "@/lib/supabase";
import { round2 } from "@/lib/billing";
import { Card, Empty, Field, Input, Pill, SectionTitle, Segmented, Select, cx } from "@/components/ui";

type Pay = { method: "cash" | "instapay" | "vf_cash"; amount: number; kind: "bill" | "debt"; by: string | null; at: string; voided: boolean };
type Line = { name_ar: string; name_en: string; qty: number; price: number; voided: boolean; void_reason: string | null };
type DayBill = {
  id: string; status: "open" | "closed"; opened_at: string; closed_at: string | null;
  customer: string | null; phone: string | null; takeaway: boolean; place_ar: string | null; place_en: string | null; session_id: string | null;
  opened_by: string | null; closed_by: string | null;
  items_total: number; room_fee: number; discount: number; discount_reason: string | null; total: number | null; pay_later: number;
  payments: Pay[]; items: Line[];
};
type DaySession = {
  id: string; status: string; started_at: string; ended_at: string | null; place_ar: string; place_en: string; kind: string; group_size: number;
  booker: string | null; minutes: number | null; room_fee: number | null; started_by: string | null; ended_by: string | null; modes: string | null;
};
type Detail = { day: string; bills: DayBill[]; sessions: DaySession[]; staff: { user_id: string; name: string }[] };
type Channel = "all" | "cash" | "instapay" | "vf_cash" | "pay_later";

/** Owner: every bill and room session of one business day, filterable by staff and payment channel. */
export function DayBills({ initialDay }: { initialDay: string }) {
  const { t, money, time, lang } = useI18n();
  const errText = useErrorText();
  const [day, setDay] = useState(initialDay);
  const [loaded, setLoaded] = useState<{ day: string; data: Detail | null; error: string | null } | null>(null);
  const [who, setWho] = useState("");
  const [channel, setChannel] = useState<Channel>("all");
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    rpc<Detail>("owner_day_detail", { p_day: day })
      .then((d) => alive && setLoaded({ day, data: d, error: null }))
      .catch((e) => alive && setLoaded({ day, data: null, error: errText(errorCode(e)) }));
    return () => {
      alive = false;
    };
  }, [day, errText]);

  const data = loaded?.day === day ? loaded.data : null;
  const error = loaded?.day === day ? loaded.error : null;
  const name = (id: string | null) => (id ? data?.staff.find((s) => s.user_id === id)?.name ?? "—" : "—");
  const place = (b: { place_ar: string | null; place_en: string | null }) => (lang === "ar" ? b.place_ar : b.place_en) ?? "";
  const live = (b: DayBill) => b.payments.filter((p) => !p.voided);

  const bills = useMemo(() => {
    if (!data) return [];
    return data.bills.filter((b) => {
      const pays = b.payments.filter((p) => !p.voided);
      if (who && b.opened_by !== who && b.closed_by !== who && !pays.some((p) => p.by === who)) return false;
      if (channel === "pay_later") return b.pay_later > 0;
      if (channel !== "all") return pays.some((p) => p.method === channel);
      return true;
    });
  }, [data, who, channel]);
  const sessions = useMemo(() => (data?.sessions ?? []).filter((s) => !who || s.started_by === who || s.ended_by === who), [data, who]);

  const sum = round2(bills.reduce((a, b) => a + (b.total ?? 0), 0));
  const byChannel = (m: Pay["method"]) => round2(bills.reduce((a, b) => a + live(b).filter((p) => p.method === m).reduce((x, p) => x + p.amount, 0), 0));
  const later = round2(bills.reduce((a, b) => a + (b.pay_later || 0), 0));

  return (
    <Card className="p-4 grid gap-3">
      <SectionTitle>{t("db.title")}</SectionTitle>
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t("db.day")}>
          <Input id="db-day" type="date" value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
        </Field>
        <Field label={t("db.staff")}>
          <Select id="db-staff" value={who} onChange={(e) => setWho(e.target.value)}>
            <option value="">{t("db.everyone")}</option>
            {(data?.staff ?? []).map((s) => <option key={s.user_id} value={s.user_id}>{s.name}</option>)}
          </Select>
        </Field>
        <Segmented value={channel} onChange={setChannel} options={[
          { value: "all", label: t("db.all") }, { value: "cash", label: t("co.cash") }, { value: "instapay", label: t("co.instapay") },
          { value: "vf_cash", label: t("co.vf_cash") }, { value: "pay_later", label: t("d.payLater") },
        ]} />
      </div>
      {error ? <p className="text-busy font-semibold">{error}</p> : null}
      {!data && !error ? <Empty>{t("common.loading")}</Empty> : null}
      {data ? (
        <>
          <p className="text-sm num">
            {t("db.count", { n: String(bills.length) })} · {t("common.total")} {money(sum)} · {t("co.cash")} {money(byChannel("cash"))} · {t("co.instapay")} {money(byChannel("instapay"))} · {t("co.vf_cash")} {money(byChannel("vf_cash"))} · {t("d.payLater")} {money(later)}
          </p>
          {!bills.length ? <Empty>{t("db.none")}</Empty> : null}
          <div className="grid divide-y-2 divide-line">
            {bills.map((b) => (
              <div key={b.id} className="py-2 grid gap-1">
                <button type="button" className="flex flex-wrap items-center gap-2 text-start" aria-expanded={openId === b.id} onClick={() => setOpenId(openId === b.id ? null : b.id)}>
                  <span className="num text-sm text-muted">{time(b.closed_at ?? b.opened_at)}</span>
                  <span className="font-semibold">{b.takeaway ? t("db.takeaway") : (b.customer ?? b.phone ?? "—")}</span>
                  {place(b) ? <span className="text-sm text-muted">{place(b)}</span> : null}
                  {b.status === "open" ? <Pill tone="accent">{t("db.open")}</Pill> : null}
                  {b.pay_later > 0 ? <Pill tone="warn">{t("d.payLater")} {money(b.pay_later)}</Pill> : null}
                  {b.discount > 0 ? <Pill>{t("co.discount")} {money(b.discount)}</Pill> : null}
                  <span className="ms-auto num font-bold">{b.total != null ? money(b.total) : money(b.items_total + b.room_fee)}</span>
                </button>
                <span className="text-xs text-muted">
                  {t("db.closedBy", { name: name(b.closed_by ?? b.opened_by) })}
                  {live(b).length ? ` · ${live(b).map((p) => `${t(`co.${p.method}`)} ${money(p.amount)}`).join(" + ")}` : ""}
                </span>
                {openId === b.id ? (
                  <div className="grid gap-1 text-sm ps-3 border-s-4 border-line">
                    {b.items.map((l, i) => (
                      <span key={i} className={cx("flex justify-between gap-2", l.voided && "line-through text-muted")}>
                        <span>{l.qty} × {lang === "ar" ? l.name_ar : l.name_en}{l.voided && l.void_reason ? ` (${l.void_reason})` : ""}</span>
                        <span className="num">{money(l.qty * l.price)}</span>
                      </span>
                    ))}
                    {b.room_fee > 0 ? <span className="flex justify-between gap-2"><span>{t("db.roomFee")}</span><span className="num">{money(b.room_fee)}</span></span> : null}
                    {b.discount > 0 ? <span className="flex justify-between gap-2"><span>{t("co.discount")}{b.discount_reason ? ` · ${b.discount_reason}` : ""}</span><span className="num">− {money(b.discount)}</span></span> : null}
                    {b.payments.map((p, i) => (
                      <span key={i} className={cx("flex justify-between gap-2 text-muted", p.voided && "line-through")}>
                        <span>{time(p.at)} · {t(`co.${p.method}`)}{p.kind === "debt" ? ` · ${t("db.debt")}` : ""} · {name(p.by)}</span>
                        <span className="num">{money(p.amount)}</span>
                      </span>
                    ))}
                    <span className="text-xs text-muted">{t("db.openedBy", { name: name(b.opened_by), time: time(b.opened_at) })}</span>
                  </div>
                ) : null}
              </div>
            ))}
          </div>

          <SectionTitle>{t("db.sessions")}</SectionTitle>
          {!sessions.length ? <Empty>{t("db.noSessions")}</Empty> : null}
          <div className="grid divide-y-2 divide-line">
            {sessions.map((s) => (
              <div key={s.id} className="py-2 flex flex-wrap items-center gap-2 text-sm">
                <span className="num text-muted">{time(s.started_at)}{s.ended_at ? ` – ${time(s.ended_at)}` : ""}</span>
                <span className="font-semibold">{lang === "ar" ? s.place_ar : s.place_en}</span>
                <span>{s.booker ?? "—"}</span>
                {s.modes ? <span className="text-muted">{s.modes.split(", ").map((m) => m.split("|")[lang === "ar" ? 1 : 0]).join(", ")}</span> : null}
                {s.status === "active" ? <Pill tone="accent">{t("db.open")}</Pill> : null}
                <span className="text-muted">{t("db.by", { a: name(s.started_by), b: s.ended_by ? name(s.ended_by) : "—" })}</span>
                <span className="ms-auto num font-bold">{s.room_fee != null ? money(s.room_fee) : ""}</span>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </Card>
  );
}
