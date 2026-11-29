"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useI18n } from "@/lib/i18n";
import { rpc } from "@/lib/supabase";
import { modeFits, rateFor } from "@/lib/pricing";
import type { Catalog } from "@/lib/types";
import type { DictKey } from "@/lib/dict";
import { LangSwitch, Logo, cx } from "@/components/ui";
import type { DioramaInput } from "./Diorama";
import { VENUE } from "./config";
import { SampleEvents } from "./SampleEvents";

// three.js loads after the page is interactive; the story reads fine before it arrives.
const Diorama = dynamic(() => import("./Diorama").then((m) => m.Diorama), { ssr: false });

// One day at dot, from morning to 3 AM. Scroll (or drag the lamp) moves the sun
// across a model of the place. The word on screen changes with the hour.
const INK = "#173a39";
const NIGHT = "#081716";
const SAGE = "#eaf0ea";
const LAMP = "#d9a21b";
const PAPER = "#e7efe4";
const FREE = "#4cc38a";
const BUSY = "#f0756c";
const SCENES = [1, 2, 3, 4, 5, 6] as const;

const gutter = { paddingInline: "max(22px, env(safe-area-inset-left, 0px))" } as const;

export function Landing({ menuQr }: { menuQr?: string }) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  useEffect(() => {
    // Old QR links (/?t=…) and notification links (/?tab=…) belong to the menu.
    const q = new URLSearchParams(location.search);
    if (q.has("t") || q.has("tab")) {
      location.replace(`/menu${location.search}`);
      return;
    }
    rpc<Catalog>("public_catalog2").then(setCatalog).catch(() => {});
  }, []);

  return (
    <div className="dot-landing" style={{ background: NIGHT, color: SAGE, overflowX: "clip" }}>
      <a href="#workspace" className="skip-link">{t("l.skip")}</a>
      <Day catalog={catalog} />
      <Doors />
      <Floor catalog={catalog} />
      <Board catalog={catalog} menuQr={menuQr} />
      <SampleEvents />
      <Events catalog={catalog} />
      <Call />
    </div>
  );
}

function clockAt(q: number) {
  const minutes = Math.round((9 + q * 18) * 60);
  const hh = String(Math.floor(minutes / 60) % 24).padStart(2, "0");
  const mm = String(Math.floor((minutes % 60) / 15) * 15).padStart(2, "0");
  return `${hh}:${mm}`;
}

// ---------------------------------------------------------------- the day
function Day({ catalog }: { catalog: Catalog | null }) {
  const { t, dir } = useI18n();
  const section = useRef<HTMLElement>(null);
  const sky = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const knob = useRef<HTMLSpanElement>(null);
  const rail = useRef<HTMLSpanElement>(null);
  const clockEl = useRef<HTMLSpanElement>(null);
  const input = useRef<DioramaInput>({ progress: 0, busy: [] });
  const dragging = useRef(false);
  const [scene, setScene] = useState(0);

  useEffect(() => {
    input.current.busy = (catalog?.places ?? []).filter((x) => x.kind === "room").map((x) => !!x.busy);
  }, [catalog]);

  useEffect(() => {
    let raf = 0;
    const read = () => {
      raf = 0;
      const el = section.current;
      if (!el) return;
      const span = el.offsetHeight - window.innerHeight;
      const q = Math.min(1, Math.max(0, -el.getBoundingClientRect().top / Math.max(1, span)));
      input.current.progress = q;
      const next = Math.min(5, Math.floor(q * 6));
      const clock = clockAt(q);
      const night = q > 0.55;
      if (clockEl.current) clockEl.current.textContent = clock;
      if (bar.current) bar.current.style.width = `${q * 100}%`;
      if (knob.current) knob.current.style.insetInlineStart = `calc(${q * 100}% - 7px)`;
      if (rail.current) {
        rail.current.style.width = `${q * 100}%`;
        rail.current.style.background = night ? LAMP : INK;
      }
      if (sky.current) sky.current.style.color = night ? SAGE : INK;
      const slider = track.current;
      if (slider) {
        slider.setAttribute("aria-valuenow", String(Math.round(q * 100)));
        slider.setAttribute("aria-valuetext", clock);
      }
      setScene((prev) => (prev === next ? prev : next));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(read);
    };
    read();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      cancelAnimationFrame(raf);
    };
  }, []);

  const scrollTo = useCallback((q: number, smooth = false) => {
    const el = section.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: top + Math.min(1, Math.max(0, q)) * (el.offsetHeight - window.innerHeight), behavior: smooth ? "smooth" : "auto" });
  }, []);

  const scrub = (clientX: number) => {
    const r = track.current?.getBoundingClientRect();
    if (!r) return;
    let q = (clientX - r.left) / r.width;
    if (dir === "rtl") q = 1 - q;
    scrollTo(q);
  };

  const n = SCENES[scene];

  return (
    <section ref={section} className="relative h-[520vh]" aria-label={t("l.dayTitle")}>
      <div ref={sky} data-sky className="dot-hero sticky top-0 h-dvh overflow-hidden select-none" style={{ background: "#d7e4dc", color: INK }}>
        <Diorama input={input} className="absolute inset-0 z-0" />

        <span ref={rail} data-rail aria-hidden className="absolute top-0 start-0 z-[3] h-[3px]" style={{ width: 0, background: INK }} />

        <div className="relative z-[2] flex h-full flex-col pointer-events-none">
          <header className="pointer-events-auto flex items-center justify-between gap-3 py-3" style={{ ...gutter, paddingTop: "max(12px, env(safe-area-inset-top, 0px))" }}>
            <Logo ink="currentColor" className="h-8 sm:h-9" />
            <div className="flex items-center gap-2">
              <a href="/menu" className="h-9 px-3.5 inline-flex items-center border border-current text-sm font-semibold">{t("c.nav.menu")}</a>
              <LangSwitch className="!bg-transparent !text-current !border-current !rounded-[2px]" />
            </div>
          </header>

          <div className="grid content-start gap-2 pt-2 sm:pt-4" style={gutter}>
            <div className="flex items-baseline justify-between gap-4">
              <span className="text-[11px] sm:text-xs font-semibold uppercase tracking-[0.28em] opacity-70">
                {t("l.dayTitle")} · {t("l.openLate")}
              </span>
              <span ref={clockEl} className="num text-[clamp(28px,4.5vw,64px)] font-semibold leading-none tracking-tight">09:00</span>
            </div>
            <h1 className="font-display font-bold leading-[0.82] tracking-tight text-[clamp(68px,12.4vw,188px)]">
              <span key={n} className="word-in">{t(`l.s${n}` as DictKey)}</span>
            </h1>
            <p key={`b${n}`} className="word-in max-w-[34ch] text-base font-medium leading-snug sm:text-xl" style={{ animationDelay: "70ms" }}>
              {t(`l.s${n}b` as DictKey)}
            </p>
          </div>

          <div className="pointer-events-auto mt-auto pt-8 pb-[max(14px,env(safe-area-inset-bottom,0px))]" style={{ ...gutter, background: `linear-gradient(to top, ${NIGHT}ee 20%, ${NIGHT}88 58%, transparent)` , color: SAGE }}>
            <div className="mb-2 flex items-center justify-between gap-3">
              <span className="text-[11px] font-semibold uppercase tracking-[0.22em] opacity-80">
                {scene === 0 ? `↓ ${t("l.dragHint")}` : t(`l.t${n}` as DictKey)}
              </span>
              <span className="num text-[11px] tracking-[0.18em] opacity-70">0{n} / 06</span>
            </div>
            <div
              ref={track}
              role="slider"
              tabIndex={0}
              aria-label={t("l.dayTitle")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={0}
              aria-valuetext="09:00"
              className="relative h-9 cursor-grab touch-none active:cursor-grabbing"
              onPointerDown={(e) => {
                dragging.current = true;
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                scrub(e.clientX);
              }}
              onPointerMove={(e) => dragging.current && scrub(e.clientX)}
              onPointerUp={() => (dragging.current = false)}
              onPointerCancel={() => (dragging.current = false)}
              onKeyDown={(e) => {
                if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "Home" && e.key !== "End") return;
                e.preventDefault();
                if (e.key === "Home") return scrollTo(0.02, true);
                if (e.key === "End") return scrollTo(0.98, true);
                const fwd = (e.key === "ArrowRight") !== (dir === "rtl");
                scrollTo(Math.min(1, Math.max(0, (scene + (fwd ? 1 : -1)) / 6 + 0.02)), true);
              }}
            >
              <span className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2" style={{ background: `${SAGE}55` }} />
              <span ref={bar} className="absolute top-1/2 h-px -translate-y-1/2 start-0" style={{ width: 0, background: LAMP }} />
              {SCENES.map((k, i) => (
                <span key={k} aria-hidden className="absolute top-1/2 size-1.5 -translate-y-1/2 rounded-full" style={{ insetInlineStart: `calc(${(i / 6) * 100}% - 3px)`, background: i <= scene ? LAMP : `${SAGE}88` }} />
              ))}
              <span ref={knob} className="absolute top-1/2 size-3.5 -translate-y-1/2 rounded-full" style={{ insetInlineStart: "calc(0% - 7px)", background: LAMP, boxShadow: `0 0 0 5px ${LAMP}33` }} />
            </div>
            <div className="grid grid-cols-6 text-[10px] sm:text-xs font-semibold leading-tight">
              {SCENES.map((k, i) => (
                <button key={k} type="button" onClick={() => scrollTo(i / 6 + 0.02, true)} className={cx("py-1 text-center transition-opacity", i === scene ? "opacity-100" : "opacity-75 hover:opacity-100")}>
                  {t(`l.t${k}` as DictKey)}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- two ways in
function Doors() {
  const { t, lang } = useI18n();
  const doors = [
    { href: "/menu", k: "01", label: t("l.menu"), sub: t("l.scanLede") },
    { href: "/menu?tab=book", k: "02", label: t("l.book"), sub: t("l.roomsLede") },
  ];
  const arrow = lang === "ar" ? "←" : "→";
  return (
    <section className="grid md:grid-cols-2" style={{ background: NIGHT }}>
      {doors.map((d) => (
        <a
          key={d.href}
          href={d.href}
          className="dot-door group relative flex min-h-[70dvh] flex-col justify-between overflow-hidden border-t border-white/15 px-[max(22px,env(safe-area-inset-left))] py-10 sm:py-14 md:min-h-[100dvh] md:border-t-0 md:border-s md:first:border-s-0"
        >
          <span aria-hidden className="pointer-events-none absolute -bottom-[8%] end-[-4%] font-display text-[42vw] font-bold leading-none opacity-[0.07] transition-opacity duration-500 group-hover:opacity-[0.18] md:text-[18vw]">{d.k}</span>
          <span className="num text-xs font-semibold tracking-[0.32em] opacity-70">{d.k}</span>
          <span className="flex items-end justify-between gap-4">
            <span className="font-display text-[clamp(52px,6.4vw,108px)] font-bold leading-[0.86]">{d.label}</span>
            <span aria-hidden className="mb-2 shrink-0 text-3xl transition-transform duration-500 group-hover:translate-x-2 sm:text-4xl rtl:group-hover:-translate-x-2">{arrow}</span>
          </span>
          <span className="max-w-[34ch] text-base leading-relaxed opacity-80 group-hover:opacity-100 sm:text-lg">{d.sub}</span>
        </a>
      ))}
    </section>
  );
}

// ---------------------------------------------------------------- the plan, live
function Floor({ catalog }: { catalog: Catalog | null }) {
  const { t, n, money, lang } = useI18n();
  const places = catalog?.places ?? [];
  const rooms = places.filter((p) => p.kind === "room");
  const tables = places.filter((p) => p.kind === "table");
  const areas = places.filter((p) => p.kind === "area").map((p) => {
    const a = catalog?.areas?.find((x) => x.id === p.id);
    return { ...p, capacity: a?.capacity ?? null, occupied: a?.occupied ?? 0 };
  });
  const spots = [...rooms, ...areas];
  const [sel, setSel] = useState<string | null>(null);
  const spot = spots.find((r) => r.id === sel) ?? spots[0];
  const selArea = areas.find((a) => a.id === spot?.id);
  const zone = (label: string) => <span className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-55">{label}</span>;
  const dayName = (d: number) => new Intl.DateTimeFormat(lang === "ar" ? "ar-EG" : "en-GB", { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, 7 + d)));
  const modes = (catalog?.modes ?? []).filter((m) => modeFits(m, spot?.kind));

  return (
    <section id="workspace" className="scroll-mt-6" style={{ background: "#102826", color: SAGE }}>
      <div className="mx-auto grid max-w-7xl items-start gap-12 py-20 sm:py-28 lg:grid-cols-[1.35fr_0.9fr] lg:gap-16" style={gutter}>
        <div className="grid gap-7">
          <div className="grid gap-4">
            <p className="text-[11px] font-semibold uppercase tracking-[0.32em] opacity-55">{t("l.liveNow")}</p>
            <h2 className="font-display text-[clamp(56px,9vw,128px)] font-bold leading-[0.86]">{t("l.floorTitle")}</h2>
            <p className="max-w-[46ch] text-base leading-relaxed opacity-75 sm:text-lg">{t("l.floorLede")}</p>
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm font-semibold">
              <span className="inline-flex items-center gap-2"><span className="size-2 rounded-full" style={{ background: FREE }} />{t("common.free")}</span>
              <span className="inline-flex items-center gap-2"><span className="size-2 rounded-full" style={{ background: BUSY }} />{t("common.inUse")}</span>
            </div>
          </div>

          <div className="grid gap-6 border-t border-white/15 pt-6">
            {rooms.length || !catalog ? (
              <div className="grid gap-3">
                {zone(t("common.rooms"))}
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
                  {(rooms.length ? rooms : [null, null]).map((r, i) =>
                    r ? (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => setSel(r.id)}
                        aria-pressed={spot?.id === r.id}
                        className="grid min-h-28 content-between gap-3 border p-3 text-start transition-colors duration-300"
                        style={spot?.id === r.id
                          ? { background: LAMP, color: INK, borderColor: LAMP }
                          : { borderColor: r.busy ? `${BUSY}99` : `${SAGE}33`, background: "transparent" }}
                      >
                        <span className="font-display text-xl font-bold leading-tight sm:text-2xl">{n(r)}</span>
                        <span className="flex items-center gap-2 text-xs font-semibold sm:text-sm">
                          <span className="live-pulse size-2 rounded-full" style={{ background: r.busy ? BUSY : FREE }} />
                          {r.busy ? t("common.inUse") : t("common.free")}
                        </span>
                      </button>
                    ) : (
                      <span key={i} className="min-h-28 animate-pulse bg-white/5" />
                    ),
                  )}
                </div>
              </div>
            ) : null}

            {areas.length ? (
              <div className="grid gap-3">
                {zone(t("ar.title"))}
                <div className="grid gap-2 sm:grid-cols-2">
                  {areas.map((a) => {
                    const cap = a.capacity ?? Math.max(a.occupied, 1);
                    const free = Math.max(0, cap - a.occupied);
                    const on = spot?.id === a.id;
                    return (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => setSel(a.id)}
                        aria-pressed={on}
                        className="grid gap-3 border p-3 text-start transition-colors duration-300"
                        style={on ? { background: LAMP, color: INK, borderColor: LAMP } : { borderColor: free === 0 ? `${BUSY}99` : `${SAGE}33`, background: "transparent" }}
                      >
                        <span className="flex items-baseline justify-between gap-3">
                          <span className="font-display text-xl font-bold leading-tight sm:text-2xl">{n(a)}</span>
                          <span className="whitespace-nowrap text-xs font-semibold sm:text-sm" style={{ color: on ? INK : free === 0 ? BUSY : FREE }}>{free === 0 ? t("ar.full") : t("ar.seatsFree", { n: free })}</span>
                        </span>
                        <span className="flex flex-wrap gap-1.5" aria-hidden>
                          {Array.from({ length: Math.min(cap, 30) }).map((_, i) => (
                            <span key={i} className="size-2.5 rounded-full border" style={i < a.occupied ? { background: BUSY, borderColor: BUSY } : { borderColor: on ? `${INK}88` : `${FREE}aa` }} />
                          ))}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {tables.length ? (
              <div className="grid gap-3">
                {zone(t("l.tablesZone"))}
                <div className="flex flex-wrap gap-2">
                  {tables.slice(0, 16).map((tb) => (
                    <span key={tb.id} className="size-7 rounded-full border" title={n(tb)} style={{ borderColor: tb.busy ? BUSY : `${SAGE}44`, background: tb.busy ? "rgba(240,117,108,0.28)" : "transparent" }} />
                  ))}
                </div>
              </div>
            ) : null}

            <div className="grid h-9 place-items-center text-[11px] font-semibold uppercase tracking-[0.32em]" style={{ background: LAMP, color: INK }}>{t("l.counterZone")}</div>
          </div>
        </div>

        <div className="grid content-start gap-6 border-t border-white/20 pt-8 lg:sticky lg:top-8 lg:border-s lg:border-t-0 lg:ps-10 lg:pt-0">
          <span className="text-[11px] font-semibold uppercase tracking-[0.32em] opacity-55">{t("l.pickRoom")}</span>
          <div className="grid gap-2">
            <h3 key={spot?.id} className="word-in font-display text-5xl font-bold leading-[0.95] sm:text-6xl">{spot ? n(spot) : "…"}</h3>
            {selArea ? <span className="text-sm font-medium leading-relaxed opacity-80">{t("l.areaNote")}</span> : null}
          </div>
          <ul className="grid">
            {modes.map((m, i) => {
              const price = catalog ? money(rateFor(catalog.modes, catalog.mode_prices, spot?.id, m.id)) : "";
              return (
                <li key={m.id} className="grid grid-cols-[1fr_auto] items-baseline gap-4 border-t border-white/15 py-4">
                  <span className={cx("font-semibold", i === 0 ? "text-lg" : "text-base")}>{n(m)}</span>
                  <span className={cx("num font-bold whitespace-nowrap", i === 0 ? "text-4xl sm:text-5xl" : "text-xl")} style={{ color: i === 0 ? LAMP : SAGE }}>
                    {price}
                    <span className="ms-1 text-sm font-medium opacity-60">{t("common.perHour")}</span>
                  </span>
                </li>
              );
            })}
          </ul>
          {catalog?.happy_hours?.length ? (
            <div className="grid gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-55">{t("hh.title")}</span>
              <ul className="grid gap-1.5">
                {catalog.happy_hours.map((h) => (
                  <li key={h.id} className="flex flex-wrap items-baseline gap-x-3 text-sm">
                    <span className="num text-lg font-bold" style={{ color: LAMP }}>−{h.percent_off}%</span>
                    <span className="num font-semibold" dir="ltr">{h.start_time}–{h.end_time}</span>
                    <span className="opacity-75">{h.days.length === 7 ? t("hh.everyDay") : [6, 0, 1, 2, 3, 4, 5].filter((d) => h.days.includes(d)).map(dayName).join(" · ")}</span>
                    {n(h) ? <span className="opacity-75">· {n(h)}</span> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {catalog?.bundle_plans?.length ? (
            <div className="grid gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-55">{t("bu.title")}</span>
              <ul className="grid gap-1">
                {catalog.bundle_plans.map((b) => (
                  <li key={b.id} className="flex items-baseline justify-between gap-3 border-b border-white/10 py-2 text-sm font-semibold">
                    <span>{n(b)}</span>
                    <span className="num">{money(b.price)}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {selArea ? (
            <a href={VENUE.mapUrl} target="_blank" rel="noreferrer" className="dot-lamp inline-flex h-14 items-center justify-center px-7 text-lg font-bold" style={{ background: LAMP, color: INK }}>
              {t("l.walkIn")}
            </a>
          ) : (
            <a href="/menu?tab=book" className="dot-lamp inline-flex h-14 items-center justify-center px-7 text-lg font-bold" style={{ background: LAMP, color: INK }}>
              {t("l.bookThis")}
            </a>
          )}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- order from the table
function Board({ catalog, menuQr }: { catalog: Catalog | null; menuQr?: string }) {
  const { t, n, money } = useI18n();
  const items = (catalog?.items ?? []).filter((i) => i.available).slice(0, 10);
  const lines = t("l.scanTitle").split(/(?<=\.)\s+/);
  return (
    <section className="dot-paper" style={{ background: PAPER, color: INK }}>
      <div className="mx-auto grid max-w-7xl items-start gap-12 py-20 sm:py-28 lg:grid-cols-[0.9fr_1.1fr] lg:gap-20" style={gutter}>
        <div className="grid content-start gap-8">
          <h2 className="font-display text-[clamp(52px,7.5vw,108px)] font-bold leading-[0.86]">
            {lines.map((line) => (
              <span key={line} className="block">{line}</span>
            ))}
          </h2>
          <p className="max-w-[36ch] text-lg leading-relaxed opacity-80">{t("l.scanLede")}</p>
          <ScanTile svg={menuQr} />
        </div>
        <div>
          <div className="mb-2 flex items-baseline justify-between gap-4 border-t-[8px] pt-4" style={{ borderColor: LAMP }}>
            <h3 className="font-display text-3xl font-bold sm:text-4xl">{t("l.boardTitle")}</h3>
            <a href="/menu" className="text-sm font-semibold underline decoration-[#d9a21b] decoration-2 underline-offset-4">{t("l.fullMenu")}</a>
          </div>
          <ul>
            {(items.length ? items : Array.from({ length: 8 }, () => null)).map((it, i) =>
              it ? (
                <li key={it.id} className="grid grid-cols-[1fr_auto] items-baseline gap-4 border-b border-[#173a39]/15 py-3.5">
                  <span className="text-lg font-semibold">{n(it)}</span>
                  <span className="num text-lg font-bold">{money(it.price)}</span>
                </li>
              ) : (
                <li key={i} className="my-2 h-10 animate-pulse bg-[#173a39]/5" />
              ),
            )}
          </ul>
        </div>
      </div>
    </section>
  );
}

function ScanTile({ svg }: { svg?: string }) {
  const { t } = useI18n();
  if (!svg) return null;
  return (
    <a href="/menu" className="grid w-52 gap-2 justify-self-start p-3 transition-transform duration-300 hover:-translate-y-1 sm:w-60" style={{ background: SAGE, boxShadow: `12px 12px 0 ${INK}` }}>
      <span className="block leading-[0]" dangerouslySetInnerHTML={{ __html: svg.replace("<svg ", '<svg width="100%" height="100%" ') }} />
      <span className="text-center text-sm font-semibold" style={{ color: INK }}>{t("l.scanMenu")}</span>
    </a>
  );
}

// ---------------------------------------------------------------- what's coming up
function Events({ catalog }: { catalog: Catalog | null }) {
  const { t, lang, money, time } = useI18n();
  const list = (catalog?.events ?? []).slice(0, 3);
  if (!list.length) return null;
  const day = (iso: string) => new Intl.DateTimeFormat(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Africa/Cairo" }).format(new Date(iso));
  return (
    <section style={{ background: NIGHT, color: SAGE }}>
      <div className="mx-auto grid max-w-6xl gap-8 py-20 sm:py-28" style={gutter}>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <h2 className="font-display text-[clamp(48px,8vw,112px)] font-bold leading-[0.86]">{t("l.eventsTitle")}</h2>
          <a href="/events" className="text-sm font-semibold underline decoration-[#d9a21b] decoration-2 underline-offset-4">{t("l.allEvents")}</a>
        </div>
        <ol className="border-b border-white/15">
          {list.map((e) => (
            <li key={e.id} className="border-t border-white/15">
              <a href={`/events#${e.id}`} className="group grid gap-2 py-6 sm:grid-cols-[11rem_1fr_auto] sm:items-baseline sm:gap-8">
                <span className="num text-sm font-semibold" style={{ color: LAMP }}>{day(e.starts_at)} · {time(e.starts_at)}</span>
                <span className="grid gap-1">
                  <span className="font-display text-3xl font-bold leading-tight transition-colors duration-300 group-hover:text-[#d9a21b] sm:text-4xl">{lang === "ar" ? e.title_ar : e.title_en}</span>
                  {e.seats_left != null ? <span className="text-sm opacity-70">{e.seats_left > 0 ? t("ev.seatsLeft", { n: e.seats_left }) : t("ev.full")}</span> : null}
                </span>
                <span className="num text-lg font-semibold">{e.price > 0 ? money(e.price) : t("ev.free")}</span>
              </a>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- come by
function Call() {
  const { t } = useI18n();
  return (
    <section className="relative overflow-hidden" style={{ background: NIGHT, color: SAGE }}>
      <svg aria-hidden viewBox="0 0 100 100" className="pointer-events-none absolute -bottom-[22%] end-[-12%] w-[78vw] max-w-[860px] opacity-[0.14]">
        <circle cx="50" cy="50" r="38" fill="none" stroke={LAMP} strokeWidth="7" />
        <circle cx="50" cy="50" r="14" fill={LAMP} />
      </svg>
      <div className="relative mx-auto grid max-w-7xl gap-8 pt-24 pb-8" style={gutter}>
        <span className="text-[11px] font-semibold uppercase tracking-[0.32em] opacity-60">{t("l.visitTitle")} · {t("l.openLate")}</span>
        <a href={`tel:${VENUE.phone}`} className="num justify-self-start text-[clamp(34px,7.2vw,108px)] font-bold leading-[0.86] tracking-tight whitespace-nowrap transition-colors duration-300 hover:text-[#d9a21b]" dir="ltr">
          {VENUE.phoneDisplay}
        </a>
        <p className="max-w-[36ch] text-lg leading-relaxed opacity-75">{t("l.visitLede")}</p>
        <div className="flex flex-wrap gap-3">
          <a href={`tel:${VENUE.phone}`} className="dot-lamp inline-flex h-14 items-center px-7 text-lg font-bold" style={{ background: LAMP, color: INK }}>{t("l.call")}</a>
          <a href={VENUE.mapUrl} target="_blank" rel="noreferrer" className="inline-flex h-14 items-center border border-current px-7 text-lg font-bold">{t("l.directions")}</a>
          <a href="/events" className="inline-flex h-14 items-center border border-white/35 px-7 text-lg font-bold">{t("ev.title")}</a>
        </div>
        <div className="mt-16 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t border-white/15 pt-6 text-sm" style={{ paddingBottom: "max(8px, env(safe-area-inset-bottom, 0px))" }}>
          <span className="flex items-center gap-3 opacity-70"><Logo ink={SAGE} className="h-6" /> dotcowork.space</span>
          <a href="/staff" className="text-xs opacity-45 underline underline-offset-4 hover:opacity-90">{t("l.staff")}</a>
        </div>
      </div>
    </section>
  );
}
