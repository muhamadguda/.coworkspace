"use client";

import { useEffect, useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, supabase } from "@/lib/supabase";
import { round2 } from "@/lib/billing";
import { westernDigits } from "@/lib/phone";
import { Button, Card, Empty, Field, Input, Pill, SearchInput, SectionTitle, Segmented, Spinner, Toggle, useToast } from "@/components/ui";
import { SEARCH_MIN, matchesSearch } from "@/lib/search";
import { useOnline } from "../hooks";

type Voucher = { id: string; code: string; kind: "amount" | "percent"; value: number; min_bill: number; max_uses: number | null; uses: number; expires_on: string | null; active: boolean; note: string };

const randomCode = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b % 32]).join("");

/** Owner: voucher codes. Staff type one at checkout and it becomes the bill's discount. */
const LIMIT = 200;

export function VouchersAdmin() {
  const { t, money } = useI18n();
  const errText = useErrorText();
  const toast = useToast();
  const online = useOnline();
  const [rows, setRows] = useState<Voucher[] | null>(null);
  const [tick, setTick] = useState(0);
  const [code, setCode] = useState(randomCode);
  const [kind, setKind] = useState<Voucher["kind"]>("percent");
  const [value, setValue] = useState("");
  const [minBill, setMinBill] = useState("");
  const [maxUses, setMaxUses] = useState("1");
  const [expires, setExpires] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Voucher[] | null>(null);

  useEffect(() => {
    let off = false;
    supabase().from("vouchers").select("*").order("created_at", { ascending: false }).limit(LIMIT)
      .then(({ data, error }) => {
        if (off) return;
        if (error) toast(errText(errorCode(error)), "error");
        setRows(((data as Voucher[]) ?? []).map((r) => ({ ...r, value: Number(r.value), min_bill: Number(r.min_bill) })));
      });
    return () => { off = true; };
  }, [tick, errText, toast]);

  // Only the newest LIMIT vouchers are loaded; past that, search asks the server.
  const full = (rows?.length ?? 0) >= LIMIT;
  const term = westernDigits(q).replace(/[^\p{L}\p{N} _-]/gu, "").trim();
  useEffect(() => {
    if (!full || !term) return;
    let off = false;
    const id = setTimeout(() => {
      supabase().from("vouchers").select("*").or(`code.ilike.%${term}%,note.ilike.%${term}%`).order("created_at", { ascending: false }).limit(LIMIT)
        .then(({ data, error }) => {
          if (off || error) return;
          setFound(((data as Voucher[]) ?? []).map((r) => ({ ...r, value: Number(r.value), min_bill: Number(r.min_bill) })));
        });
    }, 300);
    return () => { off = true; clearTimeout(id); };
  }, [full, term, tick]);
  const base = full && term && found ? found : rows ?? [];
  const shown = base.filter((v) => matchesSearch(q, v.code, v.note));

  async function run(q: PromiseLike<{ error: unknown }>) {
    setBusy(true);
    const { error } = await q;
    setBusy(false);
    if (error) {
      toast(errText((error as { code?: string }).code === "23505" ? "voucher_taken" : errorCode(error)), "error");
      return false;
    }
    setTick((x) => x + 1);
    return true;
  }

  async function add() {
    const ok = await run(supabase().from("vouchers").insert({
      code, kind, value: round2(Number(value)), min_bill: round2(Number(minBill) || 0),
      max_uses: Number(maxUses) > 0 ? Math.floor(Number(maxUses)) : null, expires_on: expires || null, note: note.trim().slice(0, 200),
    }));
    if (ok) {
      toast(t("common.saved"));
      setCode(randomCode());
      setValue("");
      setNote("");
    }
  }

  const valid = /^[A-Z0-9-]{3,24}$/.test(code) && Number(value) > 0 && (kind === "amount" || Number(value) <= 100);

  return (
    <div className="grid gap-5">
      {!online ? <p className="text-busy font-semibold">{t("m.onlineOnly")}</p> : null}
      <Card className="p-4 grid gap-3">
        <SectionTitle>{t("vc.new")}</SectionTitle>
        <p className="text-sm text-muted">{t("vc.hint")}</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 items-end">
          <Field label={t("vc.code")}>
            <div className="flex gap-2">
              <Input id="vc-code" dir="ltr" className="uppercase" value={code} maxLength={24} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ""))} />
              <Button size="sm" variant="outline" onClick={() => setCode(randomCode())} aria-label={t("vc.random")}>↻</Button>
            </div>
          </Field>
          <Field label={t("vc.kind")}>
            <Segmented value={kind} onChange={setKind} options={[{ value: "percent", label: "%" }, { value: "amount", label: t("co.discountAmount") }]} />
          </Field>
          <Field label={kind === "percent" ? t("vc.percent") : t("vc.amount")}>
            <Input id="vc-value" numeric value={value} onChange={(e) => setValue(e.target.value)} placeholder="0" />
          </Field>
          <Field label={t("vc.minBill")}>
            <Input id="vc-min" numeric value={minBill} onChange={(e) => setMinBill(e.target.value)} placeholder="0" />
          </Field>
          <Field label={t("vc.maxUses")} hint={t("vc.maxUsesHint")}>
            <Input id="vc-max" numeric value={maxUses} onChange={(e) => setMaxUses(e.target.value)} placeholder="∞" />
          </Field>
          <Field label={t("vc.expires")}>
            <Input id="vc-exp" type="date" dir="ltr" className="num" value={expires} onChange={(e) => setExpires(e.target.value)} />
          </Field>
          <Field label={t("common.noteOptional")} className="lg:col-span-2">
            <Input id="vc-note" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </div>
        <Button variant="primary" className="justify-self-start" busy={busy} disabled={!online || !valid} onClick={add}>{t("vc.create")}</Button>
      </Card>

      <Card className="p-4 grid gap-3">
        <SectionTitle>{t("vc.list")}</SectionTitle>
        {(rows?.length ?? 0) > SEARCH_MIN ? <SearchInput id="vc-search" value={q} onChange={setQ} /> : null}
        {rows === null ? <Spinner /> : !rows.length ? <Empty>{t("vc.none")}</Empty> : !shown.length ? <Empty>{t("common.noMatch", { q: q.trim() })}</Empty> : (
          <div className="grid gap-2">
            {shown.map((v) => {
              const usedUp = v.max_uses != null && v.uses >= v.max_uses;
              const expired = !!v.expires_on && v.expires_on < new Date().toISOString().slice(0, 10);
              return (
                <div key={v.id} className="flex flex-wrap items-center gap-3 border-2 border-line rounded-[2px] p-3">
                  <span className="font-bold num text-lg" dir="ltr">{v.code}</span>
                  <Pill tone="accent">{v.kind === "percent" ? `${v.value}%` : money(v.value)}</Pill>
                  {v.min_bill > 0 ? <span className="text-sm text-muted">{t("vc.minBill")}: <span className="num">{money(v.min_bill)}</span></span> : null}
                  <span className="text-sm num">{t("vc.used", { n: v.uses, max: v.max_uses ?? "∞" })}</span>
                  {v.expires_on ? <span className="text-sm text-muted num">{t("vc.until", { day: v.expires_on })}</span> : null}
                  {usedUp ? <Pill tone="busy">{t("vc.usedUp")}</Pill> : expired ? <Pill tone="busy">{t("vc.expired")}</Pill> : null}
                  {v.note ? <span className="text-sm">{v.note}</span> : null}
                  <span className="flex-1" />
                  <Toggle checked={v.active} onChange={(on) => run(supabase().from("vouchers").update({ active: on }).eq("id", v.id))} label={t("vc.active")} />
                  {v.uses === 0 ? <Button size="sm" variant="outline" disabled={busy || !online} onClick={() => run(supabase().from("vouchers").delete().eq("id", v.id))}>{t("common.delete")}</Button> : null}
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
