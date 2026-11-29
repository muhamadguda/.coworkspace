"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { EventsNotify } from "@/components/EventsNotify";

// The kind of nights dot hosts. Photos are free-licensed from Wikimedia Commons; each card
// credits its photographer and license (CC BY / BY-SA need it; public domain gets it anyway).
const W = "https://upload.wikimedia.org/wikipedia/commons/thumb";
const C = "https://commons.wikimedia.org/wiki/File:";
const NIGHTS = [
  { ar: "ليلة باربكيو", en: "Barbecue night", whenAr: "كل جمعة · 7 م", whenEn: "Fridays · 7 PM", img: `${W}/a/af/02015_Grillen_auf_offenem_Feuer.jpg/960px-02015_Grillen_auf_offenem_Feuer.jpg`, by: "Silar", lic: "CC BY-SA 4.0", page: `${C}02015_Grillen_auf_offenem_Feuer.jpg` },
  { ar: "جام سيشن", en: "Jam session", whenAr: "كل أربع · 9 م", whenEn: "Wednesdays · 9 PM", img: `${W}/1/16/Jazz_jam_session_at_Jazz_Up_Music_Camp_2021%2C_27_September_2021.jpg/960px-Jazz_jam_session_at_Jazz_Up_Music_Camp_2021%2C_27_September_2021.jpg`, by: "FingerWiki", lic: "CC BY 4.0", page: `${C}Jazz_jam_session_at_Jazz_Up_Music_Camp_2021,_27_September_2021.jpg` },
  { ar: "معرض فني", en: "Art exhibit", whenAr: "افتتاح كل شهر", whenEn: "A new opening every month", img: `${W}/9/90/Dani_Dodge_Exhibition_at_Black_Rock_Art_Gallery_%2854378560175%29.jpg/960px-Dani_Dodge_Exhibition_at_Black_Rock_Art_Gallery_%2854378560175%29.jpg`, by: "Joshua Tree National Park", lic: "Public domain", page: `${C}Dani_Dodge_Exhibition_at_Black_Rock_Art_Gallery_(54378560175).jpg` },
  { ar: "ليلة ألعاب بورد", en: "Board game night", whenAr: "كل تلات · 8 م", whenEn: "Tuesdays · 8 PM", img: `${W}/e/ee/Family_playing_a_board_game.jpg/960px-Family_playing_a_board_game.jpg`, by: "Bill Branson", lic: "Public domain", page: `${C}Family_playing_a_board_game.jpg` },
  { ar: "بطولة بلايستيشن", en: "PlayStation tournament", whenAr: "آخر خميس في الشهر", whenEn: "Last Thursday of the month", img: `${W}/9/96/InclusiveGameLab_Person-with-PS5-Controller_02_CC-BY-SA.jpg/960px-InclusiveGameLab_Person-with-PS5-Controller_02_CC-BY-SA.jpg`, by: "InclusiveGameLab", lic: "CC BY-SA 4.0", page: `${C}InclusiveGameLab_Person-with-PS5-Controller_02_CC-BY-SA.jpg` },
  { ar: "نادي الشطرنج", en: "Chess club", whenAr: "كل سبت · 6 م", whenEn: "Saturdays · 6 PM", img: `${W}/5/57/Paris_-_Playing_chess_at_the_Jardins_du_Luxembourg_-_2966.jpg/960px-Paris_-_Playing_chess_at_the_Jardins_du_Luxembourg_-_2966.jpg`, by: "Jorge Royan", lic: "CC BY-SA 3.0", page: `${C}Paris_-_Playing_chess_at_the_Jardins_du_Luxembourg_-_2966.jpg` },
  { ar: "ليلة مسابقات", en: "Quiz night", whenAr: "كل حد · 8 م", whenEn: "Sundays · 8 PM", img: `${W}/3/37/Pub_Quiz_Night.jpg/960px-Pub_Quiz_Night.jpg`, by: "Hilary Murugu", lic: "CC BY-SA 4.0", page: `${C}Pub_Quiz_Night.jpg` },
  { ar: "ورشة لاتيه آرت", en: "Latte art workshop", whenAr: "مرتين في الشهر", whenEn: "Twice a month", img: `${W}/1/1f/Matcha_tea_latte_with_rosetta_latte_art.jpg/960px-Matcha_tea_latte_with_rosetta_latte_art.jpg`, by: "Irvan Ary Maulana", lic: "CC BY-SA 4.0", page: `${C}Matcha_tea_latte_with_rosetta_latte_art.jpg` },
];

const NIGHT = "#081716";
const SAGE = "#eaf0ea";
const MUSTARD = "#d9a21b";
const TEAL = "#173a39";

function stepOf(el: HTMLElement) {
  const card = el.firstElementChild as HTMLElement | null;
  if (!card) return 1;
  const gap = Number.parseFloat(getComputedStyle(el).columnGap) || 0;
  return card.offsetWidth + gap;
}

/** "Nights at dot": cards that swipe by themselves, stop when touched, and wait while off screen. */
export function SampleEvents() {
  const { t, lang } = useI18n();
  const track = useRef<HTMLUListElement>(null);
  const [active, setActive] = useState(0);
  const paused = useRef(false);
  const visible = useRef(false);

  // Which card is in view (drives the dots).
  useEffect(() => {
    const el = track.current;
    if (!el) return;
    const onScroll = () => {
      const step = stepOf(el);
      setActive(Math.min(NIGHTS.length - 1, Math.round(Math.abs(el.scrollLeft) / step)));
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // Auto-advance every 3.5 s (6 s with reduced motion) while on screen; a touch, hover or focus pauses it.
  useEffect(() => {
    const el = track.current;
    if (!el) return;
    // Phones on battery saver (or with "remove animations") ask for reduced motion: keep advancing,
    // just slower and without the slide.
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = calm ? "auto" : "smooth";
    const io = new IntersectionObserver(([e]) => (visible.current = e.isIntersecting), { threshold: 0.4 });
    io.observe(el);
    let resume: ReturnType<typeof setTimeout> | undefined;
    const hold = () => {
      paused.current = true;
      clearTimeout(resume);
      resume = setTimeout(() => (paused.current = false), 8000);
    };
    const events = ["pointerdown", "wheel", "touchstart", "focusin", "mouseenter"] as const;
    events.forEach((e) => el.addEventListener(e, hold, { passive: true }));
    const tick = setInterval(() => {
      if (paused.current || !visible.current || document.hidden) return;
      const card = el.firstElementChild as HTMLElement | null;
      if (!card) return;
      const dir = getComputedStyle(el).direction === "rtl" ? -1 : 1;
      const atEnd = Math.abs(el.scrollLeft) + el.clientWidth >= el.scrollWidth - 8;
      if (atEnd) el.scrollTo({ left: 0, behavior });
      else el.scrollBy({ left: dir * stepOf(el), behavior });
    }, calm ? 6000 : 3500);
    return () => {
      io.disconnect();
      clearInterval(tick);
      clearTimeout(resume);
      events.forEach((e) => el.removeEventListener(e, hold));
    };
  }, []);

  function go(i: number) {
    const el = track.current;
    const card = el?.children[i] as HTMLElement | undefined;
    if (!el || !card) return;
    paused.current = true;
    setTimeout(() => (paused.current = false), 8000);
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const dir = getComputedStyle(el).direction === "rtl" ? -1 : 1;
    el.scrollTo({ left: dir * i * stepOf(el), behavior: calm ? "auto" : "smooth" });
  }

  return (
    <section style={{ background: NIGHT, color: SAGE }} aria-roledescription="carousel" aria-label={t("l.nightsTitle")}>
      <div className="mx-auto grid max-w-7xl gap-8 py-20 sm:py-28" style={{ paddingInline: "max(22px, env(safe-area-inset-left, 0px))" }}>
        <div className="flex flex-wrap items-end justify-between gap-6">
          <div className="grid gap-3">
            <span className="text-[11px] font-semibold uppercase tracking-[0.32em] opacity-55">{t("l.nightsKicker")}</span>
            <h2 className="font-display text-[clamp(48px,8vw,120px)] font-bold leading-[0.86]">{t("l.nightsTitle")}</h2>
          </div>
          <p className="max-w-[36ch] text-base leading-relaxed opacity-75 sm:text-lg">{t("l.nightsLede")}</p>
        </div>

        <ul ref={track} className="no-scrollbar -mx-[22px] flex snap-x snap-mandatory gap-3 overflow-x-auto px-[22px] pb-2 motion-safe:scroll-smooth" style={{ scrollPaddingInline: 22 }}>
          {NIGHTS.map((x, i) => (
            <li key={x.en} className="w-[88vw] shrink-0 snap-start sm:w-[min(72vw,920px)]" aria-roledescription="slide" aria-label={`${i + 1} / ${NIGHTS.length}`}>
              <figure className="group relative aspect-[4/5] overflow-hidden sm:aspect-[16/10]" style={{ background: TEAL }}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={x.img}
                  alt={lang === "ar" ? x.ar : x.en}
                  loading={i === 0 ? "eager" : "lazy"}
                  decoding="async"
                  width={960}
                  height={640}
                  referrerPolicy="no-referrer"
                  onError={(e) => (e.currentTarget.style.display = "none")}
                  className="absolute inset-0 size-full object-cover saturate-[0.8] transition-transform duration-700 group-hover:scale-[1.03]"
                />
                <div aria-hidden className="absolute inset-0" style={{ background: `linear-gradient(to top, ${NIGHT}f5 0%, ${NIGHT}99 28%, transparent 62%)` }} />
                <figcaption className="absolute inset-x-0 bottom-0 grid gap-2 p-5 sm:p-7">
                  <span className="num text-xs font-semibold tracking-[0.18em]" style={{ color: MUSTARD }}>{String(i + 1).padStart(2, "0")} · {lang === "ar" ? x.whenAr : x.whenEn}</span>
                  <span className="font-display text-[clamp(32px,4vw,56px)] font-bold leading-[0.95]">{lang === "ar" ? x.ar : x.en}</span>
                  <a href={x.page} target="_blank" rel="noreferrer" className="text-[10px] opacity-60 underline-offset-2 hover:underline hover:opacity-100" dir="ltr">
                    Photo: {x.by} · {x.lic}
                  </a>
                </figcaption>
              </figure>
            </li>
          ))}
        </ul>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap gap-1" role="tablist" aria-label={t("l.nightsTitle")}>
            {NIGHTS.map((x, i) => (
              <button
                key={x.en}
                type="button"
                role="tab"
                aria-selected={active === i}
                aria-label={lang === "ar" ? x.ar : x.en}
                onClick={() => go(i)}
                className="num h-9 min-w-9 px-1 text-xs font-semibold"
                style={{ color: active === i ? MUSTARD : `${SAGE}66` }}
              >
                {String(i + 1).padStart(2, "0")}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <EventsNotify />
            <a href="/events" className="dot-lamp inline-flex h-12 items-center px-6 font-bold" style={{ background: MUSTARD, color: TEAL }}>
              {t("l.allEvents")} {lang === "ar" ? "←" : "→"}
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}
