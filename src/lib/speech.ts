"use client";

// The browser's own speech-to-text (Chrome, Edge, Safari). Free for us; the browser's vendor runs it.

type Result = ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
type SR = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((e: { results: Result }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
};

function ctor(): (new () => SR) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => SR; webkitSpeechRecognition?: new () => SR };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const speechSupported = () => !!ctor();

export type Listening = { stop: () => void; done: Promise<{ text: string; error?: string }> };

/** Listens once (up to maxSeconds) and resolves with the final words; onInterim shows them as they come. */
export function listen(lang: "ar" | "en", onInterim: (s: string) => void, maxSeconds = 20): Listening {
  const C = ctor();
  if (!C) return { stop: () => {}, done: Promise.resolve({ text: "", error: "unsupported" }) };
  const r = new C();
  r.lang = lang === "ar" ? "ar-EG" : "en-US";
  r.interimResults = true;
  r.continuous = false;
  r.maxAlternatives = 1;
  let final = "";
  let error: string | undefined;
  const done = new Promise<{ text: string; error?: string }>((resolve) => {
    r.onresult = (e) => {
      let all = "";
      let fin = "";
      for (let i = 0; i < e.results.length; i++) {
        all += e.results[i][0].transcript;
        if (e.results[i].isFinal) fin += e.results[i][0].transcript;
      }
      onInterim(all);
      if (fin) final = fin;
    };
    r.onerror = (e) => {
      error = e.error;
    };
    r.onend = () => {
      clearTimeout(timer);
      resolve({ text: final.trim(), error });
    };
  });
  const timer = setTimeout(() => r.stop(), maxSeconds * 1000);
  try {
    r.start();
  } catch {
    return { stop: () => {}, done: Promise.resolve({ text: "", error: "start" }) };
  }
  return { stop: () => r.stop(), done };
}
