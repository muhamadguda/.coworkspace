// The time part of a bill, written out for the receipt and the WhatsApp message:
// one row per mode the session ran in, with its start, end, duration and amount.

import type { FeeLine, FeeSegment, RoomFee } from "./billing.ts";

export type TimeLang = "ar" | "en";
export type TimeRow = { label: string; note: string; amount: number };
export type TimeWords = {
  /** "{a} – {b}" */ span: string;
  /** Shown as the end of a session that is still running. */ now: string;
  /** Label of the extra minutes added by the minimum or the rounding step. */ extra: string;
  /** "Happy hour" */ happy: string;
};

const TZ = "Africa/Cairo";
const loc = (lang: TimeLang) => (lang === "ar" ? "ar-EG-u-nu-latn" : "en-US");
const dayKey = (ms: number) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));

/** 9:15 PM, or 23 Dec 11:30 PM when the date matters. Cairo time, 12-hour clock. */
export function clockAt(ms: number, lang: TimeLang, withDate = false): string {
  const time = new Intl.DateTimeFormat(loc(lang), { timeZone: TZ, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(ms));
  if (!withDate) return time;
  const day = new Intl.DateTimeFormat(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { timeZone: TZ, day: "numeric", month: "short" }).format(new Date(ms));
  return `${day} ${time}`;
}

/** 1h 30m / 1 س 30 د, the same words as the counter screens. */
export function durationText(minutes: number, lang: TimeLang): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (lang === "ar") return h ? (r ? `${h} س ${r} د` : `${h} ساعة`) : `${r} دقيقة`;
  return h ? (r ? `${h}h ${r}m` : `${h}h`) : `${r} min`;
}

/**
 * Rows for each segment of a session, in time order, plus one for minimum / rounding minutes.
 * fee is computeRoomFee's result for the same segments; end is when the session ended, or null while it runs.
 */
export function timeRows(input: {
  segments: FeeSegment[];
  fee: Pick<RoomFee, "lines" | "extraMinutes" | "extraAmount">;
  end: string | null;
  nowMs: number;
  lang: TimeLang;
  modeName: (modeId: string) => string;
  words: TimeWords;
  money: (n: number) => string;
}): TimeRow[] {
  const { lang, words } = input;
  const segs = [...input.segments].sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
  if (!segs.length) return [];
  const endMs = input.end ? Date.parse(input.end) : input.nowMs;
  // A session that ran past midnight shows dates, so 11:30 PM to 1:00 AM reads right.
  const withDate = dayKey(Date.parse(segs[0].started_at)) !== dayKey(endMs);
  const rows: TimeRow[] = segs.map((s, i) => {
    const startMs = Date.parse(s.started_at);
    const nextMs = i + 1 < segs.length ? Date.parse(segs[i + 1].started_at) : Infinity;
    const stopMs = Math.min(s.ended_at ? Date.parse(s.ended_at) : Infinity, nextMs, endMs);
    const running = !input.end && i === segs.length - 1;
    const line: FeeLine | undefined = input.fee.lines[i];
    const minutes = line ? line.minutes : Math.max(0, (stopMs - startMs) / 60_000);
    const span = words.span.replace("{a}", clockAt(startMs, lang, withDate)).replace("{b}", running ? words.now : clockAt(stopMs, lang, withDate));
    const happy = line?.off ? ` · ${words.happy} −${input.money(line.off)}` : "";
    return { label: input.modeName(s.mode_id), note: `${span} · ${durationText(minutes, lang)}${happy}`, amount: line?.amount ?? 0 };
  });
  if (input.fee.extraMinutes > 0.5 && input.fee.extraAmount > 0) {
    rows.push({ label: words.extra, note: `+${durationText(input.fee.extraMinutes, lang)}`, amount: input.fee.extraAmount });
  }
  return rows;
}
