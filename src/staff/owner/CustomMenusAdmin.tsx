"use client";

import { useCallback, useEffect, useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, rpc, supabase } from "@/lib/supabase";
import { isValidPhone, normalizePhone } from "@/lib/phone";
import { round2 } from "@/lib/billing";
import type { MenuItem } from "@/lib/types";
import { Button, Card, Empty, Field, Input, Pill, SectionTitle, Select, Toggle, cx, useToast } from "@/components/ui";
import { useOnline, useSnap } from "../hooks";

export type Member = { customer_id: string; phone: string; name: string; code?: string };
export type CustomMenu = { id: string; name_ar: string; name_en: string; active: boolean; item_ids: string[]; prices?: Record<string, number>; members: Member[]; targets?: Target[] };
type Target = { id: string; kind: TargetKind; ref_id: string | null };
type TargetKind = "place" | "all_tables" | "all_rooms" | "all_areas" | "all_stations" | "station" | "event";
type EventLite = { id: string; title_ar: string; title_en: string; starts_at: string };
export type Station = { id: string; name: string; active: boolean; menu_id: string | null; account_customer_id: string; debt_limit: number; outstanding: number; open_bill: number | null; members: Member[] };
export type OwnerMenus = { menus: CustomMenu[]; stations: Station[]; events?: EventLite[] };
export type Run = (fn: () => Promise<unknown>, okText?: string) => Promise<boolean>;
export type Db = (q: PromiseLike<{ error: unknown }>) => Promise<void>;

/** Shared loader for the Custom menus and Stations pages. */
export function useOwnerMenus() {
  const { t } = useI18n();
  const toast = useToast();
  const errText = useErrorText();
  const online = useOnline();
  const [data, setData] = useState<OwnerMenus | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => setData(await rpc<OwnerMenus>("owner_stations_menus")), []);
  useEffect(() => {
    let alive = true;
    rpc<OwnerMenus>("owner_stations_menus")
      .then((d) => alive && setData(d))
      .catch((e) => toast(errText(errorCode(e)), "error"));
    return () => {
      alive = false;
    };
  }, [toast, errText]);
  const run: Run = async (fn, okText) => {
    setBusy(true);
    try {
      await fn();
      await load();
      toast(okText ?? t("common.saved"));
      return true;
    } catch (e) {
      toast(errText(errorCode(e)), "error");
      return false;
    } finally {
      setBusy(false);
    }
  };
  const db: Db = async (q) => {
    const { error } = await q;
    if (error) throw error;
  };
  return { data, busy: busy || !online, online, run, db };
}

/** Jump to another staff section (the Shell listens). */
export const gotoTab = (tab: string) => window.dispatchEvent(new CustomEvent("dot:goto", { detail: tab }));

/** Owner: custom menus. Pick items and prices, then who sees it: people by phone, places, events. */
export function CustomMenusAdmin() {
  const { t } = useI18n();
  const { data, busy, online, run, db } = useOwnerMenus();
  const [name, setName] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);

  if (!data) return <Empty>{t("common.loading")}</Empty>;
  const create = async () => {
    const nm = name.trim() || t("stn.menuDefault");
    const ok = await run(() => db(supabase().from("custom_menus").insert({ name_ar: nm, name_en: nm })));
    if (ok) setName("");
  };

  return (
    <div className="grid gap-4">
      {!online ? <p className="text-busy font-semibold">{t("m.onlineOnly")}</p> : null}
      <SectionTitle>{t("stn.menus")}</SectionTitle>
      <p className="text-sm text-muted">{t("cm.hint")}</p>
      <Card className="p-4 flex flex-wrap items-end gap-3">
        <Field label={t("cm.newName")} className="flex-1 min-w-48">
          <Input id="cm-new-name" value={name} maxLength={80} placeholder={t("cm.newPlaceholder")} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !busy && create()} />
        </Field>
        <Button variant="accent" busy={busy && online} disabled={busy} onClick={create}>{t("stn.newMenu")}</Button>
      </Card>
      {data.menus.length === 0 ? <Empty>{t("cm.none")}</Empty> : null}
      {data.menus.map((m) => (
        <MenuCard key={m.id} m={m} data={data} open={openId === m.id} onToggle={() => setOpenId((x) => (x === m.id ? null : m.id))} busy={busy} run={run} db={db} />
      ))}
    </div>
  );
}

function MenuCard({ m, data, open, onToggle, busy, run, db }: { m: CustomMenu; data: OwnerMenus; open: boolean; onToggle: () => void; busy: boolean; run: Run; db: Db }) {
  const { t, n } = useI18n();
  const [ar, setAr] = useState(m.name_ar);
  const [en, setEn] = useState(m.name_en);
  const stations = data.stations.filter((s) => s.menu_id === m.id);
  return (
    <Card className={cx("grid", !m.active && "opacity-70")}>
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex flex-wrap items-center gap-2 p-4 text-start">
        <span className="font-display text-lg font-bold flex-1 min-w-40">{n(m)}</span>
        {!m.active ? <Pill tone="busy">{t("cm.off")}</Pill> : null}
        <Pill>{t("cm.nItems", { n: m.item_ids.length })}</Pill>
        <Pill>{t("cm.nPeople", { n: m.members.length })}</Pill>
        {stations.map((s) => <Pill key={s.id} tone="accent">{s.name}</Pill>)}
        <span aria-hidden className="text-muted">{open ? "▴" : "▾"}</span>
      </button>
      {open ? (
        <div className="grid gap-5 border-t-2 border-line p-4">
          <Step n={1} title={t("cm.stepItems")} hint={t("cm.stepItemsHint")}>
            <ItemsPicker m={m} busy={busy} run={run} db={db} />
          </Step>
          <Step n={2} title={t("cm.stepWho")} hint={t("cm.stepWhoHint")}>
            <Members
              title={t("cm.people")}
              members={m.members}
              busy={busy}
              onAdd={(phone, nm) => run(() => rpc("owner_add_member", { p_kind: "menu", p_target: m.id, p_phone: phone, p_name: nm }))}
              onRemove={(cid) => run(() => db(supabase().from("custom_menu_members").delete().eq("menu_id", m.id).eq("customer_id", cid)))}
            />
            <Targets m={m} busy={busy} run={run} db={db} events={data.events ?? []} stations={data.stations} />
            <div className="grid gap-1 text-sm">
              <span className="font-semibold">{t("stn.nav")}</span>
              <span className="text-muted">{stations.length ? stations.map((s) => s.name).join("، ") : t("common.none")}</span>
              <button type="button" className="font-semibold underline justify-self-start" onClick={() => gotoTab("stations")}>{t("cm.stationsLink")}</button>
            </div>
          </Step>
          <Step n={3} title={t("cm.stepName")}>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t("m.nameAr")}><Input id={`cm-ar-${m.id}`} dir="rtl" value={ar} maxLength={80} onChange={(e) => setAr(e.target.value)} /></Field>
              <Field label={t("m.nameEn")}><Input id={`cm-en-${m.id}`} dir="ltr" value={en} maxLength={80} onChange={(e) => setEn(e.target.value)} /></Field>
              <Button size="sm" disabled={busy || !ar.trim() || !en.trim() || (ar === m.name_ar && en === m.name_en)} onClick={() => run(() => db(supabase().from("custom_menus").update({ name_ar: ar.trim(), name_en: en.trim() }).eq("id", m.id)))}>{t("common.save")}</Button>
            </div>
            <Toggle checked={m.active} onChange={(v) => run(() => db(supabase().from("custom_menus").update({ active: v }).eq("id", m.id)))} label={t("cm.activeLabel")} />
          </Step>
        </div>
      ) : null}
    </Card>
  );
}

export function Step({ n: num, title, hint, children }: { n: number; title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-3">
      <h3 className="flex items-center gap-2 font-bold">
        <span className="num size-7 shrink-0 grid place-items-center rounded-full bg-strong text-bg text-sm">{num}</span>
        {title}
      </h3>
      {hint ? <p className="text-sm text-muted -mt-1">{hint}</p> : null}
      {children}
    </section>
  );
}

function ItemsPicker({ m, busy, run, db }: { m: CustomMenu; busy: boolean; run: Run; db: Db }) {
  const { t, n } = useI18n();
  const snap = useSnap();
  const [q, setQ] = useState("");
  const items = snap.items.filter((i) => i.active && (!q.trim() || `${i.name_ar} ${i.name_en}`.toLowerCase().includes(q.trim().toLowerCase())));
  const cats = [...snap.categories].sort((a, b) => a.sort - b.sort);
  return (
    <div className="grid gap-3">
      <Input aria-label={t("common.search")} placeholder={t("common.search")} value={q} onChange={(e) => setQ(e.target.value)} className="max-w-sm" />
      {cats.map((c) => {
        const list = items.filter((i) => i.category_id === c.id);
        if (!list.length) return null;
        return (
          <div key={c.id} className="grid gap-1">
            <span className="font-semibold text-sm text-muted">{n(c)}</span>
            {list.map((i) => (
              <ItemRow key={i.id} m={m} item={i} busy={busy} run={run} db={db} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** One item: on/off, and an optional custom price (blank = regular price). Saves when the field loses focus. */
function ItemRow({ m, item, busy, run, db }: { m: CustomMenu; item: MenuItem; busy: boolean; run: Run; db: Db }) {
  const { t, n, money } = useI18n();
  const on = m.item_ids.includes(item.id);
  const saved = m.prices?.[item.id];
  const [price, setPrice] = useState(saved == null ? "" : String(saved));
  const table = () => supabase().from("custom_menu_items");
  const priceVal = () => (price.trim() === "" ? null : round2(Math.max(0, Number(price) || 0)));
  const toggle = (v: boolean) =>
    run(() => db(v ? table().insert({ menu_id: m.id, menu_item_id: item.id, price: priceVal() }) : table().delete().eq("menu_id", m.id).eq("menu_item_id", item.id)));
  const savePrice = () => {
    const v = priceVal();
    if (v === (saved ?? null)) return;
    void run(() => db(on ? table().update({ price: v }).eq("menu_id", m.id).eq("menu_item_id", item.id) : table().insert({ menu_id: m.id, menu_item_id: item.id, price: v })));
  };
  return (
    <div className={cx("flex flex-wrap items-center gap-2 text-sm py-1", !on && "text-muted")}>
      <label className="flex items-center gap-2 flex-1 min-w-40 cursor-pointer">
        <input type="checkbox" className="size-5 accent-[var(--strong)]" disabled={busy} checked={on} onChange={(e) => toggle(e.target.checked)} />
        <span className="flex-1">{n(item)}</span>
        {item.public === false ? <Pill tone="accent">{t("stn.privatePill")}</Pill> : null}
      </label>
      <span className="num text-muted text-xs">{t("cm.regular")} {money(item.price)}</span>
      <Input
        aria-label={t("cm.customPrice", { item: n(item) })}
        numeric
        className="w-24 h-9"
        placeholder={String(item.price)}
        value={price}
        disabled={busy}
        onChange={(e) => setPrice(e.target.value)}
        onBlur={savePrice}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
      />
    </div>
  );
}

export function Members({ title, members, busy, onAdd, onRemove, addLabel }: { title: string; members: Member[]; busy: boolean; onAdd: (phone: string, name: string) => Promise<boolean>; onRemove: (id: string) => void; addLabel?: string }) {
  const { t } = useI18n();
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const add = async () => {
    if (busy || !isValidPhone(phone)) return;
    if (await onAdd(normalizePhone(phone), name.trim())) {
      setPhone("");
      setName("");
    }
  };
  return (
    <div className="grid gap-2">
      <span className="font-semibold">{title}</span>
      {members.length === 0 ? <span className="text-sm text-muted">{t("cm.noPeople")}</span> : null}
      <ul className="grid gap-1">
        {members.map((x) => (
          <li key={x.customer_id} className="flex flex-wrap items-center gap-2 text-sm border-b border-line pb-1">
            <span className="flex-1 min-w-40"><span className="num">{x.phone}</span>{x.name ? ` · ${x.name}` : ""}</span>
            {x.code ? <span className="text-muted">{t("common.code")}: <b className="num text-ink">{x.code}</b></span> : null}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onRemove(x.customer_id)}>{t("cm.remove")}</Button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t("common.phone")}><Input type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder="01xxxxxxxxx" /></Field>
        <Field label={t("common.nameOptional")}><Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} /></Field>
        <Button variant="accent" disabled={busy || !isValidPhone(phone)} onClick={add}>{addLabel ?? t("cm.addPerson")}</Button>
      </div>
    </div>
  );
}

/** Places and events a menu applies to (by QR / event guests). Stations pick their menu on the Stations page. */
function Targets({ m, busy, run, db, events, stations }: { m: CustomMenu; busy: boolean; run: Run; db: Db; events: EventLite[]; stations: Station[] }) {
  const { t, n, lang } = useI18n();
  const snap = useSnap();
  const [pick, setPick] = useState("");
  const places = snap.places.filter((p) => p.active);
  const addable: { value: string; label: string }[] = [
    { value: "all_tables:", label: t("stn.tAllTables") },
    { value: "all_rooms:", label: t("stn.tAllRooms") },
    { value: "all_areas:", label: t("stn.tAllAreas") },
    ...places.map((p) => ({ value: `place:${p.id}`, label: n(p) })),
    ...events.map((e) => ({ value: `event:${e.id}`, label: `${lang === "ar" ? e.title_ar : e.title_en} · ${new Date(e.starts_at).toLocaleDateString()}` })),
  ];
  // Older menus may still target stations directly; show those so they can be removed.
  const all = [...addable, { value: "all_stations:", label: t("stn.tAllStations") }, ...stations.map((s) => ({ value: `station:${s.id}`, label: s.name }))];
  const label = (x: Target) => all.find((o) => o.value === `${x.kind}:${x.ref_id ?? ""}`)?.label ?? "—";
  const targets = m.targets ?? [];
  const taken = new Set(targets.map((x) => `${x.kind}:${x.ref_id ?? ""}`));
  return (
    <div className="grid gap-2">
      <span className="font-semibold">{t("cm.places")}</span>
      <p className="text-xs text-muted">{t("cm.placesHint")}</p>
      {targets.length === 0 ? <span className="text-sm text-muted">{t("common.none")}</span> : null}
      <ul className="grid gap-1">
        {targets.map((x) => (
          <li key={x.id} className="flex items-center justify-between gap-2 text-sm border-b border-line pb-1">
            <span>{label(x)}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => run(() => db(supabase().from("custom_menu_targets").delete().eq("id", x.id)))}>{t("cm.remove")}</Button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-end gap-2">
        <Select aria-label={t("cm.places")} value={pick} onChange={(e) => setPick(e.target.value)} className="w-auto min-w-48">
          <option value="">{t("cm.pickPlace")}</option>
          {addable.filter((o) => !taken.has(o.value)).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </Select>
        <Button
          disabled={busy || !pick}
          onClick={async () => {
            const [kind, ref] = pick.split(":");
            if (await run(() => db(supabase().from("custom_menu_targets").insert({ menu_id: m.id, kind, ref_id: ref || null })))) setPick("");
          }}
        >
          {t("common.add")}
        </Button>
      </div>
    </div>
  );
}
