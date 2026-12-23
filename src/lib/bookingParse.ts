// Reads a room booking out of a chat line: which room, which day, what time, how long.
// "PlayStation room Friday 6 to 8", "عايز احجز اوضة البلايستيشن بكره من ٧ ل ١٠", "book the meeting room at 3 for 2 hours".
// Pure and rule based, so it costs nothing. What it can't read stays empty and the card asks for it.

import { normalizeSearch } from "./search.ts";
import { cairoDay, cairoToIso, cairoWeekday } from "./cairoTime.ts";

export type Room = { id: string; name_ar: string; name_en: string };
export type BookingAsk = {
  /** The customer asked to book (a booking word, or a room with a time). */
  wants: boolean;
  roomId: string | null;
  /** Cairo date "YYYY-MM-DD". */
  day: string | null;
  /** Cairo clock "HH:MM". */
  start: string | null;
  minutes: number | null;
};

const BOOK_WORDS = /(^| )(احجز|احجزلي|احجزلنا|نحجز|حجز|احجز لي|book|booking|reserve|reservation)( |$)/;
const GENERIC = new Set(["اوضه", "اوض", "غرفه", "ورك", "سبيس", "اسبيس", "workspace", "space", "room", "rooms", "the", "a", "ال"].map(normalizeSearch));
const ALIASES: Record<string, string[]> = { playstation: ["ps", "ps5", "ps4", "بلاي", "بلايستيشن", "بلايستيشن", "بلاستيشن", "play"], meeting: ["ميتنج", "ميتينج", "اجتماعات", "اجتماع"] };
const HOUR_WORDS: Record<string, number> = {
  واحده: 1, وحده: 1, اتنين: 2, اثنين: 2, تلاته: 3, ثلاثه: 3, اربعه: 4, خمسه: 5, سته: 6, سبعه: 7, تمانيه: 8, ثمانيه: 8, تسعه: 9, عشره: 10, حداشر: 11, اتناشر: 12,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, noon: 12,
};
const DAYS_AR: [RegExp, number][] = [
  [/(^| )(ال|يوم )?حد( |$)|(^| )الاحد( |$)/, 0],
  [/(^| )(ال|يوم )(اتنين|اثنين)( |$)/, 1],
  [/(^| )(ال|يوم )(تلات|ثلاثاء|تلاتاء)( |$)/, 2],
  [/(^| )(ال|يوم )(اربع|اربعاء)( |$)/, 3],
  [/(^| )(ال|يوم )خميس( |$)/, 4],
  [/(^| )(ال|يوم )جمعه( |$)/, 5],
  [/(^| )(ال|يوم )سبت( |$)/, 6],
];
const DAYS_EN = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const stem = (w: string) => normalizeSearch(w).replace(/^ال/, "").replace(/[هة]$/, "");

/** The room the words name, or null when none or more than one fits. */
export function matchRoom(norm: string, rooms: Room[]): string | null {
  const toks = norm.split(" ").map(stem);
  // A number names a room only right after "room": "اوضه ٢", "room 2" (not "at 2").
  const said = toks.filter((w, i) => (/^\d+$/.test(w) ? i > 0 && GENERIC.has(toks[i - 1]) : w.length >= 2 && !GENERIC.has(w)));
  let best: string | null = null;
  let bestScore = 0;
  let tie = false;
  for (const r of rooms) {
    const words = `${r.name_ar} ${r.name_en}`.split(/\s+/).map(stem).filter((w) => /^\d+$/.test(w) || (w.length >= 2 && !GENERIC.has(w)));
    const extra = words.flatMap((w) => Object.entries(ALIASES).filter(([k]) => w.startsWith(k)).flatMap(([, v]) => v.map(stem)));
    const all = [...words, ...extra];
    const score = [...new Set(all)].filter((n) => said.some((w) => (w.length >= 3 && n.length >= 3 ? w.startsWith(n) || n.startsWith(w) : w === n))).length;
    if (score > bestScore) {
      best = r.id;
      bestScore = score;
      tie = false;
    } else if (score && score === bestScore && best !== r.id) tie = true;
  }
  return bestScore && !tie ? best : null;
}

function dayOf(norm: string, now: Date): string | null {
  if (/(^| )بعد بكره( |$)|day after tomorrow/.test(norm)) return cairoDay(2, now);
  if (/(^| )(بكره|tomorrow)( |$)/.test(norm)) return cairoDay(1, now);
  if (/(^| )(النهارده|انهارده|النهاردا|today|tonight|الليله|دلوقتي|now)( |$)/.test(norm)) return cairoDay(0, now);
  const today = cairoWeekday(now);
  let wd = -1;
  for (const [re, d] of DAYS_AR) if (re.test(norm)) wd = d;
  if (wd < 0) {
    const m = norm.match(/(^| )(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(day|nesday|sday|urday|s)?( |$)/);
    if (m) wd = DAYS_EN.indexOf(m[2].slice(0, 3));
  }
  if (wd < 0) return null;
  return cairoDay((wd - today + 7) % 7, now);
}

type Clock = { h: number; m: number; mer: "am" | "pm" | null };
const MER = "(am|pm|a\\.m\\.|p\\.m\\.|ص|م|الصبح|صباحا|بالليل|بليل|مساء|بالمسا|المسا|العصر|المغرب|الضهر|بعد الضهر)";
const merOf = (s: string | undefined): Clock["mer"] => (!s ? null : /^(am|a\.m\.|ص|الصبح|صباحا)$/.test(s) ? "am" : "pm");
const to24 = (c: Clock, ref?: Clock): number => {
  const mer = c.mer ?? ref?.mer ?? null;
  if (c.h >= 13) return c.h;
  if (mer === "am") return c.h === 12 ? 0 : c.h;
  if (mer === "pm") return c.h === 12 ? 12 : c.h + 12;
  // No AM or PM said: a café's bookings are mostly afternoons and evenings.
  return c.h === 12 ? 12 : c.h + 12;
};

function hoursOf(norm: string): number | null {
  if (/(^| )ساعتين ونص( |$)/.test(norm)) return 150;
  if (/(^| )ساعه ونص( |$)/.test(norm)) return 90;
  if (/(^| )نص ساعه( |$)|half an hour/.test(norm)) return 30;
  if (/(^| )ساعتين( |$)/.test(norm)) return 120;
  const m = norm.match(/(\d+(?:\.\d+)?)\s*(ساعات|ساعه|hours|hour|hrs|hr|h)( |$)/);
  if (m) return Math.round(Number(m[1]) * 60);
  if (/(^| )(for an hour|for one hour|for 1 hour|ساعه واحده|ساعه بس)( |$)/.test(norm)) return 60;
  return null;
}

export function parseBooking(text: string, rooms: Room[], now = new Date()): BookingAsk {
  let norm = normalizeSearch(text).replace(/[،,؟?!.]/g, " ").replace(/\s+/g, " ");
  // Hour words to digits where a time is meant: "الساعه سته", "من سبعه لتسعه", "at six".
  norm = norm.replace(/(^| )(الساعه|من|ل|لحد|لغايه|at|from|to|till|until)\s*(\S+)/g, (all, a, b, w) => {
    const bare = w.replace(/^ل/, "");
    return HOUR_WORDS[w] != null ? `${a}${b} ${HOUR_WORDS[w]}` : HOUR_WORDS[bare] != null ? `${a}${b} ل${HOUR_WORDS[bare]}` : all;
  });
  norm = norm.replace(/(^| )ل(\d)/g, "$1ل $2");
  const roomId = matchRoom(norm, rooms);
  const day = dayOf(norm, now);

  let start: string | null = null;
  let minutes: number | null = hoursOf(norm);
  const num = "(\\d{1,2})(?::(\\d{2}))?";
  const range = new RegExp(`(?:^| )(?:من|from|between)?\\s*${num}\\s*${MER}?\\s*(?:ل|الي|لحد|لغايه|to|till|until|and|-|–)\\s*${num}\\s*${MER}?(?= |$)`);
  const single = new RegExp(`(?:^| )(?:الساعه|at|@|من|from)\\s*${num}\\s*${MER}?(?= |$)|(?:^| )${num}\\s*${MER}(?= |$)`);
  const r = norm.match(range);
  if (r && !/(ساعات|ساعه|hours?)/.test(norm.slice((r.index ?? 0) + r[0].length).slice(0, 8))) {
    const a: Clock = { h: Number(r[1]), m: Number(r[2] ?? 0), mer: merOf(r[3]) };
    const b: Clock = { h: Number(r[4]), m: Number(r[5] ?? 0), mer: merOf(r[6]) };
    if (a.h <= 23 && b.h <= 23 && a.m < 60 && b.m < 60) {
      const sa = to24(a, b);
      let eb = to24(b, a.mer ? a : undefined) * 60 + b.m;
      if (eb <= sa * 60 + a.m) eb += b.h < 12 && !b.mer && sa < 12 ? 720 : 1440;
      start = `${String(sa).padStart(2, "0")}:${String(a.m).padStart(2, "0")}`;
      const len = eb - (sa * 60 + a.m);
      if (len >= 30 && len <= 720) minutes = len;
    }
  } else {
    const s = norm.match(single);
    if (s) {
      const h = Number(s[1] ?? s[4]);
      const m = Number(s[2] ?? s[5] ?? 0);
      if (h <= 23 && m < 60) start = `${String(to24({ h, m, mer: merOf(s[3] ?? s[6]) })).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  }
  const wants = BOOK_WORDS.test(norm) || (!!roomId && (!!start || !!day));
  return { wants, roomId, day, start, minutes };
}

/** The booking's start as an ISO time, when the day and the time are both known. */
export function askStartIso(a: Pick<BookingAsk, "day" | "start">): string | null {
  return a.day && a.start ? cairoToIso(a.day, a.start) : null;
}
