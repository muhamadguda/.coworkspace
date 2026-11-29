"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { rpc } from "@/lib/supabase";
import type { Catalog } from "@/lib/types";
import type { DictKey } from "@/lib/dict";
import { LangSwitch, Logo, cx } from "@/components/ui";
import { VENUE } from "./config";
import { SampleEvents } from "./SampleEvents";

// Photographic stand-ins. None of these were shot at dots. Credits stay on the picture.
const U = "https://upload.wikimedia.org/wikipedia/commons/thumb";
const WIKI = "https://commons.wikimedia.org/wiki/File:";
const FRAMES = [
  {
    n: 1,
    title: "l.s1",
    body: "l.s1b",
    when: "l.t1",
    img: `${U}/d/df/Manual_drip_%28pour-over%29_coffee.jpg/960px-Manual_drip_%28pour-over%29_coffee.jpg`,
    alt: ["قهوة بتنزل في كنكة زجاج.", "Coffee dripping through a pour-over into a glass carafe."],
    by: "Kim Sanso",
    lic: "CC0",
    page: `${WIKI}Manual_drip_(pour-over)_coffee.jpg`,
  },
  {
    n: 2,
    title: "l.s2",
    body: "l.s2b",
    when: "l.t2",
    img: `${U}/d/d3/Conference_room_of_hatena_inc.jpg/960px-Conference_room_of_hatena_inc.jpg`,
    alt: ["أوضة اجتماعات وفيها ترابيزة.", "A meeting room with a long table."],
    by: "Yusuke Kawasaki",
    lic: "CC BY 2.0",
    page: `${WIKI}Conference_room_of_hatena_inc.jpg`,
  },
  {
    n: 3,
    title: "l.s3",
    body: "l.s3b",
    when: "l.t3",
    img: `${U}/6/67/Busy_people_at_a_coffee_shop_%28Unsplash%29.jpg/960px-Busy_people_at_a_coffee_shop_%28Unsplash%29.jpg`,
    alt: ["ناس قاعدة في كافيه.", "People sitting in a coffee shop."],
    by: "Tim Gouw",
    lic: "CC0",
    page: `${WIKI}Busy_people_at_a_coffee_shop_(Unsplash).jpg`,
  },
  {
    n: 4,
    title: "l.s4",
    body: "l.s4b",
    when: "l.t4",
    img: `${U}/5/52/Nukata_Center_training_room_ac.jpg/960px-Nukata_Center_training_room_ac.jpg`,
    alt: ["قاعة فيها كراسي وبورد.", "A room of chairs facing a board."],
    by: "Asturio Cantabrio",
    lic: "CC BY-SA 4.0",
    page: `${WIKI}Nukata_Center_training_room_ac.jpg`,
  },
  {
    n: 5,
    title: "l.s5",
    body: "l.s5b",
    when: "l.t5",
    img: `${U}/9/93/Working_Late_%28Unsplash%29.jpg/960px-Working_Late_%28Unsplash%29.jpg`,
    alt: ["شخص قاعد في الضلمة بالليل.", "Someone sitting in a dark room at night."],
    by: "Muhammad Raufan Yusup",
    lic: "CC0",
    page: `${WIKI}Working_Late_(Unsplash).jpg`,
  },
  {
    n: 6,
    title: "l.s6",
    body: "l.s6b",
    when: "l.t6",
    img: `${U}/8/82/Art_Studio_of_Bruce_Black.jpg/960px-Art_Studio_of_Bruce_Black.jpg`,
    alt: ["ركن رسم فيه ألوان وورق.", "A painting corner with paper and colour."],
    by: "Bruce Black",
    lic: "CC BY-SA 4.0",
    page: `${WIKI}Art_Studio_of_Bruce_Black.jpg`,
  },
] as const;

const CUP = `${U}/6/66/Aromas_Latte_art%2C_Noosa_Heads%2C_Queensland.jpg/960px-Aromas_Latte_art%2C_Noosa_Heads%2C_Queensland.jpg`;
const CUP_PAGE = `${WIKI}Aromas_Latte_art,_Noosa_Heads,_Queensland.jpg`;

const ESPRESSO = "#140e0b";
const CREAM = "#f3ece3";
const INK = "#1c120c";
const LAMP = "#e2a23a";
const CLAY = "#c4622d";

const OFFERS = [
  { id: "sp-work", name: "l.spWork", body: "l.spWorkB" },
  { id: "sp-lecture", name: "l.spLecture", body: "l.spLectureB" },
  { id: "sp-meeting", name: "l.spMeeting", body: "l.spMeetingB" },
] as const;

const gutter = { paddingInline: "max(20px, env(safe-area-inset-left, 0px))" } as const;

type FrameKey = (typeof FRAMES)[number]["title"];

export function Landing({ menuQr }: { menuQr?: string }) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [scene, setScene] = useState(0);
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    if (q.has("t") || q.has("tab")) {
      location.replace(`/menu${location.search}`);
      return;
    }
    rpc<Catalog>("public_catalog2").then(setCatalog).catch(() => {});
  }, []);

  return (
    <div className="day-page font-poster" style={{ background: ESPRESSO, color: CREAM, overflowX: "clip" }}>
      <a href="#spaces" className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:start-3 focus:z-[80] focus:bg-[#e2a23a] focus:px-4 focus:py-2 focus:font-bold focus:text-[#1c120c]">{t("l.skip")}</a>
      <Nav />
      <Story scene={scene} setScene={setScene} />
      <Strip />
      <Floor catalog={catalog} />
      <Board menuQr={menuQr} />
      <SampleEvents />
      <Events catalog={catalog} />
      <Call />
    </div>
  );
}

function Nav() {
  const { t, lang } = useI18n();
  const [clock, setClock] = useState("");
  useEffect(() => {
    const locale = lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB";
    const fmt = new Intl.DateTimeFormat(locale, { timeZone: "Africa/Cairo", hour: "numeric", minute: "2-digit" });
    const tick = () => setClock(fmt.format(new Date()));
    tick();
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, [lang]);
  return (
    <header className="fixed inset-x-0 top-0 z-40 border-b border-white/10" style={{ background: "rgba(20,14,11,0.92)", backdropFilter: "blur(10px)", paddingTop: "env(safe-area-inset-top, 0px)" }}>
      <div className="mx-auto flex max-w-7xl items-center gap-3 px-4 py-2.5 sm:px-6">
        <a href="#top" className="shrink-0" aria-label="dots"><Logo ink={CREAM} className="h-8" /></a>
        <nav className="ms-2 hidden items-center gap-4 text-sm font-semibold md:flex">
          <a href="/menu" className="opacity-80 hover:opacity-100">{t("c.nav.menu")}</a>
          <a href="/events" className="opacity-80 hover:opacity-100">{t("ev.title")}</a>
          <a href="#spaces" className="opacity-80 hover:opacity-100">{t("l.spacesZone")}</a>
        </nav>
        <div className="ms-auto flex items-center gap-2 sm:gap-3">
          <a href={CUP_PAGE} target="_blank" rel="noreferrer" className="relative hidden size-9 overflow-hidden rounded-full border border-white/30 sm:block" title="Kgbo · CC BY-SA 4.0">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={CUP} alt="" width={36} height={36} className="size-full object-cover" />
          </a>
          <span className="hidden items-center gap-2 text-xs font-semibold sm:inline-flex">
            <span className="live-pulse size-1.5 rounded-full" style={{ background: LAMP }} />
            <span className="num">{clock}</span>
            <span className="opacity-70">{t("l.openLate")}</span>
          </span>
          <span className="num text-xs font-semibold sm:hidden">{clock}</span>
          <a href="/menu?tab=book" className="inline-flex h-9 items-center px-3 text-sm font-bold sm:h-10 sm:px-4" style={{ background: LAMP, color: INK }}>{t("l.book")}</a>
          <LangSwitch className="!h-9 !rounded-[2px] !border-white/30 !bg-transparent !text-current" />
        </div>
      </div>
    </header>
  );
}

function Story({ scene, setScene }: { scene: number; setScene: (n: number) => void }) {
  const { t, dir, lang } = useI18n();
  const section = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const dragging = useRef(false);

  useEffect(() => {
    let raf = 0;
    const read = () => {
      raf = 0;
      const el = section.current;
      if (!el || getComputedStyle(el).display === "none") return;
      const span = el.offsetHeight - window.innerHeight;
      const q = Math.min(1, Math.max(0, -el.getBoundingClientRect().top / Math.max(1, span)));
      const next = Math.min(FRAMES.length - 1, Math.floor(q * FRAMES.length));
      if (bar.current) bar.current.style.width = `${q * 100}%`;
      track.current?.setAttribute("aria-valuenow", String(Math.round(q * 100)));
      track.current?.setAttribute("aria-valuetext", t(FRAMES[next].when));
      setScene(next);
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
  }, [setScene, t]);

  const jump = useCallback((q: number, smooth: boolean) => {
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
    jump(q, false);
  };

  const frame = FRAMES[scene];
  const say = (key: FrameKey | (typeof FRAMES)[number]["body"] | (typeof FRAMES)[number]["when"]) => t(key as DictKey);

  return (
    <>
      <section ref={section} id="top" className="relative h-[460vh] motion-reduce:hidden" aria-label={t("l.dayTitle")}>
        <div className="sticky top-0 flex h-dvh flex-col pt-16" style={{ background: ESPRESSO }}>
          <div className="grid min-h-0 flex-1 items-end gap-5 px-5 pb-1 sm:px-8 md:grid-cols-[1.05fr_0.95fr] md:items-center">
            <div className="grid content-end gap-3 md:content-center md:pb-10">
              <p className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-70">
                <span className="num">{String(frame.n).padStart(2, "0")}</span>
                <span className="mx-2 opacity-40">/</span>
                {say(frame.when)}
                <span className="mx-2 opacity-40">·</span>
                {t("l.dayTitle")}
              </p>
              <h1 className="font-poster text-[clamp(56px,9vw,120px)] font-black leading-[0.92] tracking-tight">
                <span key={frame.n} className="word-in">{say(frame.title)}</span>
              </h1>
              <p key={`b${frame.n}`} className="font-script word-in max-w-[30ch] text-xl leading-snug sm:text-2xl" style={{ color: LAMP, animationDelay: "70ms" }}>
                {say(frame.body)}
              </p>
            </div>
            <figure className="relative mx-auto aspect-[4/5] w-full max-h-[42vh] max-w-[520px] overflow-hidden md:max-h-[64vh]">
              {FRAMES.map((f, i) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={f.n}
                  src={f.img}
                  alt={i === scene ? f.alt[lang === "ar" ? 0 : 1] : ""}
                  width={960}
                  height={1280}
                  decoding="async"
                  loading={i < 2 ? "eager" : "lazy"}
                  fetchPriority={i === 0 ? "high" : "low"}
                  referrerPolicy="no-referrer"
                  className="absolute inset-0 size-full object-cover transition-opacity duration-700 motion-reduce:transition-none"
                  style={{ opacity: i === scene ? 1 : 0 }}
                />
              ))}
              <figcaption className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent p-3 text-[10px]" dir="ltr">
                <a href={frame.page} target="_blank" rel="noreferrer" className="opacity-80 hover:opacity-100">Photo: {frame.by} · {frame.lic}</a>
              </figcaption>
            </figure>
          </div>
          <div className="px-5 pt-2 sm:px-8" style={{ paddingBottom: "max(10px, env(safe-area-inset-bottom))" }}>
            <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.22em] opacity-60">{scene === 0 ? t("l.dragHint") : say(frame.when)}</p>
            <div
              ref={track}
              role="slider"
              tabIndex={0}
              aria-label={t("l.dayTitle")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round((scene / Math.max(1, FRAMES.length - 1)) * 100)}
              aria-valuetext={say(frame.when)}
              className="relative h-8 cursor-grab touch-none active:cursor-grabbing"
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
                if (e.key === "Home") return jump(0.02, true);
                if (e.key === "End") return jump(0.98, true);
                const fwd = (e.key === "ArrowRight") !== (dir === "rtl");
                const next = Math.min(FRAMES.length - 1, Math.max(0, scene + (fwd ? 1 : -1)));
                jump((next + 0.12) / FRAMES.length, true);
              }}
            >
              <span className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-white/30" />
              <span ref={bar} className="absolute start-0 top-1/2 h-px w-0 -translate-y-1/2" style={{ background: LAMP }} />
            </div>
            <div className="grid grid-cols-6 text-[10px] font-semibold leading-tight sm:text-xs">
              {FRAMES.map((f, i) => (
                <button key={f.n} type="button" onClick={() => jump((i + 0.12) / FRAMES.length, true)} className={cx("py-1 text-center", i === scene ? "text-[#e2a23a]" : "opacity-60 hover:opacity-100")}>
                  {say(f.when)}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <div className="hidden pt-16 motion-reduce:block">
        {FRAMES.map((f) => (
          <section key={f.n} className="grid items-center gap-6 px-5 py-12 sm:px-8 md:grid-cols-2" aria-label={say(f.when)}>
            <div className="grid gap-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-70"><span className="num">{String(f.n).padStart(2, "0")}</span> · {say(f.when)}</p>
              <h2 className="font-poster text-[clamp(52px,9vw,108px)] font-black leading-[0.86]">{say(f.title)}</h2>
              <p className="font-script max-w-[32ch] text-xl" style={{ color: LAMP }}>{say(f.body)}</p>
            </div>
            <figure className="relative aspect-[4/5] overflow-hidden">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={f.img} alt={f.alt[lang === "ar" ? 0 : 1]} width={960} height={1280} loading="lazy" decoding="async" referrerPolicy="no-referrer" className="size-full object-cover" />
              <figcaption className="absolute inset-x-0 bottom-0 bg-black/60 p-2 text-[10px]" dir="ltr">
                <a href={f.page} target="_blank" rel="noreferrer">Photo: {f.by} · {f.lic}</a>
              </figcaption>
            </figure>
          </section>
        ))}
      </div>
    </>
  );
}

function Strip() {
  const { t } = useI18n();
  const words = FRAMES.map((f) => t(f.title));
  const row = [...words, ...words];
  return (
    <div className="overflow-hidden border-y border-white/10 py-3" style={{ background: CLAY, color: CREAM }} aria-hidden>
      <div className="marquee flex w-max gap-8 text-sm font-black uppercase tracking-[0.2em]">
        {row.map((w, i) => (
          <span key={i} className="flex items-center gap-8">{w}<span style={{ color: LAMP }}>◆</span></span>
        ))}
      </div>
    </div>
  );
}

function Floor({ catalog }: { catalog: Catalog | null }) {
  const { t, n, lang } = useI18n();
  const places = catalog?.places ?? [];
  const tables = places.filter((p) => p.kind === "table");
  const areas = places.filter((p) => p.kind === "area").map((p) => {
    const a = catalog?.areas?.find((x) => x.id === p.id);
    return { ...p, capacity: a?.capacity ?? null, occupied: a?.occupied ?? 0 };
  });
  const [sel, setSel] = useState<string>(OFFERS[0].id);
  const offer = OFFERS.find((o) => o.id === sel);
  const selArea = offer ? undefined : areas.find((a) => a.id === sel);
  const title = offer ? t(offer.name) : selArea ? n(selArea) : "…";
  const dayName = (d: number) => new Intl.DateTimeFormat(lang === "ar" ? "ar-EG" : "en-GB", { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, 7 + d)));
  const FREE = "#1f7a4b";
  const BUSY = "#b3372f";

  return (
    <section id="spaces" className="scroll-mt-20" style={{ background: CREAM, color: INK }}>
      <div className="mx-auto grid max-w-7xl items-start gap-12 py-20 sm:py-28 lg:grid-cols-[1.15fr_0.85fr]" style={gutter}>
        <div className="grid gap-8">
          <div className="grid gap-3">
            <p className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-55">{t("l.liveNow")}</p>
            <h2 className="font-poster text-[clamp(48px,8vw,108px)] font-black leading-[0.86]">{t("l.floorTitle")}</h2>
            <p className="max-w-[46ch] text-lg leading-relaxed opacity-80">{t("l.floorLede")}</p>
          </div>
          <div className="grid gap-3">
            <p className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-50">{t("l.spacesZone")}</p>
            <div className="grid gap-2 sm:grid-cols-3">
              {OFFERS.map((o) => {
                const on = sel === o.id;
                return (
                  <button key={o.id} type="button" onClick={() => setSel(o.id)} aria-pressed={on} className="grid min-h-28 content-between gap-3 border p-4 text-start" style={on ? { background: INK, color: CREAM, borderColor: INK } : { borderColor: "rgba(28,18,12,0.22)" }}>
                    <span className="font-poster text-2xl font-black leading-tight">{t(o.name)}</span>
                    <span className="text-sm leading-snug opacity-80">{t(o.body)}</span>
                  </button>
                );
              })}
            </div>
          </div>
          {areas.length ? (
            <div className="grid gap-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-50">{t("ar.title")}</p>
              <div className="grid gap-2 sm:grid-cols-2">
                {areas.map((a) => {
                  const cap = a.capacity ?? Math.max(a.occupied, 1);
                  const free = Math.max(0, cap - a.occupied);
                  const on = sel === a.id;
                  return (
                    <button key={a.id} type="button" onClick={() => setSel(a.id)} aria-pressed={on} className="grid gap-3 border p-4 text-start" style={on ? { background: INK, color: CREAM, borderColor: INK } : { borderColor: "rgba(28,18,12,0.22)" }}>
                      <span className="flex items-baseline justify-between gap-3">
                        <span className="font-poster text-2xl font-black">{n(a)}</span>
                        <span className="text-sm font-semibold" style={{ color: on ? CREAM : free === 0 ? BUSY : FREE }}>{free === 0 ? t("ar.full") : t("ar.seatsFree", { n: free })}</span>
                      </span>
                      <span className="flex flex-wrap gap-1.5" aria-hidden>
                        {Array.from({ length: Math.min(cap, 24) }).map((_, i) => (
                          <span key={i} className="size-2.5 rounded-full border" style={i < a.occupied ? { background: BUSY, borderColor: BUSY } : { borderColor: on ? CREAM : FREE }} />
                        ))}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
          {tables.length ? (
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-50">{t("l.tablesZone")}</span>
              {tables.slice(0, 16).map((tb) => (
                <span key={tb.id} title={n(tb)} className="size-7 rounded-full border" style={{ borderColor: tb.busy ? BUSY : "rgba(28,18,12,0.35)", background: tb.busy ? "rgba(179,55,47,0.25)" : "transparent" }} />
              ))}
            </div>
          ) : null}
          <div className="grid h-10 place-items-center text-[11px] font-black uppercase tracking-[0.32em]" style={{ background: LAMP, color: INK }}>{t("l.counterZone")}</div>
        </div>
        <div className="grid content-start gap-5 lg:sticky lg:top-24">
          <p className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-50">{t("l.pickRoom")}</p>
          <h3 key={sel} className="word-in font-poster text-5xl font-black leading-[0.9] sm:text-6xl">{title}</h3>
          <p className="max-w-[36ch] text-lg leading-relaxed">{offer ? `${t(offer.body)} ${t("l.spNote")}` : t("l.areaNote")}</p>
          {catalog?.happy_hours?.length ? (
            <ul className="grid gap-1 text-sm">
              <li className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-50">{t("hh.title")}</li>
              {catalog.happy_hours.map((h) => (
                <li key={h.id} className="flex flex-wrap gap-x-3">
                  <span className="num font-bold" style={{ color: CLAY }}>−{h.percent_off}%</span>
                  <span className="num" dir="ltr">{h.start_time}–{h.end_time}</span>
                  <span className="opacity-70">{h.days.length === 7 ? t("hh.everyDay") : [6, 0, 1, 2, 3, 4, 5].filter((d) => h.days.includes(d)).map(dayName).join(" · ")}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {catalog?.bundle_plans?.length ? (
            <ul className="flex flex-wrap gap-2">
              {catalog.bundle_plans.map((b) => (
                <li key={b.id} className="border px-3 py-2 text-sm font-semibold" style={{ borderColor: INK }}>{n(b)}</li>
              ))}
            </ul>
          ) : null}
          {selArea ? (
            <a href={VENUE.mapUrl} target="_blank" rel="noreferrer" className="inline-flex h-14 items-center justify-center px-7 text-lg font-bold" style={{ background: INK, color: CREAM }}>{t("l.walkIn")}</a>
          ) : (
            <a href="/menu?tab=book" className="inline-flex h-14 items-center justify-center px-7 text-lg font-bold" style={{ background: INK, color: CREAM }}>{t("l.book")}</a>
          )}
        </div>
      </div>
    </section>
  );
}

function Board({ menuQr }: { menuQr?: string }) {
  const { t } = useI18n();
  const lines = t("l.scanTitle").split(/(?<=\.)\s+/);
  return (
    <section style={{ background: ESPRESSO, color: CREAM }}>
      <div className="mx-auto grid max-w-7xl items-center gap-12 py-20 sm:py-28 md:grid-cols-[1.2fr_auto]" style={gutter}>
        <div className="grid gap-6">
          <h2 className="font-poster text-[clamp(52px,8vw,112px)] font-black leading-[0.84]">
            {lines.map((line) => <span key={line} className="block">{line}</span>)}
          </h2>
          <p className="max-w-[36ch] text-lg leading-relaxed opacity-80">{t("l.scanLede")}</p>
          <a href="/menu" className="justify-self-start text-base font-bold underline decoration-[#e2a23a] decoration-2 underline-offset-4">{t("l.fullMenu")}</a>
        </div>
        <ScanTile svg={menuQr} />
      </div>
    </section>
  );
}

function ScanTile({ svg }: { svg?: string }) {
  const { t } = useI18n();
  if (!svg) return null;
  return (
    <a href="/menu" className="grid w-52 justify-self-start gap-2 p-3 sm:w-60" style={{ background: CREAM, color: INK, boxShadow: "14px 14px 0 #c4622d" }}>
      <span className="block leading-[0]" dangerouslySetInnerHTML={{ __html: svg.replace("<svg ", '<svg width="100%" height="100%" ') }} />
      <span className="text-center text-sm font-bold">{t("l.scanMenu")}</span>
    </a>
  );
}

function Events({ catalog }: { catalog: Catalog | null }) {
  const { t, lang, time } = useI18n();
  const list = (catalog?.events ?? []).slice(0, 3);
  if (!list.length) return null;
  const day = (iso: string) => new Intl.DateTimeFormat(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Africa/Cairo" }).format(new Date(iso));
  return (
    <section style={{ background: "#1c1410", color: CREAM }}>
      <div className="mx-auto grid max-w-5xl gap-8 py-16" style={gutter}>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <h2 className="font-poster text-[clamp(40px,6vw,80px)] font-black leading-[0.88]">{t("l.eventsTitle")}</h2>
          <a href="/events" className="text-sm font-bold underline decoration-[#e2a23a] underline-offset-4">{t("l.allEvents")}</a>
        </div>
        <ol className="border-b border-white/15">
          {list.map((e) => (
            <li key={e.id} className="border-t border-white/15">
              <a href={`/events#${e.id}`} className="grid gap-2 py-5 sm:grid-cols-[10rem_1fr_auto] sm:items-baseline">
                <span className="num text-sm font-semibold" style={{ color: LAMP }}>{day(e.starts_at)} · {time(e.starts_at)}</span>
                <span className="font-poster text-2xl font-black sm:text-3xl">{lang === "ar" ? e.title_ar : e.title_en}</span>
                <span className="text-sm font-semibold">
                  {e.price > 0 ? null : t("ev.free")}
                  {e.seats_left != null ? <span className="ms-3 opacity-70">{e.seats_left > 0 ? t("ev.seatsLeft", { n: e.seats_left }) : t("ev.full")}</span> : null}
                </span>
              </a>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function Call() {
  const { t } = useI18n();
  return (
    <section style={{ background: ESPRESSO, color: CREAM }}>
      <div className="mx-auto grid max-w-7xl gap-8 pb-10 pt-6" style={gutter}>
        <p className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-60">{t("l.visitTitle")} · {t("l.openLate")}</p>
        <a href={`tel:${VENUE.phone}`} className="num justify-self-start text-[clamp(34px,7vw,100px)] font-black leading-[0.86] tracking-tight whitespace-nowrap hover:text-[#e2a23a]" dir="ltr">{VENUE.phoneDisplay}</a>
        <p className="max-w-[36ch] text-lg opacity-75">{t("l.visitLede")}</p>
        <div className="flex flex-wrap gap-3">
          <a href={`tel:${VENUE.phone}`} className="inline-flex h-14 items-center px-7 text-lg font-bold" style={{ background: LAMP, color: INK }}>{t("l.call")}</a>
          <a href={VENUE.mapUrl} target="_blank" rel="noreferrer" className="inline-flex h-14 items-center border border-current px-7 text-lg font-bold">{t("l.directions")}</a>
          <a href="/events" className="inline-flex h-14 items-center border border-white/30 px-7 text-lg font-bold">{t("ev.title")}</a>
        </div>
        <div className="mt-12 flex flex-wrap items-center justify-between gap-4 border-t border-white/15 pt-6 text-sm" style={{ paddingBottom: "max(8px, env(safe-area-inset-bottom))" }}>
          <span className="flex items-center gap-3 opacity-80"><Logo ink={CREAM} className="h-6" /> dotswork.space</span>
          <span className="flex items-center gap-4">
            <a href="/privacy" className="text-xs opacity-70 underline underline-offset-4">{t("l.privacy")}</a>
            <a href="/staff" className="text-xs opacity-50 underline underline-offset-4 hover:opacity-90">{t("l.staff")}</a>
          </span>
        </div>
      </div>
    </section>
  );
}
