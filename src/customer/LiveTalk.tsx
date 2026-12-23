"use client";

// Live two-way talk with the assistant (Gemini Live). The server mints a one-use token locked to our prompt
// and cart tools; the browser streams the mic (16 kHz PCM) straight to Google and plays the spoken replies.
// Tool calls only change this call's draft cart, which is handed to the real cart for review at the end.
// Nothing is ordered here: the customer taps Send. Nothing is recorded or kept by dots.

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { REASON_TEXT, type DraftLine } from "@/lib/voice";
import { bytesToBase64, indexFromNumbers, pcm16Base64ToFloat, runTool, toPcm16 } from "@/lib/voiceLive";
import type { CartLine, Catalog, ChosenOption, MenuItem } from "@/lib/types";
import { Button, Sheet } from "@/components/ui";
import { getIdentity } from "./local";

type Live = { sendRealtimeInput: (p: unknown) => void; sendToolResponse: (p: unknown) => void; close: () => void };
type Phase = "connecting" | "live" | "ended";

export function LiveTalk({
  catalog,
  token,
  open,
  onClose,
  onAddLines,
  onPick,
  onReview,
  onUnavailable,
}: {
  catalog: Catalog;
  token: string | null;
  open: boolean;
  onClose: () => void;
  onAddLines: (lines: CartLine[]) => void;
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
  const cartRef = useRef<DraftLine[]>([]);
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
        | { ok: boolean; reason?: string; request_id?: string; token?: string; model?: string; seconds?: number; numbers?: Record<string, string>; prices?: Record<string, number>; api_version?: string }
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

      const { GoogleGenAI, Modality } = await import("@google/genai");
      if (cancelled) return;
      const ai = new GoogleGenAI({ apiKey: body.token, httpOptions: { apiVersion: body.api_version || "v1alpha" } });
      outCtx = new AudioContext({ sampleRate: 24000 });

      const play = (b64: string) => {
        if (!outCtx) return;
        const f = pcm16Base64ToFloat(b64);
        if (!f.length) return;
        const buf = outCtx.createBuffer(1, f.length, 24000);
        buf.copyToChannel(f as Float32Array<ArrayBuffer>, 0);
        const src = outCtx.createBufferSource();
        src.buffer = buf;
        src.connect(outCtx.destination);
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
              if (sc?.outputTranscription?.text) setThem((x) => (x + sc.outputTranscription!.text).slice(-300));
              if (sc?.turnComplete) setYou("");
              const calls = m.toolCall?.functionCalls ?? [];
              if (calls.length) {
                const functionResponses = [];
                let review = false;
                for (const c of calls) {
                  const out = runTool(c.name ?? "", (c.args ?? {}) as Record<string, unknown>, cartRef.current, index, allowed, priceOf);
                  cartRef.current = out.cart;
                  if (out.review) review = true;
                  functionResponses.push({ id: c.id, name: c.name, response: out.response });
                }
                setCart(cartRef.current);
                session.current?.sendToolResponse({ functionResponses });
                if (review && cartRef.current.length) setTimeout(() => handOver(true), 2500);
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
        const pcm = toPcm16(e.inputBuffer.getChannelData(0), rate);
        session.current?.sendRealtimeInput({ audio: { data: bytesToBase64(new Uint8Array(pcm.buffer)), mimeType: "audio/pcm;rate=16000" } });
      };
      src.connect(node);
      node.connect(micCtx.destination);

      const seconds = body.seconds ?? 180;
      setLeft(seconds);
      setPhase("live");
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

  const close = () => {
    handOver(false);
    hangUp();
    onClose();
  };
  const needChoice = cart.filter((l) => l.needs_choice);

  return (
    <Sheet
      open={open}
      onClose={close}
      title={t("v.liveTitle")}
      footer={
        <div className="grid grid-cols-2 gap-2">
          <Button onClick={close}>{phase === "ended" ? t("common.close") : t("v.liveEnd")}</Button>
          <Button variant="accent" disabled={!cart.some((l) => !l.needs_choice)} onClick={() => handOver(true)}>
            {t("c.reviewOrder")}
          </Button>
        </div>
      }
    >
      <div className="grid gap-3" data-voice-live>
        <p className="text-sm text-muted">
          {phase === "connecting" ? t("v.liveConnecting") : phase === "live" ? `${t("v.liveListening")} · ${t("v.liveLeft", { s: String(left) })}` : t("v.liveEnded")}
        </p>
        {message ? <p className="font-semibold">{message}</p> : null}
        {you ? <p className="text-sm text-muted">“{you}”</p> : null}
        {them ? <p className="font-semibold">{them}</p> : null}
        {cart.length ? (
          <div className="grid gap-1">
            <p className="text-sm font-semibold">{t("v.liveCart")}</p>
            <ul className="grid gap-1 text-sm">
              {cart.map((l, i) => {
                const it = item(l.menu_item_id);
                return it ? <li key={i}>{l.needs_choice ? "…" : "✓"} {l.qty}× {n(it)}</li> : null;
              })}
            </ul>
          </div>
        ) : null}
        {phase === "ended" && needChoice.length ? (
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
        <p className="text-xs text-muted">{t("v.checkNote")}</p>
      </div>
    </Sheet>
  );
}
