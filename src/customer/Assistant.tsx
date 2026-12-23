"use client";

// The dots assistant on the customer menu: a bar docked under the menu (with the cart) that opens a chat.
// Customers type or speak; each message goes to /api/voice, where plain rules answer first and the model
// only gets what the rules can't. Replies only fill the cart: the customer still reviews and taps Send.
// The chat lives in this tab only (sessionStorage). dots never stores audio.

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, isNetworkError, rpc } from "@/lib/supabase";
import { isValidPhone } from "@/lib/phone";
import { MAX_CLIP_SECONDS, REASON_TEXT, type VoiceDraft } from "@/lib/voice";
import type { CartLine, Catalog, ChosenOption, MenuItem, OrderStatus } from "@/lib/types";
import { Button, Input, Pill, cx } from "@/components/ui";
import { getIdentity, type QrPlace } from "./local";
import { placeOrder } from "./placeOrder";
import { BookingCard } from "./BookingCard";
import { LiveTalk } from "./LiveTalk";
import { asksSomething, HISTORY_TURNS, TURN_CHARS, turnsToFold, type ChatState, type Turn } from "@/lib/chatMemory";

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
const REQUEST_KEY = "dots.voiceRequest";
const CHAT_KEY = "dots.chat.v1";
/** The rolling summary of older turns and the last message it covers. */
const MEMORY_KEY = "dots.chat.mem.v1";

type Nudge = { kind: "pair" | "swap" | "event" | "vip"; text: string; item_id?: string; event_id?: string };
type Msg = {
  id: string;
  who: "me" | "dots";
  text: string;
  draft?: VoiceDraft;
  added?: CartLine[];
  undone?: boolean;
  nudge?: Nudge | null;
  error?: boolean;
  /** confirm: the order summary with a Confirm button; placed: the sent order and its status. */
  kind?: "confirm" | "placed";
  orderId?: string;
  code?: string | null;
  /** A booking request sent from this message's card. */
  booked?: { id: string; code: string | null } | null;
};

// The browser's own speech-to-text, where it has one (Chrome, Edge, Safari): the words go to our rules first,
// and the model only sees them when the rules can't answer. Other browsers send the clip instead.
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
const canRecord = () => typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;
const store = {
  get: (k: string) => {
    try {
      return sessionStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      sessionStorage.setItem(k, v);
    } catch {
      /* storage blocked */
    }
  },
};
const uid = () => Math.random().toString(36).slice(2, 10);

/** After an order is sent: link it to the assistant request that drafted it (for the owner's cost per order). */
export function markVoiceSent(orderId: string) {
  const id = store.get(REQUEST_KEY);
  if (!id) return;
  try {
    sessionStorage.removeItem(REQUEST_KEY);
  } catch {
    /* ignore */
  }
  rpc("voice_mark_sent", { p_request: id, p_order: orderId }).catch(() => {});
}

function pickMime(): string {
  const prefs = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  for (const m of prefs) if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported?.(m)) return m;
  return "";
}

function DotsSays({ children, error }: { children: ReactNode; error?: boolean }) {
  return (
    <div className="flex items-start gap-2 max-w-[92%]" data-chat-dots>
      <TileMark size={30} />
      <div className={cx("min-w-0 grid gap-2 px-3 py-2 rounded-[2px] border-2 bg-surface", error ? "border-busy" : "border-line")}>{children}</div>
    </div>
  );
}

/**
 * The assistant's face: the dots tile (four corner quarter-circles and the mustard dot).
 * Listening: the dot breathes. Thinking: the corners take turns. Still when motion is reduced.
 */
export function TileMark({ size = 36, state = "idle", className }: { size?: number; state?: "idle" | "listening" | "thinking"; className?: string }) {
  return (
    <svg viewBox="0 0 40 40" width={size} height={size} className={cx("shrink-0 rounded-[2px]", `tile-mark-${state}`, className)} aria-hidden>
      <rect width="40" height="40" fill="var(--strong)" />
      <circle className="tm-c tm-c1" cx="0" cy="0" r="9.2" fill="var(--bg)" />
      <circle className="tm-c tm-c2" cx="40" cy="0" r="9.2" fill="var(--bg)" />
      <circle className="tm-c tm-c3" cx="40" cy="40" r="9.2" fill="var(--bg)" />
      <circle className="tm-c tm-c4" cx="0" cy="40" r="9.2" fill="var(--bg)" />
      <circle className="tm-dot" cx="20" cy="20" r="6.8" fill="var(--accent)" />
    </svg>
  );
}

function MicIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cx("size-5", className)} fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0M12 17v5" />
    </svg>
  );
}
function SendIcon() {
  // Points along the reading direction: flipped in Arabic.
  return (
    <svg viewBox="0 0 24 24" className="size-5 rtl:-scale-x-100" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 12h15M13 6l6 6-6 6" />
    </svg>
  );
}

export function Assistant({
  catalog,
  token,
  cartBar,
  cart,
  cartTotal,
  place,
  station,
  onAddLines,
  onRemoveLines,
  onPick,
  onReview,
  onPlaced,
  onBook,
}: {
  catalog: Catalog;
  token: string | null;
  /** The cart row, shown in the same bottom dock as the assistant bar. */
  cartBar: ReactNode;
  cart: CartLine[];
  cartTotal: number;
  place: QrPlace | null;
  station: { id: string; name: string } | null;
  /** After the customer confirms in the chat and the order is placed. */
  onPlaced: (code: string | null, orderId: string) => void;
  /** Opens the Book tab, for what the chat's card can't do (notes, group size, open-ended). */
  onBook: () => void;
  onAddLines: (lines: CartLine[]) => void;
  onRemoveLines: (lines: CartLine[]) => void;
  onPick: (item: MenuItem) => void;
  onReview: () => void;
}) {
  const { t, n, lang, money } = useI18n();
  const errText = useErrorText();
  const online = useOnline();
  const cartCount = cart.reduce((a, l) => a + l.qty, 0);
  const [placing, setPlacing] = useState(false);
  // The confirm card asks for the code after the server says it's needed, and shows its own errors.
  const [askCode, setAskCode] = useState(false);
  const [confirmErr, setConfirmErr] = useState<string | null>(null);
  const [on, setOn] = useState(false);
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [askConsent, setAskConsent] = useState(false);
  // Voice calls with Dot (Gemini Live), when the owner turned them on.
  const [live, setLive] = useState(false);
  const [calling, setCalling] = useState(false);
  const callAfterConsent = useRef(false);
  const sr = useRef<SR | null>(null);
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const finalText = useRef("");
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const loaded = useRef(false);

  const voice = typeof window !== "undefined" && (!!speechRecognition() || canRecord());

  useEffect(() => {
    let alive = true;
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

  // Restore this tab's chat once, then keep it saved.
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    const saved = store.get(CHAT_KEY);
    if (!saved) return;
    try {
      const list = JSON.parse(saved) as Msg[];
      if (Array.isArray(list)) queueMicrotask(() => setMsgs(list.slice(-40)));
    } catch {
      /* ignore a broken save */
    }
  }, []);
  useEffect(() => {
    if (loaded.current) store.set(CHAT_KEY, JSON.stringify(msgs.slice(-40)));
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: "smooth" });
  }, [msgs, busy]);

  useEffect(() => () => stopTracks(), []);

  // The chat panel: Escape closes it, the page behind doesn't scroll.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const item = (id: string) => catalog.items.find((i) => i.id === id);
  const reasonText = (r: string) => (REASON_TEXT[r] ?? REASON_TEXT.error)[lang === "ar" ? 0 : 1];
  const state: "idle" | "listening" | "thinking" = listening ? "listening" : busy ? "thinking" : "idle";

  function stopTracks() {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    rec.current?.stream.getTracks().forEach((tr) => tr.stop());
  }

  function close() {
    if (listening) stopListening(true);
    setOpen(false);
  }

  /** The call takes the whole screen; the chat comes back when it ends, with what was agreed. */
  function startCall() {
    setOpen(false);
    setCalling(true);
  }

  function openChat(listen: boolean) {
    setOpen(true);
    if (listen) startListening();
    else setTimeout(() => inputRef.current?.focus(), 50);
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

  async function send(input: { text: string } | { audio: Blob }) {
    const me = getIdentity();
    const fd = new FormData();
    // Chat memory: the turns since the last summary (at most 12), a small state object built here for free,
    // and older turns to fold into the summary once a few pile up.
    let mem: { summary?: string; through?: string } = {};
    try {
      mem = JSON.parse(store.get(MEMORY_KEY) ?? "{}") ?? {};
    } catch {
      /* start fresh */
    }
    const said = msgs.filter((m) => !m.error && m.text);
    const foldedUpTo = mem.through ? said.findIndex((m) => m.id === mem.through) + 1 : 0;
    const all: Turn[] = said.map((m) => ({ who: m.who, text: m.text.slice(0, TURN_CHARS) }));
    const history = all.slice(Math.max(foldedUpTo, all.length - HISTORY_TURNS));
    const fold = turnsToFold(all, foldedUpTo);
    const lastDots = [...said].reverse().find((m) => m.who === "dots");
    const pendingBooking = [...msgs].reverse().find((m) => m.draft?.booking && !m.booked)?.draft?.booking ?? null;
    const state: ChatState = {
      lang,
      last_intent: lastDots?.draft?.intent,
      open_question: lastDots && asksSomething(lastDots.text) ? lastDots.text.slice(0, 200) : undefined,
      cart: cart.map((l) => ({ name: n(item(l.menu_item_id)) || "", qty: l.qty })).filter((l) => l.name),
      booking: pendingBooking
        ? { room: n(catalog.places?.find((p) => p.id === pendingBooking.place_id)) || undefined, day: pendingBooking.day, start: pendingBooking.start, minutes: pendingBooking.minutes }
        : null,
      summary: mem.summary,
    };
    const foldThrough = fold.length ? said[foldedUpTo + fold.length - 1]?.id : undefined;
    const mine: Msg = { id: uid(), who: "me", text: "text" in input ? input.text : t("as.voiceNote") };
    setMsgs((x) => [...x, mine]);
    if ("text" in input) fd.append("text", input.text);
    else fd.append("audio", input.audio, "clip");
    fd.append("lang", lang);
    fd.append("history", JSON.stringify(history));
    fd.append("state", JSON.stringify(state));
    if (fold.length) fd.append("fold", JSON.stringify(fold));
    if (store.get(NUDGE_OFF_KEY) === "1") fd.append("nudge", "0");
    if (token) fd.append("token", token);
    if (me.phone) fd.append("phone", me.phone);
    if (me.code) fd.append("code", me.code);
    setBusy(true);
    try {
      const res = await fetch("/api/voice", { method: "POST", body: fd });
      const body = (await res.json().catch(() => ({ ok: false, reason: "error" }))) as { ok: boolean; reason?: string; request_id?: string } & Partial<VoiceDraft>;
      if (!body.ok) {
        setMsgs((x) => [...x, { id: uid(), who: "dots", text: reasonText(body.reason ?? "error"), error: true }]);
        if (["off", "paused", "quota", "blocked"].includes(body.reason ?? "")) setOn(false);
        return;
      }
      const d = body as VoiceDraft & { request_id: string; nudge?: Nudge | null; summary?: string; folded?: number };
      store.set(REQUEST_KEY, d.request_id);
      if (d.summary && foldThrough) store.set(MEMORY_KEY, JSON.stringify({ summary: d.summary, through: foldThrough }));
      const added = d.lines.filter((l) => !l.needs_choice).map(toCartLine);
      if (added.length) onAddLines(added);
      setMsgs((x) => {
        const next = x.slice();
        // A voice clip shows what was heard in place of "Voice message".
        if (!("text" in input) && d.transcript) next[next.findIndex((m) => m.id === mine.id)] = { ...mine, text: d.transcript };
        next.push({ id: uid(), who: "dots", text: d.reply, draft: d, added, nudge: d.nudge ?? null });
        // Lines went into the cart: show the order to confirm. The customer's tap places it, never the assistant.
        if (added.length) next.push({ id: uid(), who: "dots", text: "", kind: "confirm" });
        return next;
      });
    } catch {
      setMsgs((x) => [...x, { id: uid(), who: "dots", text: reasonText("error"), error: true }]);
    } finally {
      setBusy(false);
    }
  }

  function submit(e?: React.FormEvent) {
    e?.preventDefault();
    const said = text.replace(/\s+/g, " ").trim().slice(0, 300);
    if (!said || busy) return;
    setText("");
    send({ text: said });
  }

  async function startListening() {
    if (busy || listening) return;
    if (localStorage.getItem(CONSENT_KEY) !== "1") {
      setAskConsent(true);
      return;
    }
    finalText.current = "";
    const SRClass = speechRecognition();
    const tick = () => {
      setSeconds(0);
      timer.current = setInterval(() => {
        setSeconds((x) => {
          if (x + 1 >= MAX_CLIP_SECONDS) stopListening(false);
          return x + 1;
        });
      }, 1000);
    };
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
        setText(all);
        if (fin) finalText.current = fin;
      };
      r.onerror = (e) => {
        if (e.error === "not-allowed" || e.error === "service-not-allowed") setMsgs((x) => [...x, { id: uid(), who: "dots", text: t("v.micDenied"), error: true }]);
      };
      r.onend = () => {
        stopTracks();
        setListening(false);
        sr.current = null;
        const said = finalText.current.trim();
        if (said) {
          setText("");
          send({ text: said.slice(0, 300) });
        }
      };
      sr.current = r;
      try {
        r.start();
      } catch {
        return;
      }
      setListening(true);
      tick();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
      const mime = pickMime();
      const r = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 24000 } : undefined);
      chunks.current = [];
      r.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
      r.onstop = () => {
        const blob = new Blob(chunks.current, { type: r.mimeType || mime || "audio/webm" });
        if (blob.size >= 1500) send({ audio: blob });
      };
      rec.current = r;
      r.start();
      setListening(true);
      tick();
    } catch {
      setMsgs((x) => [...x, { id: uid(), who: "dots", text: t("v.micDenied"), error: true }]);
    }
  }

  /** Stop listening; `cancel` drops what was heard instead of sending it. */
  function stopListening(cancel: boolean) {
    if (sr.current) {
      if (cancel) {
        finalText.current = "";
        sr.current.abort();
      } else sr.current.stop();
      if (timer.current) clearInterval(timer.current);
      timer.current = null;
      return;
    }
    if (rec.current?.state === "recording") {
      if (cancel) chunks.current = [];
      rec.current.stop();
    }
    stopTracks();
    setListening(false);
  }

  function undo(m: Msg) {
    if (!m.added?.length || m.undone) return;
    onRemoveLines(m.added);
    setMsgs((x) => x.map((y) => (y.id === m.id ? { ...y, undone: true } : y)));
  }

  function addOne(id: string, qty: number, quiet = false) {
    const it = item(id);
    if (!it) return;
    if (it.options.length) {
      onPick(it);
      return;
    }
    const line: CartLine = { key: `${id}||`, menu_item_id: id, qty, options: [], note: "" };
    onAddLines([line]);
    if (!quiet) setMsgs((x) => [...x, { id: uid(), who: "dots", text: t("as.added"), added: [line] }]);
  }

  /** The newest confirm card is the live one; older ones fold away. */
  const lastConfirm = [...msgs].reverse().find((m) => m.kind === "confirm")?.id;
  const lastIsConfirm = msgs.length > 0 && msgs[msgs.length - 1].kind === "confirm";

  function askConfirm() {
    setMsgs((x) => [...x, { id: uid(), who: "dots", text: "", kind: "confirm" }]);
  }

  /** The customer tapped Confirm, with the phone and code typed on the card (or saved on this phone). */
  async function confirmOrder(phone: string, code: string) {
    const me = getIdentity();
    const toStation = !!station;
    if (!cart.length || placing) return;
    setConfirmErr(null);
    if (!isValidPhone(phone)) {
      setConfirmErr(t("err.bad_phone"));
      return;
    }
    const c6 = /^\d{6}$/.test(code.trim()) ? code.trim() : null;
    if (toStation && !c6) {
      setAskCode(true);
      setConfirmErr(t("stn.needCode"));
      return;
    }
    setPlacing(true);
    try {
      const res = await placeOrder({ orderId: crypto.randomUUID(), cart, place, phone, code: c6, name: me.name, note: "", toStation });
      setAskCode(false);
      setMsgs((x) => [...x.filter((m) => m.kind !== "confirm"), { id: uid(), who: "dots", text: "", kind: "placed", orderId: res.orderId, code: res.customerCode }]);
      onPlaced(res.customerCode, res.orderId);
    } catch (e) {
      const c = isNetworkError(e) ? "network" : errorCode(e);
      // A known number needs its code; ask for it right here.
      if (c === "code_required" || c === "customer_not_found") setAskCode(true);
      setConfirmErr(errText(c));
    } finally {
      setPlacing(false);
    }
  }

  const showBar = on && online;
  const dock = cartBar || showBar;

  return (
    <>
      {dock ? (
        <div data-bottom-bar className="fixed inset-x-0 bottom-0 z-30 border-t-2 border-strong bg-bg" style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}>
          {cartBar}
          {showBar ? (
            <div className={cx(cartBar ? "border-t-2 border-line" : "")}>
              <div className="mx-auto max-w-3xl flex items-stretch gap-2 py-2" style={{ paddingInline: "max(16px, env(safe-area-inset-left, 0px))" }}>
                <button
                  type="button"
                  data-assistant-bar
                  onClick={() => openChat(false)}
                  aria-label={t("as.openChat")}
                  className="flex-1 min-w-0 h-12 flex items-center gap-3 ps-1.5 pe-3 rounded-[2px] border-2 border-strong bg-surface text-start hover:bg-surface-2"
                >
                  <TileMark size={36} state={state} />
                  <span className="truncate text-[15px] text-muted">{msgs.length ? msgs[msgs.length - 1].text : t("as.ask")}</span>
                </button>
                {voice ? (
                  <button
                    type="button"
                    data-voice-mic
                    onClick={() => openChat(true)}
                    aria-label={t("as.talk")}
                    className="size-12 shrink-0 grid place-items-center rounded-[2px] border-2 border-strong bg-strong text-bg hover:opacity-90"
                  >
                    <MicIcon />
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {calling ? (
        <LiveTalk
          catalog={catalog}
          token={token}
          open={calling}
          onClose={() => {
            setCalling(false);
            setOpen(true);
          }}
          onAddLines={(lines) => {
            onAddLines(lines);
            // What the call put in the cart shows here, ready for the customer's Confirm.
            setMsgs((x) => [...x, { id: uid(), who: "dots", text: t("as.callAdded"), added: lines }, { id: uid(), who: "dots", text: "", kind: "confirm" }]);
          }}
          onBooking={(booking) => {
            // The call's booking lands as the same card the chat uses; nothing is sent until the customer taps it.
            const d: VoiceDraft = { transcript: "", language: lang === "en" ? "en" : "ar", intent: "rooms", reply: "", flag: "none", lines: [], unsure: [], sold_out: [], show: [], booking };
            setMsgs((x) => [...x, { id: uid(), who: "dots", text: t("as.callBooking"), draft: d }]);
          }}
          onPick={onPick}
          onReview={() => setOpen(true)}
          onUnavailable={() => setLive(false)}
        />
      ) : null}

      {open ? (
        <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/45" onMouseDown={(e) => e.target === e.currentTarget && close()}>
          <div
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={t("as.name")}
            data-assistant-chat
            className="bg-bg w-full sm:max-w-lg h-[92dvh] sm:h-[80dvh] flex flex-col border-2 border-strong rounded-t-[6px] sm:rounded-[2px]"
            style={{ paddingBottom: "env(safe-area-inset-bottom, 0px)" }}
          >
            <div className="tile-stripe flex items-center gap-3 px-3 py-2.5 border-b-2 border-line">
              <TileMark size={40} state={state} />
              <div className="grid min-w-0 flex-1">
                <span className="font-display text-lg font-bold leading-tight">{t("as.name")}</span>
                <span className="text-xs text-muted truncate" aria-live="polite">
                  {listening ? t("as.listening") : busy ? t("as.thinking") : t("as.knows")}
                </span>
              </div>
              {live && online ? (
                <button
                  type="button"
                  data-voice-call
                  onClick={() => {
                    if (localStorage.getItem(CONSENT_KEY) !== "1") {
                      callAfterConsent.current = true;
                      setAskConsent(true);
                    } else startCall();
                  }}
                  disabled={busy || listening || calling}
                  aria-label={t("v.live")}
                  className="h-9 px-2.5 shrink-0 flex items-center gap-1.5 rounded-[2px] border-2 border-strong bg-surface text-sm font-semibold disabled:opacity-50"
                >
                  <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                    <path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z" />
                  </svg>
                  <span className="hidden min-[400px]:inline">{t("v.live")}</span>
                </button>
              ) : null}
              {cartCount > 0 ? (
                <Button size="sm" variant="accent" onClick={() => { close(); onReview(); }}>
                  {t("as.review")} <span className="num">{cartCount}</span>
                </Button>
              ) : null}
              <button type="button" onClick={close} className="size-9 shrink-0 grid place-items-center rounded-[2px] hover:bg-surface-2 text-xl" aria-label={t("common.close")}>
                ×
              </button>
            </div>

            <div ref={listRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-4" aria-live="polite">
              <div className="grid gap-3">
                <DotsSays>
                  <p>{t("as.hello")}</p>
                  <p className="text-xs text-muted">{t("as.privacy")}</p>
                </DotsSays>
                {!msgs.length ? (
                  <div className="flex flex-wrap gap-2 ps-10">
                    {(["as.try1", "as.try2", "as.try3"] as const).map((k) => (
                      <button key={k} type="button" disabled={busy} onClick={() => send({ text: t(k) })} className="h-9 px-3 rounded-[2px] border-2 border-line bg-surface text-sm font-semibold hover:border-strong">
                        {t(k)}
                      </button>
                    ))}
                  </div>
                ) : null}
                {msgs.map((m) =>
                  m.who === "me" ? (
                    <p key={m.id} className="justify-self-end max-w-[82%] px-3 py-2 rounded-[2px] bg-strong text-bg whitespace-pre-wrap break-words" data-chat-me>
                      {m.text}
                    </p>
                  ) : m.kind === "confirm" ? (
                    m.id === lastConfirm && cart.length ? (
                      <ConfirmCard key={m.id} cart={cart} total={cartTotal} place={place} placing={placing} askCode={askCode || !!station} error={confirmErr} onConfirm={confirmOrder} onEdit={() => { close(); onReview(); }} item={item} />
                    ) : null
                  ) : m.kind === "placed" ? (
                    <PlacedCard key={m.id} orderId={m.orderId!} code={m.code ?? null} />
                  ) : m.draft?.booking ? (
                    <div key={m.id} className="grid gap-2">
                      <DotsSays error={m.error}>{reply(m)}</DotsSays>
                      <BookingCard
                        catalog={catalog}
                        ask={m.draft.booking}
                        sent={m.booked ?? null}
                        onSent={(b) => setMsgs((x) => x.map((y) => (y.id === m.id ? { ...y, booked: b } : y)))}
                        onMore={() => { close(); onBook(); }}
                      />
                    </div>
                  ) : (
                    <DotsSays key={m.id} error={m.error}>
                      {reply(m)}
                    </DotsSays>
                  ),
                )}
                {busy ? (
                  <DotsSays>
                    <span role="status" aria-label={t("as.thinking")} className="dot-typing" data-chat-typing>
                      <i />
                      <i />
                      <i />
                    </span>
                  </DotsSays>
                ) : null}
              </div>
            </div>

            {cartCount > 0 && !lastIsConfirm && !busy ? (
              <div className="border-t-2 border-line px-3 py-2 flex items-center justify-between gap-3 bg-surface" data-chat-order-strip>
                <span className="text-sm">
                  {t("c.cartCount", { n: cartCount })} · <span className="num font-bold">{money(cartTotal)}</span>
                </span>
                <Button size="sm" variant="accent" onClick={askConfirm}>{t("as.orderNow")}</Button>
              </div>
            ) : null}

            {askConsent ? (
              <div className="border-t-2 border-line px-3 py-3 grid gap-2 bg-surface">
                <p className="font-semibold">{t("v.consentTitle")}</p>
                <p className="text-sm">{t("v.consentBody")}</p>
                <div className="flex gap-2 justify-end">
                  <Button size="sm" onClick={() => setAskConsent(false)}>{t("common.cancel")}</Button>
                  <Button size="sm" variant="accent" onClick={() => { localStorage.setItem(CONSENT_KEY, "1"); setAskConsent(false); if (callAfterConsent.current) { callAfterConsent.current = false; startCall(); } else startListening(); }}>
                    {t("v.consentOk")}
                  </Button>
                </div>
              </div>
            ) : null}

            <form onSubmit={submit} className="border-t-2 border-strong px-3 pt-3 pb-2 flex flex-col gap-1.5">
              <div className="flex items-stretch gap-2">
                {voice ? (
                  <button
                    type="button"
                    onClick={() => (listening ? stopListening(false) : startListening())}
                    aria-label={listening ? t("as.stop") : t("as.talk")}
                    aria-pressed={listening}
                    disabled={busy}
                    className={cx(
                      "size-12 shrink-0 grid place-items-center rounded-[2px] border-2 disabled:opacity-45",
                      listening ? "bg-busy border-busy text-white" : "bg-surface border-strong text-ink hover:bg-surface-2",
                    )}
                  >
                    {listening ? <span className="num font-bold">{MAX_CLIP_SECONDS - seconds}</span> : <MicIcon />}
                  </button>
                ) : null}
                <input
                  ref={inputRef}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  readOnly={listening}
                  maxLength={300}
                  enterKeyHint="send"
                  dir="auto"
                  placeholder={listening ? t("as.listening") : t("as.placeholder")}
                  aria-label={t("as.ask")}
                  className="flex-1 w-0 min-w-0 h-12 px-3 rounded-[2px] border-2 border-strong bg-surface text-[16px] outline-none focus-visible:outline-3 focus-visible:outline-accent"
                />
                <button
                  type="submit"
                  disabled={!text.trim() || busy || listening}
                  aria-label={t("as.send")}
                  className="size-12 shrink-0 grid place-items-center rounded-[2px] border-2 border-strong bg-accent text-accent-ink disabled:opacity-45"
                >
                  <SendIcon />
                </button>
              </div>
              <p className="text-xs text-muted">{t("as.ordered")}</p>
            </form>
          </div>
        </div>
      ) : null}
    </>
  );

  function reply(m: Msg) {
    const d = m.draft;
    const needChoice = d?.lines.filter((l) => l.needs_choice) ?? [];
    return (
      <>
        {m.text ? <p className="whitespace-pre-wrap break-words">{m.text}</p> : null}
        {d?.show?.length ? (
          <div className="flex gap-2 overflow-x-auto no-scrollbar -mx-1 px-1 pb-1" data-chat-items>
            {d.show.map((id) => {
              const it = item(id);
              return it ? <ItemTile key={id} it={it} qty={cart.filter((l) => l.menu_item_id === id).reduce((a, l) => a + l.qty, 0)} onAdd={() => addOne(id, 1, true)} onLess={() => onRemoveLines([{ key: `${id}||`, menu_item_id: id, qty: 1, options: [], note: "" }])} onPick={() => onPick(it)} /> : null;
            })}
          </div>
        ) : null}
        {m.added?.length ? (
          <div className={cx("grid gap-1 border-t-2 border-dashed border-line pt-2", m.undone && "opacity-50 line-through")}>
            <ul className="grid gap-1 text-sm">
              {m.added.map((l) => {
                const it = item(l.menu_item_id);
                return it ? (
                  <li key={l.key}>
                    <span className="num">{l.qty}×</span> {n(it)}
                    {l.options.length ? <span className="text-muted"> ({l.options.map((o) => n({ name_ar: o.choice_ar, name_en: o.choice_en })).join("، ")})</span> : null}
                  </li>
                ) : null;
              })}
            </ul>
            {m.undone ? (
              <span className="text-xs no-underline">{t("as.undone")}</span>
            ) : (
              <button type="button" onClick={() => undo(m)} className="justify-self-start text-sm font-semibold underline">
                {t("as.undo")}
              </button>
            )}
          </div>
        ) : null}
        {needChoice.length ? (
          <div className="grid gap-2">
            <p className="text-sm font-semibold">{t("v.pickChoices")}</p>
            <div className="flex flex-wrap gap-2">
              {needChoice.map((l, i) => {
                const it = item(l.menu_item_id);
                return it ? (
                  <Button key={i} size="sm" onClick={() => onPick(it)}>
                    <span className="num">{l.qty}×</span> {n(it)}
                  </Button>
                ) : null;
              })}
            </div>
          </div>
        ) : null}
        {d?.unsure.filter((u) => u.candidates.length).map((u, i) => (
          <div key={i} className="grid gap-2">
            <p className="text-sm font-semibold">{t("v.didYouMean", { heard: u.heard })}</p>
            <div className="flex flex-wrap gap-2">
              {u.candidates.map((id) => {
                const it = item(id);
                return it ? (
                  <Button key={id} size="sm" onClick={() => addOne(id, u.qty)}>
                    {n(it)}
                  </Button>
                ) : null;
              })}
            </div>
          </div>
        ))}
        {d?.sold_out.length ? (
          <p className="text-sm text-busy">
            {t("v.soldOut", { items: d.sold_out.map((id) => { const it = item(id); return it ? n(it) : ""; }).filter(Boolean).join("، ") })}
          </p>
        ) : null}
        {m.nudge ? (
          <div className="grid gap-2 border-s-4 border-accent ps-3" data-voice-nudge>
            <p className="text-sm">{m.nudge.text}</p>
            <div className="flex flex-wrap gap-2">
              {m.nudge.item_id && item(m.nudge.item_id) ? (
                <Button size="sm" variant="accent" onClick={() => { addOne(m.nudge!.item_id!, 1); setMsgs((x) => x.map((y) => (y.id === m.id ? { ...y, nudge: null } : y))); }}>
                  {t("v.nudgeAdd")}
                </Button>
              ) : null}
              {m.nudge.kind === "event" ? (
                <a href="/events" className="inline-flex items-center h-9 px-3 rounded-[2px] border-2 border-strong text-sm font-semibold">
                  {t("v.nudgeEvents")}
                </a>
              ) : null}
              <Button size="sm" onClick={() => { store.set(NUDGE_OFF_KEY, "1"); setMsgs((x) => x.map((y) => (y.id === m.id ? { ...y, nudge: null } : y))); }}>
                {t("v.nudgeNo")}
              </Button>
            </div>
          </div>
        ) : null}
        {d?.intent === "call_staff" ? <p className="text-sm">{t("v.callStaffHint")}</p> : null}
      </>
    );
  }
}

/** A menu item inside the chat, drawn from live menu data (never from the model's words). */
function ItemTile({ it, qty, onAdd, onLess, onPick }: { it: MenuItem; qty: number; onAdd: () => void; onLess: () => void; onPick: () => void }) {
  const { t, n, money } = useI18n();
  const out = it.available === false;
  return (
    <div className={cx("w-36 shrink-0 grid gap-1.5 rounded-[2px] border-2 border-line bg-bg p-1.5", out && "opacity-60")} data-chat-item>
      {it.image_url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={it.image_url} alt="" className="h-20 w-full object-cover rounded-[2px]" loading="lazy" />
      ) : (
        <div aria-hidden className="h-20 w-full rounded-[2px] tile-pattern" />
      )}
      <span className="text-sm font-semibold leading-snug line-clamp-2 min-h-[2.5em]">{n(it)}</span>
      <div className="flex items-center justify-between gap-1">
        <span className="num text-sm font-bold">{money(it.price)}</span>
        {out ? (
          <Pill tone="busy">{t("c.soldOut")}</Pill>
        ) : it.options.length ? (
          <Button size="sm" variant={qty ? "primary" : "accent"} onClick={onPick} aria-label={`${t("common.add")} ${n(it)}`}>
            {qty ? <span className="num">{qty}</span> : null}+
          </Button>
        ) : qty ? (
          <div className="flex items-center" dir="ltr">
            <button type="button" onClick={onLess} aria-label={`− ${n(it)}`} className="size-8 grid place-items-center rounded-[2px] border-2 border-strong bg-surface font-bold">−</button>
            <span className="num w-6 text-center font-bold">{qty}</span>
            <button type="button" onClick={onAdd} aria-label={`+ ${n(it)}`} className="size-8 grid place-items-center rounded-[2px] border-2 border-strong bg-strong text-bg font-bold">+</button>
          </div>
        ) : (
          <Button size="sm" variant="accent" onClick={onAdd} aria-label={`${t("common.add")} ${n(it)}`}>+</Button>
        )}
      </div>
    </div>
  );
}

/** The order to confirm, read from the live cart. Only the customer's tap on Confirm places it. */
function ConfirmCard({ cart, total, place, placing, askCode, error, onConfirm, onEdit, item }: { cart: CartLine[]; total: number; place: QrPlace | null; placing: boolean; askCode: boolean; error: string | null; onConfirm: (phone: string, code: string) => void; onEdit: () => void; item: (id: string) => MenuItem | undefined }) {
  const { t, n, money } = useI18n();
  const [me] = useState(() => getIdentity());
  const [phone, setPhone] = useState(me.phone);
  const [code, setCode] = useState(me.code);
  const savedPhone = isValidPhone(me.phone);
  return (
    <div className="ms-9 grid gap-3 rounded-[2px] border-2 border-strong bg-surface p-3" data-chat-confirm>
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-display text-lg font-bold">{t("as.confirmTitle")}</span>
        <span className="text-xs text-muted">{place ? t("c.orderingFrom", { place: n(place) }) : t("as.pickup")}</span>
      </div>
      <ul className="grid gap-1.5 text-sm">
        {cart.map((l) => {
          const it = item(l.menu_item_id);
          return it ? (
            <li key={l.key} className="flex justify-between gap-3">
              <span className="min-w-0">
                <span className="num">{l.qty}×</span> {n(it)}
                {l.options.length ? <span className="text-muted"> ({l.options.map((o) => n({ name_ar: o.choice_ar, name_en: o.choice_en })).join("، ")})</span> : null}
              </span>
              <span className="num shrink-0">{money(Number(it.price) * l.qty)}</span>
            </li>
          ) : null;
        })}
      </ul>
      <div className="flex justify-between gap-3 border-t-2 border-dashed border-line pt-2 font-bold">
        <span>{t("common.total")}</span>
        <span className="num">{money(total)}</span>
      </div>
      {savedPhone && !askCode ? (
        <p className="text-xs text-muted">{t("as.confirmAs", { phone: `•••${me.phone.slice(-3)}` })}</p>
      ) : (
        <div className="grid gap-2">
          {!savedPhone ? (
            <Input type="tel" inputMode="tel" dir="ltr" autoComplete="tel" aria-label={t("common.phone")} placeholder={t("common.phone")} value={phone} onChange={(e) => setPhone(e.target.value)} data-chat-confirm-phone />
          ) : null}
          {askCode ? (
            <Input numeric dir="ltr" maxLength={6} aria-label={t("common.code")} placeholder={t("common.code")} value={code} onChange={(e) => setCode(e.target.value)} data-chat-confirm-code />
          ) : null}
          <p className="text-xs text-muted">{askCode ? t("as.codeHint") : t("as.phoneHint")}</p>
        </div>
      )}
      {error ? <p className="text-sm text-busy" role="alert">{error}</p> : null}
      <div className="grid grid-cols-[1fr_auto] gap-2">
        <Button variant="accent" size="lg" busy={placing} onClick={() => onConfirm(savedPhone ? me.phone : phone, code)} data-chat-confirm-button>
          {t("as.confirm")}
        </Button>
        <Button size="lg" onClick={onEdit}>{t("as.edit")}</Button>
      </div>
    </div>
  );
}

/** After the order is placed: its status, kept fresh while the chat is open. */
function PlacedCard({ orderId, code }: { orderId: string; code: string | null }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<OrderStatus>("new");
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const res = await rpc<{ id: string; status: OrderStatus }[]>("customer_order_status", { p_ids: [orderId] });
        const s = res.find((r) => r.id === orderId)?.status;
        if (alive && s) setStatus(s);
      } catch {
        /* keep the last status */
      }
    };
    void tick();
    const id = setInterval(tick, 8000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [orderId]);
  const tone = status === "new" ? "warn" : status === "accepted" ? "accent" : status === "served" ? "free" : "busy";
  return (
    <div className="ms-9 grid gap-2 rounded-[2px] border-2 border-free bg-surface p-3" data-chat-placed>
      <div className="flex items-center justify-between gap-3">
        <span className="font-display text-lg font-bold">{t("as.placed")}</span>
        <Pill tone={tone}>{t(`c.status.${status}` as const)}</Pill>
      </div>
      <p className="text-sm text-muted">{t("as.placedHint")}</p>
      {code ? (
        <div className="grid gap-0.5 text-center border-2 border-strong rounded-[2px] p-2">
          <span className="text-xs text-muted">{t("c.yourCodeIs")}</span>
          <span className="num text-3xl font-bold tracking-[0.3em]">{code}</span>
          <span className="text-xs">{t("c.keepCode")}</span>
        </div>
      ) : null}
    </div>
  );
}
