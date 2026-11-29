"use client";

import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

// Scroll-scrubbed image sequence. Playback follows the canvas players in
// ajuarez93/scrollframes and mkurtic/apfel-sequence (both MIT): draw one
// pre-decoded frame, show the first immediately, then load the rest.
// The frames are transparent Cycles renders. The first frame is an <img> so it
// is on screen before the script runs. Once the canvas has drawn, that image
// is hidden: a transparent frame would otherwise show the still kettle under
// the moving one.

export const HERO_FRAMES = 120;
const STILL = 96;

function frameSrc(kind: "desktop" | "mobile", index: number) {
  const n = String(index + 1).padStart(4, "0");
  return `/landing/seq/${kind}/frame_${n}.webp`;
}

export function HeroSequence({ progress, reduced }: { progress: RefObject<number>; reduced: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [painted, setPainted] = useState(false);

  useEffect(() => {
    if (reduced) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const kind = window.matchMedia("(max-width: 799px)").matches ? "mobile" : "desktop";
    const images: (HTMLImageElement | null)[] = Array.from({ length: HERO_FRAMES }, () => null);
    const ready: boolean[] = Array.from({ length: HERO_FRAMES }, () => false);
    let shown = 0;
    let alive = true;
    let didPaint = false;

    const paint = (index: number) => {
      let i = Math.max(0, Math.min(HERO_FRAMES - 1, index));
      while (i > 0 && !ready[i]) i -= 1;
      const img = images[i];
      if (!img || !ready[i]) return;
      const cw = canvas.width;
      const ch = canvas.height;
      const scale = Math.max(cw / img.width, ch / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      ctx.clearRect(0, 0, cw, ch);
      ctx.drawImage(img, (cw - w) / 2, (ch - h) / 2, w, h);
      if (!didPaint) {
        didPaint = true;
        setPainted(true);
      }
    };

    const fit = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(rect.width * dpr));
      canvas.height = Math.max(1, Math.round(rect.height * dpr));
      paint(shown);
    };

    const load = (index: number) => {
      if (images[index]) return;
      const img = new Image();
      img.decoding = "async";
      img.src = frameSrc(kind, index);
      images[index] = img;
      img.onload = () => {
        if (!alive) return;
        ready[index] = true;
        paint(shown);
      };
    };

    load(0);
    let cursor = 1;
    const timer = window.setInterval(() => {
      if (cursor < HERO_FRAMES) load(cursor);
      cursor += 1;
      if (cursor >= HERO_FRAMES) window.clearInterval(timer);
    }, 12);

    fit();
    const onResize = () => fit();
    window.addEventListener("resize", onResize);
    let raf = 0;
    const tick = () => {
      const next = Math.round((progress.current ?? 0) * (HERO_FRAMES - 1));
      if (next !== shown) {
        shown = next;
        paint(shown);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    return () => {
      alive = false;
      window.clearInterval(timer);
      window.removeEventListener("resize", onResize);
      cancelAnimationFrame(raf);
    };
  }, [progress, reduced]);

  if (reduced) {
    return (
      <picture className="absolute inset-0">
        <source media="(max-width: 799px)" srcSet={frameSrc("mobile", STILL)} />
        <img src={frameSrc("desktop", STILL)} alt="" className="h-full w-full object-cover" />
      </picture>
    );
  }

  return (
    <div className="absolute inset-0">
      <picture className={painted ? "hidden" : "absolute inset-0 block h-full w-full"}>
        <source media="(max-width: 799px)" srcSet={frameSrc("mobile", 0)} />
        <img src={frameSrc("desktop", 0)} alt="" className="h-full w-full object-cover" />
      </picture>
      <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" aria-hidden />
    </div>
  );
}
