"use client";

import { useState } from "react";
import { useI18n } from "@/lib/i18n";
import { rpc, supabase } from "@/lib/supabase";
import { round2 } from "@/lib/billing";
import { Button, Card, Empty, Field, Input, Pill, SearchInput, SectionTitle, Select, Toggle, cx } from "@/components/ui";
import { SEARCH_MIN, matchesSearch } from "@/lib/search";
import { StationStatement } from "./StationStatement";
import { Members, Step, gotoTab, useOwnerMenus, type CustomMenu, type Db, type Run, type Station } from "./CustomMenusAdmin";

/** Owner: stations. A private account (like a table) that its people order on, with no room open. */
export function StationsAdmin() {
  const { t, n } = useI18n();
  const { data, busy, online, run, db } = useOwnerMenus();
  const [name, setName] = useState("");
  const [menu, setMenu] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [q, setQ] = useState("");

  if (!data) return <Empty>{t("common.loading")}</Empty>;
  const shownStations = data.stations.filter((s) => matchesSearch(q, s.name));
  const create = async () => {
    let id: string | null = null;
    const ok = await run(async () => {
      id = (await rpc<{ id: string }>("owner_create_station", { p_name: name.trim(), p_menu: menu || null })).id;
    });
    if (ok) {
      setName("");
      setOpenId(id);
    }
  };

  return (
    <div className="grid gap-4">
      {!online ? <p className="text-busy font-semibold">{t("m.onlineOnly")}</p> : null}
      <SectionTitle>{t("stn.nav")}</SectionTitle>
      <ol className="grid gap-1 text-sm text-muted list-decimal ps-5">
        <li>{t("st.how1")}</li>
        <li>{t("st.how2")}</li>
        <li>{t("st.how3")}</li>
      </ol>

      <Card className="p-4 grid gap-3">
        <span className="font-bold">{t("stn.new")}</span>
        <div className="flex flex-wrap items-end gap-3">
          <Field label={t("common.name")} className="flex-1 min-w-48">
            <Input id="st-new-name" value={name} maxLength={80} placeholder={`Station ${data.stations.length + 1}`} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !busy && create()} />
          </Field>
          <Field label={t("st.menu")} className="min-w-48">
            <MenuSelect id="st-new-menu" menus={data.menus} value={menu} onChange={setMenu} />
          </Field>
          <Button variant="accent" disabled={busy} onClick={create}>{t("st.create")}</Button>
        </div>
      </Card>

      {data.stations.length === 0 ? <Empty>{t("st.none")}</Empty> : null}
      {data.stations.length > SEARCH_MIN ? <SearchInput id="stations-search" value={q} onChange={setQ} /> : null}
      {data.stations.length && !shownStations.length ? <Empty>{t("common.noMatch", { q: q.trim() })}</Empty> : null}
      {shownStations.map((s) => (
        <StationCard
          key={s.id}
          s={s}
          menus={data.menus}
          menuName={(() => {
            const m = data.menus.find((x) => x.id === s.menu_id);
            return m ? n(m) : t("st.regularMenu");
          })()}
          open={openId === s.id}
          onToggle={() => setOpenId((x) => (x === s.id ? null : s.id))}
          busy={busy}
          run={run}
          db={db}
        />
      ))}
    </div>
  );
}

function MenuSelect({ id, menus, value, onChange, disabled }: { id?: string; menus: CustomMenu[]; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const { t, n } = useI18n();
  return (
    <Select id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t("st.regularMenu")}</option>
      {menus.map((m) => (
        <option key={m.id} value={m.id}>{n(m)}{m.active ? "" : ` (${t("cm.off")})`}</option>
      ))}
    </Select>
  );
}

function StationCard({ s, menus, menuName, open, onToggle, busy, run, db }: { s: Station; menus: CustomMenu[]; menuName: string; open: boolean; onToggle: () => void; busy: boolean; run: Run; db: Db }) {
  const { t, money } = useI18n();
  const [name, setName] = useState(s.name);
  const [limit, setLimit] = useState(String(s.debt_limit));
  return (
    <Card className={cx("grid", !s.active && "opacity-70")}>
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex flex-wrap items-center gap-2 p-4 text-start">
        <span className="font-display text-lg font-bold flex-1 min-w-40">{s.name}</span>
        {!s.active ? <Pill tone="busy">{t("cm.off")}</Pill> : null}
        <Pill>{t("cm.nPeople", { n: s.members.length })}</Pill>
        <Pill tone="accent">{menuName}</Pill>
        <span className="text-sm">{t("stn.openTab")}: <b className="num">{money(s.open_bill ?? 0)}</b></span>
        <span aria-hidden className="text-muted">{open ? "▴" : "▾"}</span>
      </button>
      {open ? (
        <div className="grid gap-5 border-t-2 border-line p-4">
          <Step n={1} title={t("st.stepPeople")} hint={t("st.stepPeopleHint")}>
            <Members
              title={t("stn.members")}
              members={s.members}
              busy={busy}
              addLabel={t("st.addPerson")}
              onAdd={(phone, nm) => run(() => rpc("owner_add_member", { p_kind: "station", p_target: s.id, p_phone: phone, p_name: nm }), t("st.added"))}
              onRemove={(cid) => run(() => db(supabase().from("station_members").delete().eq("station_id", s.id).eq("customer_id", cid)))}
            />
          </Step>
          <Step n={2} title={t("st.menu")} hint={s.menu_id ? t("st.menuOnly") : t("st.menuRegular")}>
            <div className="flex flex-wrap items-end gap-3">
              <MenuSelect menus={menus} value={s.menu_id ?? ""} disabled={busy} onChange={(v) => run(() => rpc("owner_set_station_menu", { p_station: s.id, p_menu: v || null }))} />
              <Button size="sm" variant="ghost" className="underline" onClick={() => gotoTab("custommenus")}>{t("st.editMenus")}</Button>
            </div>
          </Step>
          <Step n={3} title={t("st.stepAccount")} hint={t("st.stepAccountHint")}>
            <div className="flex flex-wrap items-end gap-4 text-sm">
              <span>{t("stn.openTab")}: <b className="num">{money(s.open_bill ?? 0)}</b></span>
              <span>{t("stn.owes")}: <b className="num">{money(s.outstanding)}</b></span>
              <Field label={t("stn.debtLimit")}>
                <Input id={`st-limit-${s.id}`} numeric className="w-28" value={limit} onChange={(e) => setLimit(e.target.value)} />
              </Field>
              <Button size="sm" disabled={busy || Number(limit) === s.debt_limit} onClick={() => run(() => rpc("owner_set_debt_limit", { p_customer: s.account_customer_id, p_limit: round2(Number(limit) || 0) }))}>{t("common.save")}</Button>
            </div>
          </Step>
          <Step n={4} title={t("st.stepName")}>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t("common.name")} className="flex-1 min-w-48">
                <Input id={`st-name-${s.id}`} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
              </Field>
              <Button size="sm" disabled={busy || !name.trim() || name.trim() === s.name} onClick={() => run(() => rpc("owner_update_station", { p_station: s.id, p_name: name.trim(), p_active: s.active }))}>{t("common.save")}</Button>
            </div>
            <Toggle checked={s.active} onChange={(v) => run(() => rpc("owner_update_station", { p_station: s.id, p_name: s.name, p_active: v }))} label={t("st.activeLabel")} />
          </Step>
          <Step n={5} title={t("stm.title")} hint={t("stm.hint")}>
            <StationStatement stationId={s.id} />
          </Step>
        </div>
      ) : null}
    </Card>
  );
}
