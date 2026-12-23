"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { Order } from "@/lib/types";
import { Logo, cx } from "@/components/ui";
import { beep, keepAwake, unlockAudio } from "./alarm";
import { customerById, itemsOf, placeById } from "./derive";
import { dispatch, useStaff } from "./store";
import { useNow, useSnap } from "./hooks";
import { isTakeaway, shownPhone } from "@/lib/takeaway";

// Kitchen / bar screen: big tickets for every accepted order, oldest first, with a live timer.
// Tap a line to tick it off, tap Ready to send the order out (the customer gets "on its way").
// A screen can show only some categories (bar vs kitchen); then Ready just clears it from this screen.

const WARN_MIN = 7;
const LATE_MIN = 12;

const load = <T,>(k: string, d: T): T => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : d;
  } catch {
    return d;
  }
};
const save = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {}
};

export function KitchenScreen() {
  const { t } = useI18n();
  const [started, setStarted] = useState(false);
  if (!started)
    return (
      <div className="min-h-dvh grid place-items-center bg-[#0e1414] text-white p-4">
        <div className="grid gap-6 place-items-center text-center max-w-md">
          <Logo className="h-12" light />
          <h1 className="font-display text-3xl font-bold">{t("k.title")}</h1>
          <p className="text-white/70">{t("k.startHint")}</p>
          <button
            id="kitchen-start"
            type="button"
            className="h-16 px-10 rounded-[6px] bg-[#f2b134] text-[#0e1414] text-xl font-bold"
            onClick={() => {
              unlockAudio();
              void keepAwake();
              setStarted(true);
            }}
          >
            {t("k.start")}
          </button>
          <a href="/staff" className="underline text-white/70">{t("k.back")}</a>
        </div>
      </div>
    );
  return <Board />;
}

function Board() {
  const { t, n } = useI18n();
  const snap = useSnap();
  const online = useStaff((s) => s.online);
  const now = useNow(1000);
  const [cats, setCats] = useState<string[]>(() => load("dot.kitchen.cats", []));
  const [ticked, setTicked] = useState<Record<string, true>>(() => load("dot.kitchen.ticked", {}));
  const [cleared, setCleared] = useState<string[]>(() => load("dot.kitchen.cleared", []));
  const [sound, setSound] = useState(() => load("dot.kitchen.sound", true));
  const [picking, setPicking] = useState(false);
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => save("dot.kitchen.cats", cats), [cats]);
  useEffect(() => save("dot.kitchen.sound", sound), [sound]);

  const catOf = useMemo(() => new Map(snap.items.map((i) => [i.id, i.category_id])), [snap.items]);
  const shows = (menuItemId: string | null) => !cats.length || (!!menuItemId && cats.includes(catOf.get(menuItemId) ?? ""));

  const tickets = snap.orders
    .filter((o) => o.status === "accepted" && !cleared.includes(o.id))
    .map((o) => ({ o, lines: itemsOf(snap, o.id).filter((i) => !i.voided_at && shows(i.menu_item_id)) }))
    .filter((x) => x.lines.length)
    .sort((a, b) => (a.o.accepted_at ?? a.o.created_at).localeCompare(b.o.accepted_at ?? b.o.created_at));
  const waiting = snap.orders.filter((o) => o.status === "new").length;
  const served = snap.orders
    .filter((o) => o.status === "served" && o.served_at && now.getTime() - Date.parse(o.served_at) < 30 * 60_000)
    .sort((a, b) => (b.served_at ?? "").localeCompare(a.served_at ?? ""))
    .slice(0, 6);

  // Chime when a ticket arrives (not for the ones already up when the screen opened).
  const ids = tickets.map((x) => x.o.id).join(",");
  useEffect(() => {
    const cur = new Set(ids ? ids.split(",") : []);
    if (seen.current && sound && [...cur].some((id) => !seen.current!.has(id))) beep("soft");
    seen.current = cur;
  }, [ids, sound]);

  // Ticks and clears are kept per device; anything for an order that left the screen is dropped on the next write.
  const live = new Set(snap.orders.filter((o) => o.status === "accepted").map((o) => o.id));

  function tick(key: string) {
    setTicked((x) => {
      const next = Object.fromEntries(Object.entries(x).filter(([k]) => live.has(k.split(":")[0])));
      if (x[key]) delete next[key];
      else next[key] = true;
      save("dot.kitchen.ticked", next);
      return next;
    });
  }

  function ready(o: Order) {
    if (cats.length) {
      setCleared((x) => {
        const next = [...x.filter((id) => live.has(id)), o.id];
        save("dot.kitchen.cleared", next);
        return next;
      });
    } else dispatch("serve_order", { order_id: o.id });
  }

  const usedCats = snap.categories.filter((c) => snap.items.some((i) => i.category_id === c.id && i.active)).sort((a, b) => a.sort - b.sort);
  const lateCount = tickets.filter((x) => (now.getTime() - Date.parse(x.o.accepted_at ?? x.o.created_at)) / 60000 >= LATE_MIN).length;

  return (
    <div className="min-h-dvh bg-[#0e1414] text-white flex flex-col">
      <header className="sticky top-0 z-10 bg-[#0e1414]/95 backdrop-blur border-b border-white/10 px-4 py-3 flex flex-wrap items-center gap-3">
        <Logo className="h-7" light />
        <span className="font-display text-xl font-bold">{cats.length ? usedCats.filter((c) => cats.includes(c.id)).map((c) => n(c)).join(" · ") : t("k.title")}</span>
        <span className="flex-1" />
        <Stat label={t("k.cooking")} value={tickets.length} />
        {lateCount ? <Stat label={t("k.late")} value={lateCount} tone="late" /> : null}
        {waiting ? <Stat label={t("k.waiting")} value={waiting} tone="warn" /> : null}
        {!online ? <span className="px-2 py-1 rounded bg-[#e5484d] font-bold text-sm">{t("k.offline")}</span> : null}
        <span className="num text-2xl font-bold tabular-nums" dir="ltr">{now.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Cairo" })}</span>
        <HeadBtn onClick={() => setPicking((x) => !x)} active={!!cats.length}>{t("k.filter")}</HeadBtn>
        <HeadBtn onClick={() => setSound((x) => !x)} active={sound}>{sound ? "🔔" : "🔕"}</HeadBtn>
        <HeadBtn onClick={() => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch?.(() => {})}>⛶</HeadBtn>
        <a href="/staff#orders" className="h-11 px-3 inline-flex items-center rounded-[6px] border-2 border-white/20 font-semibold">{t("k.back")}</a>
      </header>

      {picking ? (
        <div className="px-4 py-3 border-b border-white/10 flex flex-wrap gap-2 items-center">
          <span className="text-white/70 text-sm">{t("k.filterHint")}</span>
          <Chip on={!cats.length} onClick={() => setCats([])}>{t("k.all")}</Chip>
          {usedCats.map((c) => (
            <Chip key={c.id} on={cats.includes(c.id)} onClick={() => setCats((x) => (x.includes(c.id) ? x.filter((y) => y !== c.id) : [...x, c.id]))}>{n(c)}</Chip>
          ))}
        </div>
      ) : null}

      <main className="flex-1 p-4">
        {!tickets.length ? (
          <div className="h-full min-h-[50vh] grid place-items-center text-center text-white/50">
            <div className="grid gap-2">
              <span className="text-6xl" aria-hidden>✓</span>
              <span className="text-2xl font-bold">{t("k.allClear")}</span>
              {waiting ? <span>{t("k.waitingHint", { n: waiting })}</span> : null}
            </div>
          </div>
        ) : (
          <div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))] items-start">
            {tickets.map(({ o, lines }, idx) => {
              const since = Date.parse(o.accepted_at ?? o.created_at);
              const mins = (now.getTime() - since) / 60000;
              const tone = mins >= LATE_MIN ? "late" : mins >= WARN_MIN ? "warn" : "ok";
              const cust = customerById(snap, o.customer_id);
              const place = placeById(snap, o.place_id);
              const allTicked = lines.every((l) => ticked[`${o.id}:${l.id}`]);
              return (
                <article
                  key={o.id}
                  className={cx(
                    "rounded-[8px] overflow-hidden bg-[#182222] border-2 grid",
                    tone === "late" ? "border-[#e5484d] kitchen-late" : tone === "warn" ? "border-[#f2b134]" : "border-white/10",
                  )}
                >
                  <div className={cx("px-3 py-2 flex items-center gap-2", tone === "late" ? "bg-[#e5484d]" : tone === "warn" ? "bg-[#f2b134] text-[#0e1414]" : "bg-[#2a3a3a]")}>
                    <span className="num text-sm font-bold opacity-80">#{idx + 1}</span>
                    <span className="font-display text-xl font-bold truncate flex-1">{place ? n(place) : isTakeaway(cust) ? t("bl.takeaway") : t("common.counter")}</span>
                    <span className="num text-xl font-bold tabular-nums" dir="ltr">{fmtAge(now.getTime() - since)}</span>
                  </div>
                  <div className="px-3 pt-2 text-sm text-white/70 truncate">{cust?.name || shownPhone(cust)}</div>
                  <ul className="px-1 py-1">
                    {lines.map((l) => {
                      const key = `${o.id}:${l.id}`;
                      const done = !!ticked[key];
                      return (
                        <li key={l.id}>
                          <button type="button" onClick={() => tick(key)} className={cx("w-full text-start px-2 py-2 rounded-[4px] flex gap-3 items-start hover:bg-white/5", done && "opacity-40")}>
                            <span className="num text-2xl font-bold min-w-8 leading-none">{l.qty}</span>
                            <span className={cx("grid gap-0.5 min-w-0", done && "line-through")}>
                              <span className="text-lg font-semibold leading-snug">{n(l)}</span>
                              {l.options.length ? <span className="text-sm text-[#f2b134]">{l.options.map((x) => n({ name_ar: x.choice_ar, name_en: x.choice_en })).join(" · ")}</span> : null}
                              {l.note ? <span className="text-sm text-[#7fd1c7]">“{l.note}”</span> : null}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {o.note ? <p className="mx-3 mb-2 px-2 py-1 rounded bg-white/5 text-sm">{o.note}</p> : null}
                  <button
                    type="button"
                    onClick={() => ready(o)}
                    className={cx("h-14 text-lg font-bold border-t-2 border-white/10", allTicked ? "bg-[#30a46c] text-white" : "bg-white/5 hover:bg-white/10")}
                  >
                    {cats.length ? t("k.doneHere") : t("k.ready")}
                  </button>
                </article>
              );
            })}
          </div>
        )}
      </main>

      {served.length ? (
        <footer className="px-4 py-2 border-t border-white/10 flex flex-wrap gap-2 items-center text-sm text-white/60">
          <span>{t("k.justServed")}</span>
          {served.map((o) => {
            const place = placeById(snap, o.place_id);
            const cust = customerById(snap, o.customer_id);
            return <span key={o.id} className="px-2 py-1 rounded bg-white/5">{place ? n(place) : cust?.name || t("common.counter")} · <span className="num" dir="ltr">{fmtClock(o.served_at!)}</span></span>;
          })}
        </footer>
      ) : null}
      <style>{`@keyframes kitchenPulse{0%,100%{box-shadow:0 0 0 0 rgba(229,72,77,.0)}50%{box-shadow:0 0 0 6px rgba(229,72,77,.35)}}.kitchen-late{animation:kitchenPulse 1.6s ease-in-out infinite}@media (prefers-reduced-motion: reduce){.kitchen-late{animation:none}}`}</style>
    </div>
  );
}

const fmtAge = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const fmtClock = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Africa/Cairo" });

function Stat({ label, value, tone }: { label: string; value: number; tone?: "warn" | "late" }) {
  return (
    <span className={cx("px-3 h-11 inline-flex items-center gap-2 rounded-[6px] font-bold", tone === "late" ? "bg-[#e5484d]" : tone === "warn" ? "bg-[#f2b134] text-[#0e1414]" : "bg-white/10")}>
      <span className="num text-xl">{value}</span>
      <span className="text-sm">{label}</span>
    </span>
  );
}

function HeadBtn({ children, onClick, active }: { children: React.ReactNode; onClick: () => void; active?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={cx("h-11 min-w-11 px-3 rounded-[6px] border-2 font-semibold", active ? "border-[#f2b134] text-[#f2b134]" : "border-white/20")}>
      {children}
    </button>
  );
}

function Chip({ children, on, onClick }: { children: React.ReactNode; on: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on} className={cx("h-10 px-3 rounded-[6px] border-2 font-semibold", on ? "bg-[#f2b134] text-[#0e1414] border-[#f2b134]" : "border-white/20")}>
      {children}
    </button>
  );
}
