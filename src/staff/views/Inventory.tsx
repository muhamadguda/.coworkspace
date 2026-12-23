"use client";

import { useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, supabase } from "@/lib/supabase";
import type { MenuItem } from "@/lib/types";
import { Button, Card, Empty, Input, Pill, SearchInput, SectionTitle, Toggle, cx, useToast } from "@/components/ui";
import { SEARCH_MIN, matchesSearch } from "@/lib/search";
import { refresh } from "../store";
import { useIsOwner, useOnline, useSnap } from "../hooks";
import { isLowStock } from "../derive";
import { StockSheet } from "../components/StockSheet";
import { IngredientsSection } from "./Ingredients";

/**
 * Countable stock (cans, water, snacks). Every accepted order takes its quantity off; at zero the item
 * is marked sold out by itself and comes back on restock (database triggers, see stock_apply).
 * Any staff member restocks or counts; the owner picks which items are tracked and the warning level.
 */
export function InventoryView() {
  const { t, n } = useI18n();
  const snap = useSnap();
  const isOwner = useIsOwner();
  const [stocking, setStocking] = useState<MenuItem | null>(null);
  const [adding, setAdding] = useState(false);
  const active = snap.items.filter((i) => i.active);
  const tracked = active
    .filter((i) => i.track_stock)
    .sort((a, b) => (a.stock_qty ?? 0) - (a.low_stock_at ?? 0) - ((b.stock_qty ?? 0) - (b.low_stock_at ?? 0)) || n(a).localeCompare(n(b)));
  const out = tracked.filter((i) => (i.stock_qty ?? 0) <= 0).length;
  const low = tracked.filter((i) => isLowStock(i) && (i.stock_qty ?? 0) > 0).length;
  const [q, setQ] = useState("");
  const shown = tracked.filter((i) => matchesSearch(q, i.name_ar, i.name_en));

  return (
    <div className="grid gap-4">
      <SectionTitle action={isOwner ? <Button size="sm" variant={adding ? "ghost" : "accent"} onClick={() => setAdding((x) => !x)}>{adding ? t("common.close") : t("inv.choose")}</Button> : undefined}>
        {t("s.nav.inventory")} {out ? <Pill tone="busy">{t("sk.out")}: <span className="num">{out}</span></Pill> : null} {low ? <Pill tone="warn">{t("sk.low")}: <span className="num">{low}</span></Pill> : null}
      </SectionTitle>
      <p className="text-sm text-muted">{t("sk.hint")}</p>

      {adding && isOwner ? <ChooseItems items={active} /> : null}

      {tracked.length === 0 ? (
        <Empty>{isOwner ? t("inv.emptyOwner") : t("inv.empty")}</Empty>
      ) : (
        <>
        {tracked.length > SEARCH_MIN ? <SearchInput id="inventory-search" value={q} onChange={setQ} /> : null}
        {!shown.length ? <Empty>{t("common.noMatch", { q: q.trim() })}</Empty> : null}
        <Card className={cx("divide-y-2 divide-line", !shown.length && "hidden")}>
          {shown.map((i) => {
            const qty = i.stock_qty ?? 0;
            return (
              <div key={i.id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                <span className="font-semibold flex-1 min-w-32">{n(i)}</span>
                <span className={cx("num text-xl font-bold min-w-12 text-end", qty <= 0 ? "text-busy" : isLowStock(i) && "text-warn")}>{qty}</span>
                {qty <= 0 ? <Pill tone="busy">{t("sk.out")}</Pill> : isLowStock(i) ? <Pill tone="warn">{t("sk.low")}</Pill> : <Pill tone="free">{t("inv.ok")}</Pill>}
                {isOwner ? <LowAt item={i} /> : null}
                {isOwner ? <HandoffToggle item={i} /> : null}
                <Button size="sm" variant="primary" onClick={() => setStocking(i)}>{t("sk.restock")} / {t("sk.count")}</Button>
              </div>
            );
          })}
        </Card>
        </>
      )}
      {stocking ? <StockSheet item={stocking} onClose={() => setStocking(null)} /> : null}
      <IngredientsSection />
    </div>
  );
}

function useSaveItem() {
  const toast = useToast();
  const errText = useErrorText();
  return async (id: string, row: Partial<MenuItem>) => {
    const { error } = await supabase().from("menu_items").update(row).eq("id", id);
    if (error) {
      toast(errText(errorCode(error)), "error");
      return false;
    }
    await refresh();
    return true;
  };
}

/** Owner: tick which menu items are counted. */
function ChooseItems({ items }: { items: MenuItem[] }) {
  const { t, n } = useI18n();
  const online = useOnline();
  const save = useSaveItem();
  const snap = useSnap();
  const cats = [...snap.categories].sort((a, b) => a.sort - b.sort);
  const [q, setQ] = useState("");
  return (
    <Card className="p-3 grid gap-3">
      {!online ? <p className="text-busy font-semibold text-sm">{t("m.onlineOnly")}</p> : null}
      {items.length > SEARCH_MIN ? <SearchInput id="inventory-choose-search" value={q} onChange={setQ} /> : null}
      {cats.map((c) => {
        const list = items.filter((i) => i.category_id === c.id && (matchesSearch(q, c.name_ar, c.name_en) || matchesSearch(q, i.name_ar, i.name_en)));
        if (!list.length) return null;
        return (
          <div key={c.id} className="grid gap-1.5">
            <span className="font-semibold text-sm text-muted">{n(c)}</span>
            <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
              {list.map((i) => (
                <Toggle key={i.id} id={`inv-${i.id}`} checked={!!i.track_stock} label={n(i)} onChange={(x) => { if (online) void save(i.id, { track_stock: x }); }} />
              ))}
            </div>
          </div>
        );
      })}
    </Card>
  );
}

/** Owner: count this item at every shift handoff. */
function HandoffToggle({ item }: { item: MenuItem }) {
  const { t } = useI18n();
  const online = useOnline();
  const save = useSaveItem();
  return <Toggle id={`inv-handoff-${item.id}`} checked={!!item.count_at_handoff} label={t("tl.countAtHandoff")} onChange={(x) => { if (online) void save(item.id, { count_at_handoff: x }); }} />;
}

/** Owner: "warn me at" level, saved when the field loses focus. */
function LowAt({ item }: { item: MenuItem }) {
  const { t } = useI18n();
  const online = useOnline();
  const save = useSaveItem();
  const [v, setV] = useState(String(item.low_stock_at ?? 0));
  return (
    <label className="inline-flex items-center gap-2 text-sm">
      <span className="text-muted">{t("sk.lowAt")}</span>
      <Input
        id={`inv-low-${item.id}`}
        numeric
        inputMode="decimal"
        className="w-20"
        disabled={!online}
        value={v}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => {
          const next = Math.max(0, Number(v) || 0);
          if (next !== (item.low_stock_at ?? 0)) void save(item.id, { low_stock_at: next });
        }}
      />
    </label>
  );
}
