"use client";

// Live two-way talk with the assistant (Gemini Live). The server mints a one-use token locked to our prompt
// and cart tools; the browser streams the mic (16 kHz PCM) straight to Google and plays the spoken replies.
// Tool calls only change this call's draft cart, which is handed to the real cart for review at the end.
// Nothing is ordered here: the customer taps Send. Nothing is recorded or kept by dots.

import { useEffect, useRef, useState, type Ref } from "react";
import { useI18n } from "@/lib/i18n";
import { REASON_TEXT, type BookingDraft, type DraftLine } from "@/lib/voice";
import { bytesToBase64, indexFromNumbers, pcm16Base64ToFloat, runBookingTool, runTool, toPcm16 } from "@/lib/voiceLive";
import type { CartLine, Catalog, ChosenOption, MenuItem } from "@/lib/types";
import { Button, cx } from "@/components/ui";
import { getIdentity } from "./local";
import { cairoDay } from "@/lib/cairoTime";

type Live = { sendRealtimeInput: (p: unknown) => void; sendToolResponse: (p: unknown) => void; close: () => void };
type Phase = "connecting" | "live" | "ended";
type Speaker = "dot" | "you" | "none";

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
/** Root mean square of one block of samples: how loud it is, 0 to about 1. */
function rms(a: Float32Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * a[i];
  return a.length ? Math.sqrt(sum / a.length) : 0;
}

export function LiveTalk({
  catalog,
  token,
  open,
  onClose,
  onAddLines,
  onBooking,
  onPick,
  onReview,
  onUnavailable,
}: {
  catalog: Catalog;
  token: string | null;
  open: boolean;
  onClose: () => void;
  onAddLines: (lines: CartLine[]) => void;
  /** A booking card the call filled in; the customer checks it and sends it in the chat. */
  onBooking: (booking: BookingDraft) => void;
  onPick: (item: MenuItem) => void;
  onReview: () => void;
  onUnavailable: () => void;
}) {
  const { t, n, lang } = useI18n();
  const [phase, setPhase] = useState<Phase>("connecting");
  const [message, setMessage] = useState<string | null>(null);
  const [you, setYou] = useState("");
  const [them, setThem] = useState("");
  const [cart, setCart] = useState<DraftLine[]>([]);
  const [left, setLeft] = useState(0);
  const [total, setTotal] = useState(0);
  const [muted, setMuted] = useState(false);
  const [mini, setMini] = useState(false);
  const [speaker, setSpeaker] = useState<Speaker>("none");
  const mutedRef = useRef(false);
  const themDone = useRef(false);
  const [turn, setTurn] = useState(0);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const cartRef = useRef<DraftLine[]>([]);
  const bookingRef = useRef<BookingDraft | null>(null);
  const [booking, setBooking] = useState<BookingDraft | null>(null);
  const session = useRef<Live | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  const handedOver = useRef(false);

  const item = (id: string) => catalog.items.find((i) => i.id === id);

  function toCartLine(l: DraftLine): CartLine {
    const it = item(l.menu_item_id);
    const options: ChosenOption[] = l.options.flatMap((o) => {
      const g = it?.options.find((x) => x.id === o.group_id);
      const c = g?.choices.find((x) => x.id === o.choice_id);
      return g && c ? [{ group_id: g.id, choice_id: c.id, group_ar: g.name_ar, group_en: g.name_en, choice_ar: c.name_ar, choice_en: c.name_en }] : [];
    });
    return { key: `${l.menu_item_id}|${options.map((o) => o.choice_id).join(",")}|${l.note}`, menu_item_id: l.menu_item_id, qty: l.qty, options, note: l.note };
  }

  /** Put the ready lines in the real cart once, when the call ends or the model opens the review. */
  function handOver(review: boolean) {
    if (!handedOver.current) {
      handedOver.current = true;
      const ready = cartRef.current.filter((l) => !l.needs_choice);
      if (ready.length) onAddLines(ready.map(toCartLine));
      if (bookingRef.current) onBooking(bookingRef.current);
    }
    if (review) {
      hangUp();
      onClose();
      onReview();
    }
  }

  function hangUp() {
    cleanup.current?.();
    cleanup.current = null;
    setPhase("ended");
  }

  useEffect(() => {
    // Mounted once per call (the parent renders this only while a call is open).
    let cancelled = false;

    let stream: MediaStream | null = null;
    let micCtx: AudioContext | null = null;
    let outCtx: AudioContext | null = null;
    let node: ScriptProcessorNode | null = null;
    let tick: ReturnType<typeof setInterval> | null = null;
    let frame = 0;
    let analyser: AnalyserNode | null = null;
    let youLvl = 0;
    const playing = new Set<AudioBufferSourceNode>();
    let nextAt = 0;

    const stopPlayback = () => {
      playing.forEach((s) => {
        try {
          s.stop();
        } catch {
          /* already stopped */
        }
      });
      playing.clear();
      nextAt = 0;
    };

    cleanup.current = () => {
      if (tick) clearInterval(tick);
      cancelAnimationFrame(frame);
      stopPlayback();
      node?.disconnect();
      stream?.getTracks().forEach((tr) => tr.stop());
      micCtx?.close().catch(() => {});
      outCtx?.close().catch(() => {});
      try {
        session.current?.close();
      } catch {
        /* closed */
      }
      session.current = null;
    };

    (async () => {
      const me = getIdentity();
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
      } catch {
        if (!cancelled) {
          setMessage(t("v.micDenied"));
          setPhase("ended");
        }
        return;
      }
      const res = await fetch("/api/voice/live", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, phone: me.phone ?? "", code: me.code ?? "", lang }),
      }).catch(() => null);
      const body = (await res?.json().catch(() => null)) as
        | { ok: boolean; reason?: string; request_id?: string; token?: string; model?: string; seconds?: number; numbers?: Record<string, string>; prices?: Record<string, number>; rooms?: string[]; api_version?: string }
        | null;
      if (cancelled) return;
      if (!body?.ok || !body.token || !body.model) {
        const reason = body?.reason ?? "error";
        setMessage(reason === "off" ? t("v.liveBusy") : (REASON_TEXT[reason] ?? REASON_TEXT.error)[lang === "ar" ? 0 : 1]);
        if (reason === "off") onUnavailable();
        setPhase("ended");
        cleanup.current?.();
        return;
      }
      try {
        sessionStorage.setItem("dots.voiceRequest", body.request_id ?? "");
      } catch {
        /* ignore */
      }
      const index = indexFromNumbers(body.numbers ?? {}, catalog.items);
      const allowed = new Set(Object.values(body.numbers ?? {}));
      const prices = body.prices ?? {};
      const priceOf = (id: string) => prices[id] ?? 0;
      const roomIds = body.rooms ?? [];

      const { GoogleGenAI, Modality } = await import("@google/genai");
      if (cancelled) return;
      const ai = new GoogleGenAI({ apiKey: body.token, httpOptions: { apiVersion: body.api_version || "v1alpha" } });
      outCtx = new AudioContext({ sampleRate: 24000 });
      analyser = outCtx.createAnalyser();
      analyser.fftSize = 512;
      analyser.connect(outCtx.destination);

      const play = (b64: string) => {
        if (!outCtx) return;
        const f = pcm16Base64ToFloat(b64);
        if (!f.length) return;
        const buf = outCtx.createBuffer(1, f.length, 24000);
        buf.copyToChannel(f as Float32Array<ArrayBuffer>, 0);
        const src = outCtx.createBufferSource();
        src.buffer = buf;
        src.connect(analyser ?? outCtx.destination);
        const at = Math.max(outCtx.currentTime, nextAt);
        src.start(at);
        nextAt = at + buf.duration;
        playing.add(src);
        src.onended = () => playing.delete(src);
      };

      try {
        const s = (await ai.live.connect({
          model: body.model,
          config: { responseModalities: [Modality.AUDIO] },
          callbacks: {
            onopen: () => {},
            onmessage: (m) => {
              const sc = m.serverContent;
              if (sc?.interrupted) stopPlayback();
              for (const p of sc?.modelTurn?.parts ?? []) if (p.inlineData?.data) play(p.inlineData.data);
              if (sc?.inputTranscription?.text) setYou((x) => (sc.turnComplete ? "" : x) + sc.inputTranscription!.text);
              if (sc?.outputTranscription?.text) {
                // Each of Dot's turns replaces the caption, so it shows what Dot is saying now.
                const fresh = themDone.current;
                themDone.current = false;
                if (fresh) setTurn((x) => x + 1);
                setThem((x) => ((fresh ? "" : x) + sc.outputTranscription!.text).slice(-240));
              }
              if (sc?.turnComplete) {
                setYou("");
                themDone.current = true;
              }
              const calls = m.toolCall?.functionCalls ?? [];
              if (calls.length) {
                const functionResponses = [];
                let review = false;
                for (const c of calls) {
                  if (c.name === "propose_booking") {
                    const b = runBookingTool((c.args ?? {}) as Record<string, unknown>, bookingRef.current, roomIds);
                    bookingRef.current = b.booking;
                    setBooking(b.booking);
                    functionResponses.push({ id: c.id, name: c.name, response: b.response });
                    continue;
                  }
                  const out = runTool(c.name ?? "", (c.args ?? {}) as Record<string, unknown>, cartRef.current, index, allowed, priceOf);
                  cartRef.current = out.cart;
                  if (out.review) review = true;
                  functionResponses.push({ id: c.id, name: c.name, response: out.response });
                }
                setCart(cartRef.current);
                session.current?.sendToolResponse({ functionResponses });
                if (review && (cartRef.current.length || bookingRef.current)) setTimeout(() => handOver(true), 2500);
              }
              if (m.goAway) setTimeout(() => handOver(false), 500);
            },
            onerror: () => {
              setMessage((REASON_TEXT.error ?? ["", ""])[lang === "ar" ? 0 : 1]);
            },
            onclose: () => {
              if (!cancelled) {
                handOver(false);
                cleanup.current?.();
                setPhase("ended");
              }
            },
          },
        })) as unknown as Live;
        if (cancelled) {
          s.close();
          return;
        }
        session.current = s;
      } catch {
        if (!cancelled) {
          setMessage(t("v.liveBusy"));
          setPhase("ended");
          cleanup.current?.();
        }
        return;
      }

      // Mic → 16 kHz PCM16 → Google, in ~250 ms chunks.
      micCtx = new AudioContext();
      const src = micCtx.createMediaStreamSource(stream);
      node = micCtx.createScriptProcessor(4096, 1, 1);
      const rate = micCtx.sampleRate;
      node.onaudioprocess = (e) => {
        const ch = e.inputBuffer.getChannelData(0);
        if (mutedRef.current) {
          youLvl = 0;
          return;
        }
        youLvl = rms(ch);
        const pcm = toPcm16(ch, rate);
        session.current?.sendRealtimeInput({ audio: { data: bytesToBase64(new Uint8Array(pcm.buffer)), mimeType: "audio/pcm;rate=16000" } });
      };
      src.connect(node);
      node.connect(micCtx.destination);

      const seconds = body.seconds ?? 180;
      setLeft(seconds);
      setTotal(seconds);
      setPhase("live");

      // The call tile follows the voices: Dot's dot swells when Dot speaks, the corners when the customer does.
      const buf = new Float32Array(analyser?.fftSize ?? 512);
      let dot = 0;
      let you = 0;
      let last: Speaker = "none";
      const loop = () => {
        if (analyser) analyser.getFloatTimeDomainData(buf);
        const d = analyser ? Math.min(1, rms(buf) * 6) : 0;
        const y = Math.min(1, youLvl * 8);
        dot += (d - dot) * 0.35;
        you += (y - you) * 0.35;
        const el = cardRef.current;
        if (el) {
          el.style.setProperty("--dot", dot.toFixed(3));
          el.style.setProperty("--you", you.toFixed(3));
        }
        const now: Speaker = dot > 0.08 ? "dot" : you > 0.12 ? "you" : "none";
        if (now !== last) {
          last = now;
          setSpeaker(now);
        }
        frame = requestAnimationFrame(loop);
      };
      frame = requestAnimationFrame(loop);
      const endAt = Date.now() + seconds * 1000;
      tick = setInterval(() => {
        const l = Math.max(0, Math.round((endAt - Date.now()) / 1000));
        setLeft(l);
        if (l <= 0) {
          handOver(false);
          hangUp();
        }
      }, 1000);
    })();

    return () => {
      cancelled = true;
      cleanup.current?.();
      cleanup.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the screen awake during the call, so the phone doesn't lock mid-order. The browser drops the lock
  // when the page is hidden, so take it again on return. Quietly nothing where it isn't supported.
  useEffect(() => {
    if (phase !== "live") return;
    type Lock = { release: () => Promise<void> };
    const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<Lock> } };
    if (!nav.wakeLock) return;
    let lock: Lock | null = null;
    let done = false;
    const take = () => {
      if (done || document.visibilityState !== "visible") return;
      nav.wakeLock!.request("screen").then(
        (l) => {
          if (done) l.release().catch(() => {});
          else lock = l;
        },
        () => {},
      );
    };
    take();
    document.addEventListener("visibilitychange", take);
    return () => {
      done = true;
      document.removeEventListener("visibilitychange", take);
      lock?.release().catch(() => {});
    };
  }, [phase]);

  // Hanging up stops the audio at once; the card then plays its exit and closes.
  const stop = () => {
    handOver(false);
    hangUp();
  };
  const toggleMute = () => {
    mutedRef.current = !mutedRef.current;
    setMuted(mutedRef.current);
  };
  const status =
    phase === "connecting"
      ? t("v.liveConnecting")
      : phase === "ended"
        ? t("v.liveEnded")
        : muted
          ? t("v.liveMuted")
          : speaker === "dot"
            ? t("v.liveDotTalking")
            : speaker === "you"
              ? t("v.liveYouTalking")
              : t("v.liveListening");

  const bookingLabel = (b: BookingDraft) => {
    const room = catalog.places?.find((p) => p.id === b.place_id);
    return [room ? n(room) : t("v.liveSpace"), b.day ? (b.day === cairoDay(0) ? t("as.today") : b.day.slice(5).replace("-", "/")) : null, b.start].filter(Boolean).join(" · ");
  };

  if (!open) return null;
  const lines = cart.flatMap((l) => {
    const it = item(l.menu_item_id);
    return it ? [{ item: it, qty: l.qty, needsChoice: !!l.needs_choice }] : [];
  });
  return (
    <CallView
      ref={cardRef}
      phase={phase}
      status={status}
      left={left}
      total={total}
      message={message}
      them={them}
      turn={turn}
      you={you}
      lines={lines}
      booking={booking ? bookingLabel(booking) : null}
      muted={muted}
      mini={mini}
      onMini={setMini}
      onMute={toggleMute}
      onHangUp={stop}
      onClose={onClose}
      onReview={() => handOver(true)}
      onPick={onPick}
    />
  );
}

export type CallLine = { item: MenuItem; qty: number; needsChoice: boolean };

/** The call card itself, kept apart from the audio so it can be drawn and checked on its own. */
export function CallView({
  ref,
  phase,
  status,
  left,
  total,
  message,
  them,
  turn = 0,
  you,
  lines,
  booking = null,
  muted,
  mini,
  onMini,
  onMute,
  onHangUp,
  onClose,
  onReview,
  onPick,
}: {
  ref?: Ref<HTMLDivElement>;
  phase: Phase;
  status: string;
  left: number;
  total: number;
  message: string | null;
  them: string;
  /** Counts Dot's turns, so each new caption fades in. */
  turn?: number;
  you: string;
  lines: CallLine[];
  /** The booking card the call filled, as one short line. */
  booking?: string | null;
  muted: boolean;
  mini: boolean;
  onMini: (v: boolean) => void;
  onMute: () => void;
  /** Stops the call; the card closes itself after its exit. */
  onHangUp?: () => void;
  onClose: () => void;
  onReview: () => void;
  onPick: (item: MenuItem) => void;
}) {
  const { t, n } = useI18n();
  const needChoice = lines.filter((l) => l.needsChoice);
  const ready = lines.some((l) => !l.needsChoice) || !!booking;
  const frac = total ? left / total : 1;
  const low = phase === "live" && left <= 20;
  // Hang up: stop the audio now, fold the card back into Dot's dot, then close.
  const [leaving, setLeaving] = useState(false);
  const close = () => {
    if (leaving) return;
    onHangUp?.();
    const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return onClose();
    setLeaving(true);
    setTimeout(onClose, 320);
  };
  const setMini = onMini;
  const toggleMute = onMute;

  // Escape folds the call away rather than ending it.
  useEffect(() => {
    if (mini || phase === "ended") return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onMini(true);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mini, phase, onMini]);

  return (
    <div
      ref={ref}
      data-voice-live
      data-call-phase={phase}
      data-call-mini={mini ? "" : undefined}
      data-call-leaving={leaving ? "" : undefined}
      // Open, the card sits at the bottom; folded, it moves to the top so the cart bar stays in reach.
      className={cx("call-card fixed inset-x-0 z-[60] flex justify-center px-3 pointer-events-none", mini ? "top-0" : "bottom-0")}
      style={mini ? { paddingTop: "calc(env(safe-area-inset-top, 0px) + 8px)" } : { paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 12px)" }}
    >
      {mini ? (
        // Folded: a slim bar, so the customer can browse the menu while still talking to Dot.
        <div className={cx(leaving ? "call-lift" : "call-drop", "pointer-events-auto w-full max-w-sm flex items-center gap-2 ps-1.5 pe-1.5 py-1.5 bg-strong text-bg border-2 border-strong rounded-[2px] shadow-[0_4px_0_0_var(--accent)]")}>
          <button type="button" onClick={() => setMini(false)} className="flex flex-1 min-w-0 items-center gap-2 text-start" aria-label={t("v.liveOpen")} data-call-expand>
            <CallTile size={34} />
            <span className="grid min-w-0">
              <span className="text-sm font-semibold truncate">{t("v.livePill")}</span>
              <span className="text-xs opacity-75 truncate">{status}</span>
            </span>
            <span className={cx("num ms-auto text-sm", low && "text-accent")}>{fmt(left)}</span>
          </button>
          <HangUp onClick={close} label={t("v.liveEnd")} small />
        </div>
      ) : (
        <div
          role="dialog"
          aria-label={t("v.liveTitle")}
          className={cx(leaving ? "call-close" : "call-open", "pointer-events-auto w-full max-w-sm bg-strong text-bg border-2 border-strong rounded-[2px] overflow-hidden shadow-[0_8px_0_0_var(--accent)]")}
        >
          {/* Time left, as a draining mustard bar. */}
          <div className="h-1.5 bg-bg/15" aria-hidden>
            <div className={cx("h-full transition-[width] duration-1000 ease-linear", low ? "bg-busy" : "bg-accent")} style={{ width: `${Math.round(frac * 100)}%` }} />
          </div>

          <div className="relative px-3 pt-2">
            <button
              type="button"
              onClick={() => setMini(true)}
              disabled={phase === "ended"}
              aria-label={t("v.liveMin")}
              data-call-mini-btn
              className="call-press absolute end-2 top-2 z-10 size-9 grid place-items-center rounded-[2px] hover:bg-bg/10 disabled:opacity-0"
            >
              <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            {/* The stage: a soft mustard orb breathes behind Dot's tile and swells with Dot's voice;
                a thin ring answers the customer's voice. */}
            <div className={cx("call-stage relative mx-auto grid place-items-center h-36 w-36", phase !== "live" && "call-stage-still")} aria-hidden>
              <span className="call-orb absolute inset-5" />
              <span className="call-ring absolute inset-3" />
              <CallTile size={64} still={phase !== "live"} />
            </div>
            <div className="grid justify-items-center gap-0.5 text-center">
              <div className="flex items-baseline gap-2">
                <span className="font-display text-xl leading-none">{t("as.name")}</span>
                {phase === "live" ? <span className={cx("num text-sm", low ? "text-accent" : "opacity-80")}>{fmt(left)}</span> : null}
              </div>
              <p key={status} className="call-fade text-sm opacity-80 min-h-5" aria-live="polite">
                {status}
              </p>
            </div>
          </div>

          {/* What's being said, newest last. */}
          <div className="px-3 pt-2 grid gap-1.5 min-h-16 text-center">
            {message ? <p className="font-semibold text-accent">{message}</p> : null}
            {them ? (
              <p key={turn} className="call-cap font-semibold leading-snug line-clamp-3" dir="auto">
                {them}
              </p>
            ) : null}
            {you ? <p className="text-sm opacity-70 line-clamp-2" dir="auto">“{you}”</p> : null}
          </div>

          {lines.length || booking ? (
            <div className="px-3 pt-3">
              <p className="text-xs opacity-70 mb-1.5">{t("v.liveCart")}</p>
              <ul className="flex flex-wrap gap-1.5" data-call-cart>
                {lines.map((l, i) => {
                  const it = l.item;
                  return (
                    <li
                      key={`${it.id}-${i}`}
                      className={cx(
                        "call-chip text-sm px-2 py-1 rounded-[2px] border-2",
                        l.needsChoice ? "border-dashed border-bg/50 text-bg" : "border-accent bg-accent text-accent-ink",
                      )}
                    >
                      <span className="num">{l.qty}×</span> {n(it)}
                      {l.needsChoice ? " …" : ""}
                    </li>
                  );
                })}
                {booking ? (
                  <li className="call-chip text-sm px-2 py-1 rounded-[2px] border-2 border-dashed border-accent text-bg" data-call-booking>
                    {booking}
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}

          {phase === "ended" && needChoice.length ? (
            <div className="px-3 pt-3 grid gap-2">
              <p className="text-sm font-semibold">{t("v.pickChoices")}</p>
              <div className="flex flex-wrap gap-2">
                {needChoice.map((l, i) => (
                  <Button key={i} size="sm" variant="accent" onClick={() => onPick(l.item)}>
                    {l.qty}× {n(l.item)}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          <div className="flex items-center gap-2 p-3">
            {phase === "ended" ? (
              <button type="button" onClick={close} className="h-12 px-4 rounded-[2px] border-2 border-bg/40 font-semibold hover:bg-bg/10">
                {t("common.close")}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-pressed={muted}
                  aria-label={muted ? t("v.liveUnmute") : t("v.liveMute")}
                  data-call-mute
                  disabled={phase !== "live"}
                  className={cx(
                    "call-press size-12 shrink-0 grid place-items-center rounded-[2px] border-2 disabled:opacity-40",
                    muted ? "bg-bg text-strong border-bg" : "border-bg/40 hover:bg-bg/10",
                  )}
                >
                  <MicGlyph off={muted} />
                </button>
                <HangUp onClick={close} label={t("v.liveEnd")} />
              </>
            )}
            <Button variant="accent" className="call-press ms-auto h-12" disabled={!ready} onClick={onReview}>
              {t("c.reviewOrder")}
            </Button>
          </div>
          <p className="px-3 pb-3 -mt-1 text-xs opacity-60">{t("v.checkNote")}</p>
        </div>
      )}
    </div>
  );
}

/**
 * Dot's tile on a call. The mustard dot swells with Dot's voice (--dot), the four corners reach in with the
 * customer's (--you). Both are set on the card every frame; still when motion is reduced.
 */
function CallTile({ size, still }: { size: number; still?: boolean }) {
  return (
    <svg viewBox="0 0 40 40" width={size} height={size} className={cx("call-tile shrink-0 rounded-[2px] ring-2 ring-bg/25", still && "call-tile-still")} aria-hidden>
      <rect width="40" height="40" fill="var(--strong)" />
      <rect width="40" height="40" fill="var(--bg)" opacity="0.06" />
      <circle className="ct-c" cx="0" cy="0" r="9.2" fill="var(--bg)" />
      <circle className="ct-c" cx="40" cy="0" r="9.2" fill="var(--bg)" />
      <circle className="ct-c" cx="40" cy="40" r="9.2" fill="var(--bg)" />
      <circle className="ct-c" cx="0" cy="40" r="9.2" fill="var(--bg)" />
      <circle className="ct-halo" cx="20" cy="20" r="6.8" fill="none" stroke="var(--accent)" strokeWidth="1.2" />
      <circle className="ct-dot" cx="20" cy="20" r="6.8" fill="var(--accent)" />
    </svg>
  );
}

function HangUp({ onClick, label, small }: { onClick: () => void; label: string; small?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      data-call-hangup
      className={cx("call-press shrink-0 grid place-items-center rounded-[2px] bg-busy text-white hover:opacity-90", small ? "size-10" : "size-12")}
    >
      <svg viewBox="0 0 24 24" className="size-5" fill="currentColor" aria-hidden>
        <path d="M12 9c-3.6 0-6.9 1.1-9.3 3-.5.4-.6 1.1-.3 1.6l1.6 2.4c.3.5 1 .7 1.5.4l2.6-1.3c.4-.2.7-.7.6-1.2l-.3-1.8c1.1-.4 2.3-.6 3.6-.6s2.5.2 3.6.6l-.3 1.8c-.1.5.2 1 .6 1.2l2.6 1.3c.5.3 1.2.1 1.5-.4l1.6-2.4c.3-.5.2-1.2-.3-1.6C18.9 10.1 15.6 9 12 9z" />
      </svg>
    </button>
  );
}

function MicGlyph({ off }: { off: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0M12 17v5" />
      {off ? <path d="M3 3l18 18" /> : null}
    </svg>
  );
}
