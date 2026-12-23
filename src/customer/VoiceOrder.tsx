"use client";

// Push-to-talk ordering on the customer menu. The clip goes to /api/voice (and from there to Google);
// what comes back only fills the cart. The customer still reviews and taps Send.

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "@/lib/i18n";
import { rpc } from "@/lib/supabase";
import { MAX_CLIP_SECONDS, REASON_TEXT, type VoiceDraft } from "@/lib/voice";
import type { CartLine, Catalog, ChosenOption, MenuItem } from "@/lib/types";
import { Button, Sheet, cx } from "@/components/ui";
import { getIdentity } from "./local";
import { LiveTalk } from "./LiveTalk";

function subscribeOnline(cb: () => void) {
  window.addEventListener("online", cb);
  window.addEventListener("offline", cb);
  return () => {
    window.removeEventListener("online", cb);
    window.removeEventListener("offline", cb);
  };
}
const useOnline = () => useSyncExternalStore(subscribeOnline, () => navigator.onLine, () => true);

const CONSENT_KEY = "dots.voiceConsent.v2";
const NUDGE_OFF_KEY = "dots.voiceNudgeOff";

type Nudge = { kind: "pair" | "swap" | "event" | "vip"; text: string; item_id?: string; event_id?: string };

// The browser's own speech-to-text, where it has one (Chrome, Edge, Safari): text goes to our bot first,
// and the model only sees it when the bot can't answer. Other browsers send the clip instead.
type SR = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};
function speechRecognition(): (new () => SR) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => SR; webkitSpeechRecognition?: new () => SR };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}
const nudgeOff = () => {
  try {
    return sessionStorage.getItem(NUDGE_OFF_KEY) === "1";
  } catch {
    return false;
  }
};
const REQUEST_KEY = "dots.voiceRequest";

/** After an order is sent: link it to the voice attempt that drafted it (for the owner's cost per order). */
export function markVoiceSent(orderId: string) {
  try {
    const id = sessionStorage.getItem(REQUEST_KEY);
    if (!id) return;
    sessionStorage.removeItem(REQUEST_KEY);
    rpc("voice_mark_sent", { p_request: id, p_order: orderId }).catch(() => {});
  } catch {
    /* storage blocked: skip the metric */
  }
}

type Phase = "idle" | "consent" | "recording" | "thinking" | "result";

function pickMime(): string {
  const prefs = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  for (const m of prefs) if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported?.(m)) return m;
  return "";
}

export function VoiceOrder({
  catalog,
  token,
  onAddLines,
  onPick,
  onReview,
  raised,
}: {
  catalog: Catalog;
  token: string | null;
  onAddLines: (lines: CartLine[]) => void;
  onPick: (item: MenuItem) => void;
  onReview: () => void;
  /** Sit above the cart bar when it shows. */
  raised: boolean;
}) {
  const { t, n, lang } = useI18n();
  const online = useOnline();
  const [on, setOn] = useState(false);
  const [live, setLive] = useState(false);
  const [talking, setTalking] = useState(false);
  const [liveNext, setLiveNext] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [seconds, setSeconds] = useState(0);
  const [draft, setDraft] = useState<VoiceDraft | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [heard, setHeard] = useState("");
  const [nudge, setNudge] = useState<Nudge | null>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const sr = useRef<SR | null>(null);
  const finalText = useRef("");
  const chunks = useRef<Blob[]>([]);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let alive = true;
    if (typeof window === "undefined" || (!speechRecognition() && (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia))) return;
    rpc<{ on: boolean; live?: boolean }>("voice_status")
      .then((r) => {
        if (!alive) return;
        setOn(!!r?.on);
        setLive(!!r?.live && typeof AudioContext !== "undefined" && !!navigator.mediaDevices?.getUserMedia);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => () => stopTracks(), []);

  const reasonText = (r: string) => (REASON_TEXT[r] ?? REASON_TEXT.error)[lang === "ar" ? 0 : 1];
  const item = (id: string) => catalog.items.find((i) => i.id === id);

  function stopTracks() {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    rec.current?.stream.getTracks().forEach((tr) => tr.stop());
  }

  async function start() {
    if (localStorage.getItem(CONSENT_KEY) !== "1") {
      setPhase("consent");
      return;
    }
    setMessage(null);
    setDraft(null);
    setNudge(null);
    setHeard("");
    finalText.current = "";
    const SRClass = speechRecognition();
    if (SRClass) {
      const r = new SRClass();
      r.lang = lang === "ar" ? "ar-EG" : "en-US";
      r.interimResults = true;
      r.continuous = false;
      r.maxAlternatives = 1;
      r.onresult = (e) => {
        let all = "";
        let fin = "";
        for (let i = 0; i < e.results.length; i++) {
          all += e.results[i][0].transcript;
          if (e.results[i].isFinal) fin += e.results[i][0].transcript;
        }
        setHeard(all);
        if (fin) finalText.current = fin;
      };
      r.onerror = (e) => {
        if (e.error === "not-allowed" || e.error === "service-not-allowed") setMessage(t("v.micDenied"));
      };
      r.onend = () => {
        stopTracks();
        const said = finalText.current.trim();
        if (said) {
          setPhase("thinking");
          send({ text: said });
        } else {
          setMessage((m) => m ?? reasonText("empty"));
          setPhase("result");
        }
      };
      sr.current = r;
      try {
        r.start();
      } catch {
        setMessage(reasonText("error"));
        setPhase("result");
        return;
      }
      setSeconds(0);
      setPhase("recording");
      timer.current = setInterval(() => {
        setSeconds((x) => {
          if (x + 1 >= MAX_CLIP_SECONDS) stop();
          return x + 1;
        });
      }, 1000);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
      const mime = pickMime();
      const r = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 24000 } : undefined);
      chunks.current = [];
      r.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
      r.onstop = () => send({ audio: new Blob(chunks.current, { type: r.mimeType || mime || "audio/webm" }) });
      rec.current = r;
      r.start();
      setSeconds(0);
      setPhase("recording");
      timer.current = setInterval(() => {
        setSeconds((x) => {
          if (x + 1 >= MAX_CLIP_SECONDS) stop();
          return x + 1;
        });
      }, 1000);
    } catch {
      setMessage(t("v.micDenied"));
      setPhase("result");
    }
  }

  function stop() {
    if (sr.current) {
      sr.current.stop();
      sr.current = null;
      if (timer.current) clearInterval(timer.current);
      timer.current = null;
      return;
    }
    if (rec.current?.state === "recording") rec.current.stop();
    stopTracks();
    setPhase("thinking");
  }

  async function send(input: { text: string } | { audio: Blob }) {
    const me = getIdentity();
    const fd = new FormData();
    if ("text" in input) fd.append("text", input.text);
    else fd.append("audio", input.audio, "clip");
    fd.append("lang", lang);
    if (nudgeOff()) fd.append("nudge", "0");
    if (token) fd.append("token", token);
    if (me.phone) fd.append("phone", me.phone);
    if (me.code) fd.append("code", me.code);
    try {
      const res = await fetch("/api/voice", { method: "POST", body: fd });
      const body = (await res.json().catch(() => ({ ok: false, reason: "error" }))) as { ok: boolean; reason?: string; request_id?: string } & Partial<VoiceDraft>;
      if (!body.ok) {
        setMessage(reasonText(body.reason ?? "error"));
        if (["off", "paused", "quota", "blocked"].includes(body.reason ?? "")) setOn(false);
        setPhase("result");
        return;
      }
      const d = body as VoiceDraft & { request_id: string; nudge?: Nudge | null };
      setNudge(d.nudge ?? null);
      try {
        sessionStorage.setItem(REQUEST_KEY, d.request_id);
      } catch {
        /* ignore */
      }
      const ready = d.lines.filter((l) => !l.needs_choice);
      if (ready.length) onAddLines(ready.map(toCartLine));
      setDraft(d);
      setPhase("result");
    } catch {
      setMessage(reasonText("error"));
      setPhase("result");
    }
  }

  function toCartLine(l: VoiceDraft["lines"][number]): CartLine {
    const it = item(l.menu_item_id);
    const options: ChosenOption[] = l.options.flatMap((o) => {
      const g = it?.options.find((x) => x.id === o.group_id);
      const c = g?.choices.find((x) => x.id === o.choice_id);
      return g && c ? [{ group_id: g.id, choice_id: c.id, group_ar: g.name_ar, group_en: g.name_en, choice_ar: c.name_ar, choice_en: c.name_en }] : [];
    });
    return { key: `${l.menu_item_id}|${options.map((o) => o.choice_id).join(",")}|${l.note}`, menu_item_id: l.menu_item_id, qty: l.qty, options, note: l.note };
  }

  function addOne(id: string, qty: number) {
    const it = item(id);
    if (!it) return;
    if (it.options.length) onPick(it);
    else onAddLines([{ key: `${id}||`, menu_item_id: id, qty, options: [], note: "" }]);
    setDraft((d) => (d ? { ...d, unsure: d.unsure.filter((u) => !u.candidates.includes(id)) } : d));
  }

  if (!on || !online) return null;

  const added = draft?.lines.filter((l) => !l.needs_choice) ?? [];
  const needChoice = draft?.lines.filter((l) => l.needs_choice) ?? [];
  const close = () => setPhase("idle");

  return (
    <>
      <button
        type="button"
        data-voice-mic
        aria-label={phase === "recording" ? t("v.stop") : t("v.talk")}
        aria-pressed={phase === "recording"}
        disabled={phase === "thinking"}
        onClick={() => (phase === "recording" ? stop() : start())}
        className={cx(
          "fixed z-40 end-4 size-14 rounded-full border-2 border-strong grid place-items-center shadow-lg transition",
          raised ? "bottom-24" : "bottom-6",
          phase === "recording" ? "bg-busy text-bg animate-pulse" : "bg-accent text-strong",
          phase === "thinking" && "opacity-70",
        )}
        style={{ marginBottom: "env(safe-area-inset-bottom, 0px)" }}
      >
        {phase === "recording" ? (
          <span className="num font-bold">{MAX_CLIP_SECONDS - seconds}</span>
        ) : (
          <svg viewBox="0 0 24 24" className="size-6" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="9" y="2" width="6" height="12" rx="3" />
            <path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8" />
          </svg>
        )}
      </button>

      {live ? (
        <button
          type="button"
          data-voice-live-button
          aria-label={t("v.live")}
          disabled={phase === "recording" || phase === "thinking"}
          onClick={() => {
            if (localStorage.getItem(CONSENT_KEY) !== "1") {
              setLiveNext(true);
              setPhase("consent");
            } else setTalking(true);
          }}
          className={cx(
            "fixed z-40 end-5 size-12 rounded-full border-2 border-strong grid place-items-center shadow-lg bg-surface text-strong",
            raised ? "bottom-40" : "bottom-[5.5rem]",
          )}
          style={{ marginBottom: "env(safe-area-inset-bottom, 0px)" }}
        >
          <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M2 12h2M6 8v8M10 5v14M14 8v8M18 10v4M22 12h-2" />
          </svg>
        </button>
      ) : null}

      {talking ? <LiveTalk
        catalog={catalog}
        token={token}
        open={talking}
        onClose={() => setTalking(false)}
        onAddLines={onAddLines}
        onPick={onPick}
        onReview={onReview}
        onUnavailable={() => setLive(false)}
      /> : null}

      <Sheet
        open={phase === "consent"}
        onClose={close}
        title={t("v.consentTitle")}
        footer={
          <Button
            variant="accent"
            size="lg"
            className="w-full"
            onClick={() => {
              localStorage.setItem(CONSENT_KEY, "1");
              setPhase("idle");
              if (liveNext) {
                setLiveNext(false);
                setTalking(true);
              } else start();
            }}
          >
            {t("v.consentOk")}
          </Button>
        }
      >
        <p className="text-sm">{t("v.consentBody")}</p>
      </Sheet>

      <Sheet
        open={phase === "thinking" || phase === "result"}
        onClose={close}
        title={phase === "thinking" ? t("v.thinking") : t("v.title")}
        footer={
          phase === "result" ? (
            <div className="grid grid-cols-2 gap-2">
              <Button onClick={() => { setPhase("idle"); start(); }}>{t("v.again")}</Button>
              <Button variant="accent" disabled={!added.length} onClick={() => { close(); onReview(); }}>{t("c.reviewOrder")}</Button>
            </div>
          ) : null
        }
      >
        {phase === "thinking" ? <p className="text-sm text-muted">{heard ? `“${heard}”` : t("v.thinkingBody")}</p> : null}
        {message ? <p className="font-semibold">{message}</p> : null}
        {draft ? (
          <div className="grid gap-3" data-voice-result>
            {draft.transcript ? <p className="text-sm text-muted">“{draft.transcript}”</p> : null}
            {draft.reply ? <p className="font-semibold">{draft.reply}</p> : null}
            {added.length ? (
              <ul className="grid gap-1 text-sm">
                {added.map((l, i) => {
                  const it = item(l.menu_item_id);
                  return it ? <li key={i}>✓ {l.qty}× {n(it)}{l.note ? ` · ${l.note}` : ""}</li> : null;
                })}
              </ul>
            ) : null}
            {needChoice.length ? (
              <div className="grid gap-2">
                <p className="text-sm font-semibold">{t("v.pickChoices")}</p>
                <div className="flex flex-wrap gap-2">
                  {needChoice.map((l, i) => {
                    const it = item(l.menu_item_id);
                    return it ? <Button key={i} size="sm" onClick={() => onPick(it)}>{l.qty}× {n(it)}</Button> : null;
                  })}
                </div>
              </div>
            ) : null}
            {draft.unsure.filter((u) => u.candidates.length).map((u, i) => (
              <div key={i} className="grid gap-2">
                <p className="text-sm font-semibold">{t("v.didYouMean", { heard: u.heard })}</p>
                <div className="flex flex-wrap gap-2">
                  {u.candidates.map((id) => {
                    const it = item(id);
                    return it ? <Button key={id} size="sm" onClick={() => addOne(id, u.qty)}>{n(it)}</Button> : null;
                  })}
                </div>
              </div>
            ))}
            {draft.sold_out.length ? (
              <p className="text-sm text-busy">{t("v.soldOut", { items: draft.sold_out.map((id) => { const it = item(id); return it ? n(it) : ""; }).filter(Boolean).join("، ") })}</p>
            ) : null}
            {nudge ? (
              <div className="grid gap-2 border-s-4 border-accent ps-3" data-voice-nudge>
                <p className="text-sm">{nudge.text}</p>
                <div className="flex flex-wrap gap-2">
                  {nudge.item_id && item(nudge.item_id) ? (
                    <Button size="sm" variant="accent" onClick={() => { addOne(nudge.item_id!, 1); setNudge(null); }}>{t("v.nudgeAdd")}</Button>
                  ) : null}
                  {nudge.kind === "event" ? (
                    <a href="/events" className="inline-flex items-center h-9 px-3 rounded-[2px] border-2 border-strong text-sm font-semibold">{t("v.nudgeEvents")}</a>
                  ) : null}
                  <Button size="sm" onClick={() => { try { sessionStorage.setItem(NUDGE_OFF_KEY, "1"); } catch { /* ignore */ } setNudge(null); }}>{t("v.nudgeNo")}</Button>
                </div>
              </div>
            ) : null}
            {draft.intent === "call_staff" ? <p className="text-sm">{t("v.callStaffHint")}</p> : null}
            <p className="text-xs text-muted">{t("v.checkNote")}</p>
          </div>
        ) : null}
      </Sheet>
    </>
  );
}
