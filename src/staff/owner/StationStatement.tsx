"use client";

import { useState } from "react";
import { formatMoney, useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, rpc } from "@/lib/supabase";
import { round2 } from "@/lib/billing";
import { downloadCsv } from "@/lib/csv";
import { printHtml } from "@/lib/print";
import { Button, Empty, Field, Input, Sheet, Spinner } from "@/components/ui";
import { useSnap } from "../hooks";

type Statement = {
  station: string; phone: string; code: string; from: string; to: string; outstanding: number;
  lines: { at: string; day: string; who: string; name_ar: string; name_en: string; qty: number; unit_price: number; amount: number }[];
  discounts: { day: string; reason: string; amount: number }[];
  payments: { day: string; method: string; kind: string; amount: number }[];
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const sum = (xs: { amount: number }[]) => round2(xs.reduce((a, x) => a + Number(x.amount), 0));
const thisMonth = () => new Date().toISOString().slice(0, 7);

/** Owner: one station's month. Everything ordered on its account, payments, and what it owes now. Print or CSV. */
export function StationStatement({ stationId }: { stationId: string }) {
  const { t, lang } = useI18n();
  const errText = useErrorText();
  const snap = useSnap();
  const [month, setMonth] = useState(thisMonth);
  const [data, setData] = useState<Statement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function open() {
    setBusy(true);
    setError(null);
    try {
      setData(await rpc<Statement>("owner_station_statement", { p_station: stationId, p_month: `${month}-01` }));
    } catch (e) {
      setError(errText(errorCode(e)));
    } finally {
      setBusy(false);
    }
  }

  const nm = (l: { name_ar: string; name_en: string }) => (lang === "ar" ? l.name_ar || l.name_en : l.name_en || l.name_ar);
  const method = (m: string) => (m === "cash" ? t("co.cash") : m === "instapay" ? t("co.instapay") : m === "vf_cash" ? t("co.vf_cash") : m);

  function print() {
    if (!data) return;
    const dir = lang === "ar" ? "rtl" : "ltr";
    const charges = sum(data.lines), paid = sum(data.payments);
    const html = `<!doctype html><html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"><title>${esc(data.station)} ${data.from.slice(0, 7)}</title>
<style>@page{size:A4;margin:14mm}body{font-family:"IBM Plex Sans Arabic","Segoe UI",Tahoma,Arial,sans-serif;font-size:12px;color:#000}
h1{font-size:20px;margin:0}h2{font-size:14px;margin:18px 0 6px}table{width:100%;border-collapse:collapse}td,th{padding:4px 6px;border-bottom:1px solid #ccc;text-align:start}
.n{font-family:"IBM Plex Mono",Consolas,monospace;direction:ltr;unicode-bidi:isolate;white-space:nowrap;text-align:end}.tot td{font-weight:700;border-top:2px solid #000}.muted{color:#555}</style></head><body>
<h1>${esc(snap.settings.venue_name)} · ${esc(t("stm.title"))}</h1>
<p class="muted">${esc(data.station)} · <span class="n">${data.from} → ${data.to}</span></p>
<h2>${esc(t("stm.charges"))}</h2><table><tr><th>${esc(t("stm.day"))}</th><th>${esc(t("stm.who"))}</th><th>${esc(t("stm.item"))}</th><th class="n">${esc(t("common.qty"))}</th><th class="n">${esc(t("ex.amount"))}</th></tr>
${data.lines.map((l) => `<tr><td class="n">${l.day.slice(5)}</td><td>${esc(l.who)}</td><td>${esc(nm(l))}</td><td class="n">${l.qty}</td><td class="n">${formatMoney(l.amount)}</td></tr>`).join("")}
<tr class="tot"><td colspan="4">${esc(t("stm.charges"))}</td><td class="n">${formatMoney(charges)}</td></tr></table>
${data.discounts.length ? `<h2>${esc(t("co.discount"))}</h2><table>${data.discounts.map((d) => `<tr><td class="n">${d.day.slice(5)}</td><td>${esc(d.reason ?? "")}</td><td class="n">−${formatMoney(d.amount)}</td></tr>`).join("")}</table>` : ""}
<h2>${esc(t("stm.payments"))}</h2><table>${data.payments.map((p) => `<tr><td class="n">${p.day.slice(5)}</td><td>${esc(method(p.method))}</td><td class="n">${formatMoney(p.amount)}</td></tr>`).join("") || `<tr><td>—</td></tr>`}
<tr class="tot"><td colspan="2">${esc(t("stm.payments"))}</td><td class="n">${formatMoney(paid)}</td></tr></table>
<h2>${esc(t("stm.owesNow"))}: <span class="n">${formatMoney(data.outstanding)}</span></h2>
</body></html>`;
    printHtml(html);
  }

  function csv() {
    if (!data) return;
    downloadCsv(`dots-${data.station.replace(/\W+/g, "-")}-${data.from.slice(0, 7)}.csv`, ["day", "who", "item", "qty", "unit", "amount"], [
      ...data.lines.map((l) => [l.day, l.who, nm(l), l.qty, l.unit_price, l.amount]),
      ...data.discounts.map((d) => [d.day, "", `${t("co.discount")}: ${d.reason ?? ""}`, "", "", -d.amount]),
      ...data.payments.map((p) => [p.day, "", `${t("stm.payment")}: ${method(p.method)}`, "", "", -p.amount]),
      ["", "", t("stm.owesNow"), "", "", data.outstanding],
    ]);
  }

  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t("stm.month")}>
          <Input id={`ss-month-${stationId}`} type="month" dir="ltr" className="num w-40" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        </Field>
        <Button size="sm" busy={busy} onClick={open}>{t("stm.open")}</Button>
        {error ? <span className="text-busy text-sm font-semibold">{error}</span> : null}
      </div>
      <Sheet
        open={!!data}
        onClose={() => setData(null)}
        wide
        title={data ? `${data.station} · ${data.from.slice(0, 7)}` : ""}
        footer={
          <>
            <Button variant="outline" onClick={csv}>CSV</Button>
            <Button variant="primary" onClick={print}>{t("common.print")}</Button>
          </>
        }
      >
        {!data ? <Spinner /> : (
          <div className="grid gap-4 text-sm">
            <div className="grid grid-cols-3 gap-2">
              <Box label={t("stm.charges")} value={sum(data.lines) - sum(data.discounts)} />
              <Box label={t("stm.payments")} value={sum(data.payments)} />
              <Box label={t("stm.owesNow")} value={data.outstanding} strong />
            </div>
            {!data.lines.length ? <Empty>{t("stm.empty")}</Empty> : (
              <table className="w-full"><tbody className="divide-y-2 divide-line">
                {data.lines.map((l, i) => (
                  <tr key={i}>
                    <td className="py-1 pe-2 num whitespace-nowrap">{l.day.slice(5)}</td>
                    <td className="py-1 pe-2 text-muted">{l.who}</td>
                    <td className="py-1 pe-2"><span className="num">{l.qty}×</span> {nm(l)}</td>
                    <td className="py-1 num text-end whitespace-nowrap">{formatMoney(l.amount)}</td>
                  </tr>
                ))}
              </tbody></table>
            )}
          </div>
        )}
      </Sheet>
    </>
  );
}

function Box({ label, value, strong }: { label: string; value: number; strong?: boolean }) {
  return (
    <div className="border-2 border-line rounded-[2px] p-2 grid">
      <span className="text-xs text-muted">{label}</span>
      <span className={strong ? "num font-bold text-lg" : "num font-semibold"}>{formatMoney(round2(value))}</span>
    </div>
  );
}
