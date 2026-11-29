"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useI18n } from "@/lib/i18n";
import { LangSwitch, Logo } from "@/components/ui";
import { VENUE } from "./config";

// The 3D scene is the hero only. The rest of the page waits until this look is approved.
const BrewCanvas = dynamic(() => import("./scene/BrewCanvas").then((m) => m.BrewCanvas), { ssr: false });

gsap.registerPlugin(ScrollTrigger);

const TEAL = "#173a39";
const SAGE = "#eaf0ea";
const MUSTARD = "#d9a21b";

export function Landing({ menuQr: _menuQr }: { menuQr?: string }) {
  const { t } = useI18n();
  const section = useRef<HTMLElement>(null);
  const progress = useRef(0);
  const bar = useRef<HTMLSpanElement>(null);
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const q = new URLSearchParams(location.search);
    if (q.has("t") || q.has("tab")) location.replace(`/menu${location.search}`);
  }, []);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = () => setReduced(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  useEffect(() => {
    const el = section.current;
    if (!el) return;
    if (reduced) {
      progress.current = 0.84;
      if (bar.current) bar.current.style.width = "84%";
      return;
    }
    const ctx = gsap.context(() => {
      ScrollTrigger.create({
        trigger: el,
        start: "top top",
        end: "bottom bottom",
        scrub: 0.45,
        onUpdate: (self) => {
          progress.current = self.progress;
          if (bar.current) bar.current.style.width = `${self.progress * 100}%`;
        },
      });
    }, el);
    return () => ctx.revert();
  }, [reduced]);

  return (
    <div style={{ background: SAGE, color: TEAL }}>
      <section ref={section} className={reduced ? "relative h-dvh" : "relative h-[340vh]"} aria-label={t("l.dayTitle")}>
        <div className="sticky top-0 flex h-dvh flex-col overflow-hidden" style={{ background: SAGE }}>
          <header className="relative z-10 flex items-center justify-between gap-3 px-4 py-3 sm:px-6" style={{ paddingTop: "max(12px, env(safe-area-inset-top, 0px))" }}>
            <Logo ink={TEAL} className="h-8 sm:h-9" />
            <div className="flex items-center gap-2">
              <a href="/menu" className="inline-flex h-9 items-center border-2 border-strong bg-surface px-3 text-sm font-semibold">{t("c.nav.menu")}</a>
              <a href="/menu?tab=book" className="inline-flex h-9 items-center border-2 border-strong px-3 text-sm font-bold" style={{ background: MUSTARD, color: TEAL }}>{t("l.book")}</a>
              <LangSwitch />
            </div>
          </header>

          <div className="relative z-[1] grid gap-1 px-5 pt-2 sm:px-8 md:mr-auto md:max-w-[46%]">
            <p className="text-[11px] font-semibold uppercase tracking-[0.28em] opacity-70">{t("l.t1")} · {t("l.openLate")}</p>
            <h1 className="font-display text-[clamp(64px,11vw,132px)] font-bold leading-[0.86]">{t("l.s1")}</h1>
            <p className="max-w-[28ch] text-lg leading-snug font-medium sm:text-xl">{t("l.s1b")}</p>
          </div>

          <div className="pointer-events-none absolute inset-0 z-0">
            <BrewCanvas progress={progress} reduced={reduced} />
          </div>

          <div className="relative z-10 mt-auto flex items-end justify-between gap-4 px-5 pb-[max(14px,env(safe-area-inset-bottom))] sm:px-8">
            <div className="min-w-0 flex-1">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-[0.22em] opacity-70">{reduced ? t("l.t1") : t("l.dragHint")}</p>
              <div className="relative h-8" aria-hidden>
                <span className="absolute inset-x-0 top-1/2 h-[3px] -translate-y-1/2 rounded-full" style={{ background: `${TEAL}22` }} />
                <span ref={bar} className="absolute start-0 top-1/2 h-[3px] w-0 -translate-y-1/2 rounded-full" style={{ background: MUSTARD }} />
              </div>
            </div>
            <a href={`tel:${VENUE.phone}`} className="mb-1 inline-flex h-9 shrink-0 items-center border-2 border-strong bg-surface px-3 text-sm font-semibold" dir="ltr">{VENUE.phoneDisplay}</a>
          </div>
        </div>
      </section>
    </div>
  );
}
