"use client";

import { useCallback, useEffect, useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import type { DictKey } from "@/lib/dict";
import { errorCode, rpc, supabase } from "@/lib/supabase";
import { round2 } from "@/lib/billing";
import { Button, Card, Empty, Field, Input, Pill, SearchInput, SectionTitle, Segmented, Select, Sheet, cx, useToast } from "@/components/ui";
import { SEARCH_MIN, matchesSearch } from "@/lib/search";
import { refresh } from "../store";
import { useIsOwner, useOnline, useSnap } from "../hooks";

type Unit = "g" | "kg" | "ml" | "l" | "pcs";
type Ingredient = { id: string; name: string; unit: Unit; qty: number; low_at: number; cost: number; active: boolean };
type Line = { menu_item_id: string; ingredient_id: string; qty: number };
const UNITS: Unit[] = ["g", "kg", "ml", "l", "pcs"];
const unitKey = (u: Unit) => `rc.u.${u}` as DictKey;
const num3 = (x: number) => String(Math.round(x * 1000) / 1000);

/**
 * Recipes: ingredients (milk, beans, syrup…) with stock. Selling an item takes its recipe off, and an item
 * sells out by itself when an ingredient can't cover one more (database: stock_apply → ingredient_apply).
 * Staff restock, count and log waste; the owner adds ingredients and writes recipes.
 */
export function IngredientsSection() {
  const { t } = useI18n();
  const errText = useErrorText();
  const toast = useToast();
  const isOwner = useIsOwner();
  const online = useOnline();
  const [ings, setIngs] = useState<Ingredient[] | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [adjusting, setAdjusting] = useState<Ingredient | null>(null);
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState("");

  const load = useCallback(
    () =>
      Promise.all([
        supabase().from("ingredients").select("*").eq("active", true).order("name"),
        supabase().from("recipe_lines").select("*"),
      ]).then(([a, b]) => {
        if (a.error) return; // not migrated yet / offline: hide quietly
        setIngs(((a.data as Ingredient[]) ?? []).map((r) => ({ ...r, qty: Number(r.qty), low_at: Number(r.low_at), cost: Number(r.cost) })));
        setLines(((b.data as Line[]) ?? []).map((r) => ({ ...r, qty: Number(r.qty) })));
      }),
    [],
  );
  useEffect(() => {
    const go = () => void load();
    const first = setTimeout(go, 0);
    const id = setInterval(() => document.visibilityState === "visible" && go(), 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [load]);

  const run = async (q: PromiseLike<{ error: unknown }>) => {
    const { error } = await q;
    if (error) {
      toast(errText(errorCode(error)), "error");
      return false;
    }
    await load();
    void refresh(); // availability may have changed
    return true;
  };

  if (ings === null) return null;
  const out = ings.filter((i) => i.qty <= 0).length;
  const low = ings.filter((i) => i.qty > 0 && i.qty <= i.low_at).length;
  const shown = ings.filter((i) => matchesSearch(search, i.name));

  return (
    <div className="grid gap-4">
      <SectionTitle action={isOwner ? <Button size="sm" variant={adding ? "ghost" : "accent"} onClick={() => setAdding((x) => !x)}>{adding ? t("common.close") : t("rc.add")}</Button> : undefined}>
        {t("rc.title")} {out ? <Pill tone="busy">{t("sk.out")}: <span className="num">{out}</span></Pill> : null} {low ? <Pill tone="warn">{t("sk.low")}: <span className="num">{low}</span></Pill> : null}
      </SectionTitle>
      <p className="text-sm text-muted">{t("rc.hint")}</p>
      {adding && isOwner ? <AddIngredient onDone={() => { setAdding(false); void load(); }} /> : null}

      {ings.length > SEARCH_MIN ? <SearchInput id="ingredients-search" value={search} onChange={setSearch} /> : null}
      {ings.length && !shown.length ? <Empty>{t("common.noMatch", { q: search.trim() })}</Empty> : null}
      {!ings.length ? <Empty>{isOwner ? t("rc.emptyOwner") : t("rc.empty")}</Empty> : !shown.length ? null : (
        <Card className="divide-y-2 divide-line">
          {shown.map((i) => {
            const usedBy = lines.filter((l) => l.ingredient_id === i.id).length;
            return (
              <div key={i.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <span className="font-semibold flex-1 min-w-32">{i.name}</span>
                {usedBy ? <span className="text-xs text-muted">{t("rc.usedBy", { n: usedBy })}</span> : null}
                <span className={cx("num text-xl font-bold min-w-16 text-end", i.qty <= 0 ? "text-busy" : i.qty <= i.low_at && "text-warn")}>{num3(i.qty)} <span className="text-sm font-normal">{t(unitKey(i.unit))}</span></span>
                {i.qty <= 0 ? <Pill tone="busy">{t("sk.out")}</Pill> : i.qty <= i.low_at ? <Pill tone="warn">{t("sk.low")}</Pill> : <Pill tone="free">{t("inv.ok")}</Pill>}
                <Button size="sm" variant="primary" disabled={!online} onClick={() => setAdjusting(i)}>{t("sk.restock")} / {t("sk.count")}</Button>
                {isOwner ? <EditIngredient ing={i} run={run} /> : null}
              </div>
            );
          })}
        </Card>
      )}
      {adjusting ? <AdjustSheet ing={adjusting} onClose={() => setAdjusting(null)} onDone={() => { setAdjusting(null); void load(); void refresh(); }} /> : null}
      {isOwner && ings.length ? <Recipes ings={ings} lines={lines} run={run} /> : null}
    </div>
  );
}

function AddIngredient({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const errText = useErrorText();
  const toast = useToast();
  const [name, setName] = useState("");
  const [unit, setUnit] = useState<Unit>("g");
  const [qty, setQty] = useState("");
  const [lowAt, setLowAt] = useState("");
  const [cost, setCost] = useState("");
  const [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try {
      const { data, error } = await supabase().from("ingredients").insert({ name: name.trim(), unit, low_at: Number(lowAt) || 0, cost: Number(cost) || 0 }).select("id").single();
      if (error) throw error;
      if (Number(qty) > 0) await rpc("staff_ingredient_adjust", { p_ingredient: (data as { id: string }).id, p_reason: "count", p_qty: Number(qty), p_note: "" });
      toast(t("common.saved"));
      onDone();
    } catch (e) {
      toast(errText(errorCode(e)), "error");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card className="p-4 grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 items-end">
        <Field label={t("common.name")}><Input id="ing-name" value={name} maxLength={80} placeholder={t("rc.namePh")} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label={t("rc.unit")}>
          <Select id="ing-unit" value={unit} onChange={(e) => setUnit(e.target.value as Unit)}>
            {UNITS.map((u) => <option key={u} value={u}>{t(unitKey(u))}</option>)}
          </Select>
        </Field>
        <Field label={t("rc.onHand")}><Input id="ing-qty" numeric value={qty} onChange={(e) => setQty(e.target.value)} placeholder="0" /></Field>
        <Field label={t("rc.lowAt")}><Input id="ing-low" numeric value={lowAt} onChange={(e) => setLowAt(e.target.value)} placeholder="0" /></Field>
        <Field label={t("rc.cost", { unit: t(unitKey(unit)) })}><Input id="ing-cost" numeric value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0" /></Field>
      </div>
      <Button variant="primary" className="justify-self-start" busy={busy} disabled={!name.trim()} onClick={save}>{t("common.save")}</Button>
    </Card>
  );
}

type Run = (q: PromiseLike<{ error: unknown }>) => Promise<boolean>;

function EditIngredient({ ing, run }: { ing: Ingredient; run: Run }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(ing.name);
  const [lowAt, setLowAt] = useState(String(ing.low_at));
  const [cost, setCost] = useState(String(ing.cost));
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>{t("common.edit")}</Button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title={ing.name}
        footer={
          <>
            <Button variant="outline" onClick={async () => { if (confirm(t("rc.confirmOff", { name: ing.name })) && (await run(supabase().from("ingredients").update({ active: false }).eq("id", ing.id)))) setOpen(false); }}>{t("rc.remove")}</Button>
            <Button variant="primary" disabled={!name.trim()} onClick={async () => { if (await run(supabase().from("ingredients").update({ name: name.trim(), low_at: Number(lowAt) || 0, cost: Number(cost) || 0 }).eq("id", ing.id))) setOpen(false); }}>{t("common.save")}</Button>
          </>
        }
      >
        <Field label={t("common.name")}><Input id={`ing-n-${ing.id}`} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label={t("rc.lowAt")}><Input id={`ing-l-${ing.id}`} numeric value={lowAt} onChange={(e) => setLowAt(e.target.value)} /></Field>
        <Field label={t("rc.cost", { unit: t(unitKey(ing.unit)) })}><Input id={`ing-c-${ing.id}`} numeric value={cost} onChange={(e) => setCost(e.target.value)} /></Field>
      </Sheet>
    </>
  );
}

function AdjustSheet({ ing, onClose, onDone }: { ing: Ingredient; onClose: () => void; onDone: () => void }) {
  const { t } = useI18n();
  const errText = useErrorText();
  const [reason, setReason] = useState<"restock" | "count" | "waste">("restock");
  const [qty, setQty] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await rpc("staff_ingredient_adjust", { p_ingredient: ing.id, p_reason: reason, p_qty: Number(qty), p_note: note.trim() });
      onDone();
    } catch (e) {
      setError(errText(errorCode(e)));
    } finally {
      setBusy(false);
    }
  }
  const after = reason === "restock" ? ing.qty + (Number(qty) || 0) : reason === "waste" ? ing.qty - (Number(qty) || 0) : Number(qty) || 0;
  return (
    <Sheet open onClose={onClose} title={ing.name} footer={<Button variant="primary" busy={busy} disabled={qty === "" || Number(qty) < 0} onClick={save}>{t("common.save")}</Button>}>
      <p className="text-sm">{t("rc.now")}: <b className="num">{num3(ing.qty)} {t(unitKey(ing.unit))}</b></p>
      <Segmented value={reason} onChange={setReason} options={[{ value: "restock", label: t("sk.restock") }, { value: "count", label: t("sk.count") }, { value: "waste", label: t("rc.waste") }]} />
      <Field label={reason === "count" ? t("rc.counted") : t("rc.howMuch")} hint={qty !== "" ? `${t("rc.after")}: ${num3(after)} ${t(unitKey(ing.unit))}` : undefined}>
        <Input id="ing-adj-qty" numeric value={qty} onChange={(e) => setQty(e.target.value)} placeholder="0" autoFocus />
      </Field>
      <Field label={t("common.noteOptional")}><Input id="ing-adj-note" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} /></Field>
      {error ? <p className="text-busy font-semibold text-sm">{error}</p> : null}
    </Sheet>
  );
}

/** Owner: what one of each menu item uses, with its cost and margin. */
function Recipes({ ings, lines, run }: { ings: Ingredient[]; lines: Line[]; run: Run }) {
  const { t, n, money } = useI18n();
  const snap = useSnap();
  const items = snap.items.filter((i) => i.active).sort((a, b) => n(a).localeCompare(n(b)));
  const [itemId, setItemId] = useState(items[0]?.id ?? "");
  const [ingId, setIngId] = useState("");
  const [qty, setQty] = useState("");
  const item = items.find((i) => i.id === itemId);
  const mine = lines.filter((l) => l.menu_item_id === itemId);
  const costOf = (l: Line) => (ings.find((i) => i.id === l.ingredient_id)?.cost ?? 0) * l.qty;
  const cost = round2(mine.reduce((a, l) => a + costOf(l), 0));
  const withRecipe = new Set(lines.map((l) => l.menu_item_id));
  const [find, setFind] = useState("");
  const options = items.filter((i) => i.id === itemId || matchesSearch(find, i.name_ar, i.name_en));

  return (
    <Card className="p-4 grid gap-3">
      <SectionTitle>{t("rc.recipes")}</SectionTitle>
      <p className="text-sm text-muted">{t("rc.recipesHint")}</p>
      {items.length > SEARCH_MIN ? (
        <SearchInput
          id="rc-item-search"
          value={find}
          onChange={(v) => {
            setFind(v);
            const first = items.find((i) => matchesSearch(v, i.name_ar, i.name_en));
            if (v.trim() && first) setItemId(first.id);
          }}
        />
      ) : null}
      <Field label={t("rc.item")}>
        <Select id="rc-item" value={itemId} onChange={(e) => setItemId(e.target.value)}>
          {options.map((i) => <option key={i.id} value={i.id}>{withRecipe.has(i.id) ? "● " : ""}{n(i)}</option>)}
        </Select>
      </Field>
      {item ? (
        <>
          {!mine.length ? <Empty>{t("rc.noRecipe")}</Empty> : (
            <table className="w-full text-sm"><tbody className="divide-y-2 divide-line">
              {mine.map((l) => {
                const ing = ings.find((i) => i.id === l.ingredient_id);
                if (!ing) return null;
                return (
                  <tr key={l.ingredient_id}>
                    <td className="py-1.5 pe-3">{ing.name}</td>
                    <td className="py-1.5 pe-3 num">{num3(l.qty)} {t(unitKey(ing.unit))}</td>
                    <td className="py-1.5 pe-3 num text-muted">{costOf(l) > 0 ? money(round2(costOf(l))) : ""}</td>
                    <td className="py-1.5 text-end"><Button size="sm" variant="outline" onClick={() => run(supabase().from("recipe_lines").delete().eq("menu_item_id", itemId).eq("ingredient_id", l.ingredient_id))}>{t("common.delete")}</Button></td>
                  </tr>
                );
              })}
            </tbody></table>
          )}
          <div className="flex flex-wrap items-end gap-3">
            <Field label={t("rc.ingredient")} className="min-w-44">
              <Select id="rc-ing" value={ingId} onChange={(e) => setIngId(e.target.value)}>
                <option value="">—</option>
                {ings.map((i) => <option key={i.id} value={i.id}>{i.name} ({t(unitKey(i.unit))})</option>)}
              </Select>
            </Field>
            <Field label={t("rc.perOne")}>
              <Input id="rc-qty" numeric className="w-28" value={qty} onChange={(e) => setQty(e.target.value)} placeholder="0" />
            </Field>
            <Button size="sm" variant="accent" disabled={!ingId || !(Number(qty) > 0)} onClick={async () => {
              if (await run(supabase().from("recipe_lines").upsert({ menu_item_id: itemId, ingredient_id: ingId, qty: Number(qty) }))) { setIngId(""); setQty(""); }
            }}>{t("common.add")}</Button>
          </div>
          {cost > 0 ? (
            <p className="text-sm">
              {t("rc.costLine", { cost: money(cost), price: money(item.price) })}{" "}
              <b className={cx("num", item.price - cost < 0 ? "text-busy" : "text-free")}>{t("rc.margin", { pct: item.price > 0 ? Math.round(((item.price - cost) / item.price) * 100) : 0 })}</b>
            </p>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}
