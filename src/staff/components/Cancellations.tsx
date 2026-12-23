"use client";

import { useCallback, useEffect, useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, isNetworkError, rpc } from "@/lib/supabase";
import { round2 } from "@/lib/billing";
import { Button, Card, Pill, Spinner } from "@/components/ui";
import { placeById } from "../derive";
import { useSnap } from "../hooks";
import { whoLabel } from "@/lib/takeaway";

export type CancelRow = {
  kind: "order" | "item";
  item_id: string; order_id: string; bill_id: string | null; place_id: string | null;
  customer: string | null; phone: string | null;
  name_ar: string; name_en: string; qty: number; amount: number;
  reason: string | null; by: string | null; at: string;
  order_items: number;
};

/**
 * Every cancelled item, newest first: what, how many, how much, why, who and when, on whose bill.
 * Owners pass a date range; other staff always get the current business day (the server enforces it).
 */
export function Cancellations({ from, to, title }: { from?: string; to?: string; title: string }) {
  const { t, money, time, date, lang } = useI18n();
  const errText = useErrorText();
  const snap = useSnap();
  const [rows, setRows] = useState<CancelRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const fetchRows = useCallback(() => rpc<{ rows: CancelRow[] }>("staff_cancellations", { p_from: from ?? null, p_to: to ?? null }).then((r) => r.rows ?? []), [from, to]);
  const fail = useCallback((e: unknown) => setError(isNetworkError(e) ? t("cx.offline") : errText(errorCode(e))), [t, errText]);

  useEffect(() => {
    let alive = true;
    fetchRows().then((r) => alive && setRows(r)).catch((e) => alive && fail(e));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchRows]);

  function load() {
    setBusy(true);
    setError(null);
    fetchRows().then(setRows).catch(fail).finally(() => setBusy(false));
  }

  const multiDay = !!from && !!to && from !== to;
  const total = round2((rows ?? []).reduce((a, r) => a + Number(r.amount), 0));

  return (
    <Card className="p-4 grid gap-2 min-w-0" data-cancellations>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">{title} {rows ? <span className="num">({rows.length})</span> : null}</h3>
        <Button size="sm" variant="ghost" disabled={busy} onClick={load}>{t("common.retry")}</Button>
      </div>
      {error ? <p className="text-sm text-busy">{error}</p> : rows === null ? <Spinner /> : !rows.length ? (
        <p className="text-sm text-muted">{t("cx.none")}</p>
      ) : (
        <>
          <ul className="grid divide-y-2 divide-line text-sm">
            {rows.map((r) => {
              const place = placeById(snap, r.place_id);
              return (
                <li key={`${r.kind}:${r.item_id}`} className="py-2 grid gap-0.5">
                  <div className="flex justify-between gap-2">
                    <span className="font-semibold min-w-0"><span className="num">{r.qty}×</span> {lang === "ar" ? r.name_ar : r.name_en}</span>
                    <span className="num shrink-0">{money(Number(r.amount))}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                    <span className="num">{multiDay ? `${date(r.at)} ` : ""}{time(r.at)}</span>
                    <span>· {r.reason || "—"}</span>
                    {r.by ? <span>· {r.by}</span> : null}
                    <span>· {whoLabel({ name: r.customer, phone: r.phone }, t("bl.takeaway"))}{place ? ` (${lang === "ar" ? place.name_ar : place.name_en})` : ""}</span>
                    {r.kind === "order" && r.order_items > 1 ? <Pill tone="warn">{t("cx.wholeOrder")}</Pill> : r.kind === "item" ? <Pill>{t("cx.oneItem")}</Pill> : null}
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="flex justify-between text-sm font-semibold border-t-2 border-line pt-2">
            <span>{t("cx.total")}</span>
            <span className="num">{money(total)}</span>
          </div>
        </>
      )}
    </Card>
  );
}
