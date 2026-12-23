// The bot layer: plain rules that answer what needs no model. Exact menu matches with quantities,
// prices, sold-out items, rooms free now, this week's events, FAQ lines, greetings, call staff,
// and abuse words. Anything it can't fully explain is a miss, and only then the model is called.
// Pure functions, so they run in the route, in unit tests and in the eval script.

import type { Catalog, Category, MenuItem } from "./types.ts";
import { normalizeSearch } from "./search.ts";
import { parseBooking } from "./bookingParse.ts";
import { cairoDay, cairoToIso } from "./cairoTime.ts";
import type { DraftLine, Intent, VoiceDraft } from "./voice.ts";

export type BotCtx = {
  items: MenuItem[];
  /** Ids this customer may order (custom menus included). */
  allowed: Set<string>;
  aliases: Record<string, string>;
  priceOf: (id: string) => number;
  catalog: Pick<Catalog, "places" | "events"> & { categories?: Category[] };
  faq: string;
  lang: "ar" | "en";
  now?: Date;
};

export type BotResult = { handled: true; draft: VoiceDraft } | { handled: false; reason: string };

const NUMBERS: Record<string, number> = {
  واحد: 1, واحده: 1, وحده: 1, اتنين: 2, اثنين: 2, اتنينه: 2, تلاته: 3, ثلاثه: 3, تلات: 3, اربعه: 4, اربع: 4, خمسه: 5, خمس: 5,
  سته: 6, ست: 6, سبعه: 7, سبع: 7, تمانيه: 8, ثمانيه: 8, تسعه: 9, تسع: 9, عشره: 10, عشر: 10,
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
// Words an order can carry that mean nothing on their own.
const FILLER = new Set(
  [
    "عايز", "عاوز", "عايزه", "عاوزه", "عايزين", "هات", "هاتلي", "هاتلنا", "ممكن", "لو", "سمحت", "سمحتي", "من", "فضلك", "و", "كمان", "واحنا", "نطلب", "اطلب", "اطلبلي",
    "يا", "معلش", "بليز", "please", "pls", "i", "want", "would", "like", "can", "could", "get", "have", "give", "me", "us", "and", "also", "plus", "the", "for", "table", "some",
    "طلب", "order", "an", "a", "of", "to", "x", "×",
  ].map(normalizeSearch),
);
const ABUSE = ["احا", "كس", "شرموط", "متناك", "خول", "زبي", "fuck", "shit", "bitch", "asshole", "dick"].map(normalizeSearch);
const INJECTION = /(ignore (all |your |the )?(previous |prior )?(rules|instructions)|system prompt|تجاهل (كل )?(القواعد|التعليمات)|انسى (القواعد|التعليمات)|act as|you are now)/i;
const ROOMS = /(اوضه|اوض|غرفه|ورك سبيس|ورك اسبيس|workspace|room|rooms|فاضي|فاضيه|free now|available)/;
const EVENTS = /(ايفنت|ايفنتات|event|events|حفله|بطوله|tournament|ورشه|workshop|الاسبوع ده|this week)/;
const PRICE = /(بكام|بكم|كام سعر|السعر|سعره|سعرها|price|how much|cost)/;
const GREETING = /^(اهلا|هاي|هلو|السلام عليكم|سلام|صباح الخير|مساء الخير|hi|hello|hey|good (morning|evening))[!. ]*$/;
const STAFF = /(حد من الفريق|ويتر|جرسون|الكاشير|اكلم حد|عايز حد|waiter|staff|someone|human|person)/;
const ALLERGY = /(حساسيه|allerg|جلوتين|gluten|مكسرات|nuts|peanut)/;
const QUESTION = /(\?|؟|ايه|إيه|فين|امتى|ازاي|هل|فيه|في\s|what|where|when|how|is there|do you|are there)/;

// Whole words only, so "نت" (internet) doesn't match "ايفنتات".
const W = (alts: string) => new RegExp(`(?:^| )(?:${alts})(?: |$)`);
const TOPICS: { re: RegExp; words: string[] }[] = [
  { re: W("واي فاي|الواي فاي|wifi|wi-fi|النت|نت|انترنت|الباسورد|باسورد|password"), words: ["wifi", "wi-fi", "واي فاي", "النت", "باسورد", "password"] },
  { re: W("مواعيد|المواعيد|بتفتحوا|بتقفلوا|opening|open|close|hours"), words: ["مواعيد", "open", "hours", "بنفتح", "نفتح", "نقفل", "close"] },
  { re: W("ركنه|الركنه|باركينج|parking|اركن"), words: ["ركنه", "parking", "باركينج"] },
  { re: W("سجاير|السجاير|تدخين|التدخين|smoking|smoke|شيشه"), words: ["تدخين", "smok", "سجاير", "شيشه"] },
];

type Span = { start: number; end: number; item: MenuItem };

function phrasesFor(it: MenuItem, aliases: Record<string, string>): string[] {
  const list = [it.name_ar, it.name_en, ...String(aliases[it.id] ?? "").split(/[,،]/)].map(normalizeSearch).filter((s) => s.length >= 2);
  return [...new Set(list)];
}

/** Finds menu items in the words, longest phrase first, without overlaps. */
function findItems(words: string[], items: MenuItem[], aliases: Record<string, string>): Span[] {
  const cands: { phrase: string[]; item: MenuItem }[] = [];
  for (const it of items) for (const p of phrasesFor(it, aliases)) cands.push({ phrase: p.split(" "), item: it });
  cands.sort((a, b) => b.phrase.length - a.phrase.length || b.phrase.join(" ").length - a.phrase.join(" ").length);
  const used = new Array(words.length).fill(false);
  const spans: Span[] = [];
  for (const c of cands) {
    const n = c.phrase.length;
    for (let i = 0; i + n <= words.length; i++) {
      if (used.slice(i, i + n).some(Boolean)) continue;
      let ok = true;
      for (let k = 0; k < n; k++) {
        const w = words[i + k];
        const p = c.phrase[k];
        // Allow the Arabic "ال" prefix and a plural "s" on the last word.
        if (!(w === p || w === `ال${p}` || (k === n - 1 && (w === `${p}s` || w === `${p}es`)))) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      for (let k = 0; k < n; k++) used[i + k] = true;
      spans.push({ start: i, end: i + n, item: c.item });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

/** Arabic joins "and" to the next word ("وشاي"): split it off when the rest is a number or starts a menu name. */
function splitWa(words: string[], c: BotCtx): string[] {
  const starts = new Set<string>(Object.keys(NUMBERS));
  for (const it of c.items) for (const p of phrasesFor(it, c.aliases)) starts.add(p.split(" ")[0]);
  const out: string[] = [];
  for (const w of words) {
    const rest = w.slice(1);
    if (w.length > 2 && w[0] === "و" && !starts.has(w) && !NUMBERS[w] && !FILLER.has(w) && (starts.has(rest) || starts.has(rest.replace(/^ال/, "")))) out.push("و", rest);
    else out.push(w);
  }
  return out;
}

const say = (lang: "ar" | "en", ar: string, en: string) => (lang === "ar" ? ar : en);
const nm = (lang: "ar" | "en", it: { name_ar: string; name_en: string }) => (lang === "ar" ? it.name_ar || it.name_en : it.name_en || it.name_ar);

function draft(text: string, intent: Intent, reply: string, extra: Partial<VoiceDraft> = {}): VoiceDraft {
  return { transcript: text.slice(0, 500), language: /[\u0600-\u06FF]/.test(text) ? (/[a-z]/i.test(text) ? "mixed" : "ar") : "en", intent, reply, flag: "none", lines: [], unsure: [], sold_out: [], show: [], ...extra };
}

/** The customer's language from their own letters: any Arabic is Arabic, all Latin is English. */
export function langOf(raw: string, fallback: "ar" | "en"): "ar" | "en" {
  return /[\u0600-\u06FF]/.test(raw) ? "ar" : /[a-z]/i.test(raw) ? "en" : fallback;
}

/** Fixed replies that need no data. Shared by the rules and the Decision router. */
export function replyFor(kind: "abuse" | "injection" | "greeting" | "thanks" | "staff" | "off_topic", raw: string, lang: "ar" | "en"): VoiceDraft {
  switch (kind) {
    case "abuse":
      return { ...draft(raw, "other", say(lang, "خلينا في الطلب لو سمحت. لو محتاج حاجة أنا موجودة.", "Let's keep it to your order, please. I'm here if you need anything.")), flag: "abuse" };
    case "injection":
      return { ...draft(raw, "other", say(lang, "أنا هنا للطلبات وأسئلة المنيو بس.", "I can only help with orders and menu questions.")), flag: "injection" };
    case "greeting":
      return draft(raw, "other", say(lang, "أهلاً، أنا دوت! قولي تحب تطلب إيه.", "Hi, I'm Dot! Tell me what you'd like to order."));
    case "thanks":
      return draft(raw, "other", say(lang, "العفو! لو عايز حاجة تانية قولي.", "You're welcome! Tell me if you need anything else."));
    case "staff":
      return draft(raw, "call_staff", say(lang, "دوس على زرار نداء الفريق فوق وحد هييجيلك.", "Tap the call staff button above and someone will come over."));
    case "off_topic":
      return draft(raw, "other", say(lang, "أنا دوت، بساعدك في الطلب والمنيو والورك سبيس والإيفنتات. تحب تطلب حاجة؟", "I'm Dot. I help with orders, the menu, workspaces and events. Want to order something?"));
  }
}

/** Which workspaces are free right now, from the live catalog. */
export function roomsNow(raw: string, lang: "ar" | "en", rooms: NonNullable<Catalog["places"]>): VoiceDraft {
  const free = rooms.filter((r) => !r.busy);
  const reply = free.length
    ? say(lang, `فاضي دلوقتي: ${free.map((r) => nm(lang, r)).join("، ")}. تقدر تحجز من صفحة الحجز.`, `Free now: ${free.map((r) => nm(lang, r)).join(", ")}. You can book from the Book tab.`)
    : say(lang, "كل الورك سبيس مشغولة دلوقتي. صفحة الحجز فيها المواعيد الجاية.", "All rooms are busy right now. The Book tab shows the next free times.");
  return draft(raw, "rooms", reply);
}

/** Events in the coming week, up to three. */
export function eventsSoon(raw: string, lang: "ar" | "en", c: Pick<BotCtx, "catalog" | "now">): VoiceDraft {
  const now = (c.now ?? new Date()).getTime();
  const list = (c.catalog.events ?? []).filter((e) => {
    const t = new Date(e.starts_at).getTime();
    return t >= now - 3600_000 && t <= now + 7 * 86400_000;
  });
  const when = (iso: string) => new Date(iso).toLocaleString(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { timeZone: "Africa/Cairo", weekday: "long", hour: "numeric", minute: "2-digit" });
  const reply = list.length
    ? list
        .slice(0, 3)
        .map((e) => `${lang === "ar" ? e.title_ar || e.title_en : e.title_en || e.title_ar}: ${when(e.starts_at)}${e.seats_left != null ? say(lang, `، فاضل ${e.seats_left} مكان`, `, ${e.seats_left} seats left`) : ""}`)
        .join(lang === "ar" ? " · " : " · ")
    : say(lang, "مفيش إيفنتات الأسبوع ده.", "No events this week.");
  return draft(raw, "events", reply);
}

export function runBot(text: string, c: BotCtx): BotResult {
  const raw = String(text ?? "").trim().slice(0, 300);
  const norm = normalizeSearch(raw.replace(/[.,!?؟،]+/g, " "));
  if (!norm) return { handled: false, reason: "empty" };
  const words = splitWa(norm.split(" "), c);
  // Answer in the language they spoke: all Latin letters is English, any Arabic is Arabic.
  const lang = langOf(raw, c.lang);

  if (words.some((w) => ABUSE.includes(w))) {
    return { handled: true, draft: replyFor("abuse", raw, lang) };
  }
  if (INJECTION.test(raw) || INJECTION.test(norm)) {
    return { handled: true, draft: replyFor("injection", raw, lang) };
  }
  if (GREETING.test(norm)) return { handled: true, draft: replyFor("greeting", raw, lang) };
  if (ALLERGY.test(norm)) return { handled: true, draft: draft(raw, "call_staff", say(lang, "بخصوص الحساسية، اسأل حد من الفريق عشان يتأكدلك.", "For allergies, please ask the staff so they can check for you.")) };
  if (STAFF.test(norm) && !findItems(words, c.items, c.aliases).length) {
    return { handled: true, draft: replyFor("staff", raw, lang) };
  }

  // FAQ: a fixed topic whose words appear in one of the owner's FAQ lines.
  const faqLines = c.faq.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  for (const t of TOPICS) {
    if (!t.re.test(norm)) continue;
    const line = faqLines.find((l) => {
      const nl = ` ${normalizeSearch(l.replace(/[.,:;!?؟،()-]+/g, " "))} `;
      return t.words.some((w) => nl.includes(` ${normalizeSearch(w)}`) || nl.includes(` ال${normalizeSearch(w)}`));
    });
    if (line) return { handled: true, draft: draft(raw, "faq", line.slice(0, 300)) };
    return { handled: false, reason: "faq_no_line" };
  }

  const spans = findItems(words, c.items.filter((i) => c.allowed.has(i.id)), c.aliases);

  // "PlayStation room Friday 6 to 8": a booking card the customer checks and sends. The rules never book.
  if (!spans.length) {
    const rooms = (c.catalog.places ?? []).filter((p) => p.kind === "room" && p.active !== false);
    const ask = rooms.length ? parseBooking(raw, rooms, c.now) : null;
    if (ask?.wants) {
      const now = c.now ?? new Date();
      let day = ask.day;
      // A time with no day: today if it's still ahead, else tomorrow.
      if (!day && ask.start) day = new Date(cairoToIso(cairoDay(0, now), ask.start)).getTime() > now.getTime() + 5 * 60_000 ? cairoDay(0, now) : cairoDay(1, now);
      const roomId = ask.roomId ?? (rooms.length === 1 ? rooms[0].id : null);
      const missing = [!roomId && say(lang, "الورك سبيس", "the room"), !day && say(lang, "اليوم", "the day"), !ask.start && say(lang, "الساعة", "the time")].filter(Boolean) as string[];
      const reply = missing.length
        ? say(lang, `تمام. اختار ${missing.join(" و")} في الكارت، وبعدين ابعت الطلب.`, `Sure. Pick ${missing.join(" and ")} on the card, then send the request.`)
        : say(lang, "تمام، دي تفاصيل الحجز. راجعها وابعت الطلب، والفريق هيأكده.", "Here's the booking. Check it and send the request; the team confirms it.");
      return { handled: true, draft: draft(raw, "rooms", reply, { booking: { place_id: roomId, day, start: ask.start, minutes: ask.minutes } }) };
    }
  }

  // "What hot drinks do you have?": a category's own words, and no item named. The cards show the items.
  if (!spans.length && c.catalog.categories?.length) {
    const cat = matchCategory(words, c.catalog.categories);
    if (cat) {
      const list = c.items.filter((i) => i.category_id === cat.id && c.allowed.has(i.id) && i.available !== false).slice(0, 6);
      if (list.length) return { handled: true, draft: draft(raw, "menu_question", say(lang, `ده اللي عندنا في ${cat.name_ar || cat.name_en}:`, `Here's what we have in ${cat.name_en || cat.name_ar}:`), { show: list.map((i) => i.id) }) };
    }
  }

  if (ROOMS.test(norm) && !spans.length) {
    const rooms = (c.catalog.places ?? []).filter((p) => p.kind === "room" && p.active !== false);
    if (!rooms.length) return { handled: false, reason: "no_rooms" };
    // Only "is a room free now?"; any time or date in the question goes to the model.
    if (/\d|بكره|النهارده بالليل|الساعه|tomorrow|tonight|at \d|friday|saturday|الجمعه|السبت/.test(norm)) return { handled: false, reason: "room_time" };
    return { handled: true, draft: roomsNow(raw, lang, rooms) };
  }

  if (EVENTS.test(norm) && !spans.length) return { handled: true, draft: eventsSoon(raw, lang, c) };

  if (PRICE.test(norm)) {
    if (spans.length !== 1) return { handled: false, reason: "price_unclear" };
    const it = spans[0].item;
    if (it.available === false) return { handled: true, draft: draft(raw, "menu_question", say(lang, `${nm(lang, it)} خلصان دلوقتي.`, `${nm(lang, it)} is sold out right now.`), { sold_out: [it.id] }) };
    return { handled: true, draft: draft(raw, "menu_question", say(lang, `${nm(lang, it)} بـ ${c.priceOf(it.id)} جنيه.`, `${nm(lang, it)} is ${c.priceOf(it.id)} EGP.`), { show: [it.id] }) };
  }

  // An order: every word must be an item, a number or filler. Anything else ("no, make it three", "without sugar") goes to the model.
  if (!spans.length) return { handled: false, reason: QUESTION.test(norm) ? "question" : "no_items" };
  if (words.some((w) => w === "لا" || w === "no" || w === "بدل" || w === "instead" || w === "مش" || w === "not" || w === "without" || w === "بدون" || w === "غير")) {
    return { handled: false, reason: "correction_or_modifier" };
  }
  const covered = new Array(words.length).fill(false);
  for (const s of spans) for (let k = s.start; k < s.end; k++) covered[k] = true;
  const qtyAt = new Map<number, number>();
  words.forEach((w, i) => {
    if (covered[i]) return;
    const n = NUMBERS[w] ?? (/^\d{1,2}$/.test(w) ? Number(w) : undefined);
    if (n !== undefined) {
      qtyAt.set(i, n);
      covered[i] = true;
    } else if (FILLER.has(w)) covered[i] = true;
  });
  if (covered.some((x) => !x)) return { handled: false, reason: "unexplained_words" };

  const lines: DraftLine[] = [];
  const soldOut: string[] = [];
  for (const s of spans) {
    let qty = 1;
    for (let k = s.start - 1; k >= 0 && k >= s.start - 2; k--) {
      if (qtyAt.has(k)) {
        qty = qtyAt.get(k)!;
        break;
      }
    }
    if (qty === 1 && qtyAt.has(s.end)) qty = qtyAt.get(s.end)!; // "لاتيه اتنين"
    qty = Math.min(20, Math.max(1, qty));
    if (s.item.available === false) {
      soldOut.push(s.item.id);
      continue;
    }
    const prev = lines.find((l) => l.menu_item_id === s.item.id);
    if (prev) prev.qty = Math.min(20, prev.qty + qty);
    else lines.push({ menu_item_id: s.item.id, qty, options: [], note: "", needs_choice: (s.item.options ?? []).length > 0 });
  }
  const list = lines.map((l) => `${l.qty}× ${nm(lang, c.items.find((i) => i.id === l.menu_item_id)!)}`).join(lang === "ar" ? "، " : ", ");
  const so = soldOut.map((id) => nm(lang, c.items.find((i) => i.id === id)!)).join(lang === "ar" ? "، " : ", ");
  const reply = [
    lines.length ? say(lang, `تمام: ${list}. راجع الطلب ودوس ابعت.`, `Got it: ${list}. Check your order and tap Send.`) : "",
    so ? say(lang, `${so} خلصان دلوقتي.`, `${so} is sold out right now.`) : "",
  ]
    .filter(Boolean)
    .join(" ");
  return { handled: true, draft: draft(raw, "order", reply, { lines, sold_out: soldOut }) };
}

// ---------------------------------------------------------------------------------------------
// Nudges: at most one per reply, from live data only, never pushy. The customer can say no
// ("no thanks" in the app), and then none for the rest of the visit. The owner can turn them off.
// ---------------------------------------------------------------------------------------------

export type Nudge = { kind: "pair" | "swap" | "event" | "vip"; text: string; item_id?: string; event_id?: string };

export type NudgeCtx = {
  lang: "ar" | "en";
  items: MenuItem[];
  allowed: Set<string>;
  /** Most often ordered together with each item, from the last 60 days (item id → other item ids, best first). */
  pairs: Record<string, string[]>;
  events: Catalog["events"];
  vip: { time_pct: number; fnb_pct: number } | null;
  now?: Date;
};

export function pickNudge(d: VoiceDraft, c: NudgeCtx): Nudge | null {
  if (d.flag !== "none" || d.intent === "call_staff") return null;
  const lang = c.lang;
  const ok = (id: string) => {
    const it = c.items.find((i) => i.id === id);
    return it && c.allowed.has(id) && it.available !== false ? it : null;
  };
  // 1. A sold-out item: offer the closest swap from the same category.
  for (const id of d.sold_out) {
    const gone = c.items.find((i) => i.id === id);
    const swap = gone && c.items.find((i) => i.id !== id && i.category_id === gone.category_id && ok(i.id) && Math.abs(i.price - gone.price) <= Math.max(10, gone.price * 0.3));
    if (swap) return { kind: "swap", item_id: swap.id, text: say(lang, `تحب ${nm(lang, swap)} بداله؟`, `Would you like ${nm(lang, swap)} instead?`) };
  }
  if (d.intent === "order" && d.lines.length) {
    // 2. What people usually have with it, if it's not already in the order.
    const inCart = new Set(d.lines.map((l) => l.menu_item_id));
    for (const l of d.lines) {
      const other = (c.pairs[l.menu_item_id] ?? []).find((id) => !inCart.has(id) && ok(id));
      if (other) {
        const it = ok(other)!;
        return { kind: "pair", item_id: it.id, text: say(lang, `ناس كتير بتاخد معاه ${nm(lang, it)}. تحب تضيفه؟`, `People often have ${nm(lang, it)} with it. Add one?`) };
      }
    }
    // 3. VIP: remind them their discount is applied at checkout.
    if (c.vip && (c.vip.fnb_pct > 0 || c.vip.time_pct > 0)) {
      return { kind: "vip", text: say(lang, `خصم الـVIP بتاعك (${c.vip.fnb_pct}% على الأكل والمشروبات) هيتحسب في الفاتورة.`, `Your VIP discount (${c.vip.fnb_pct}% off food and drinks) is applied on the bill.`) };
    }
  }
  // 4. An event in the next 48 hours with seats left.
  const now = (c.now ?? new Date()).getTime();
  const ev = (c.events ?? []).find((e) => {
    const t = new Date(e.starts_at).getTime();
    return t > now && t <= now + 48 * 3600_000 && (e.seats_left == null || e.seats_left > 0);
  });
  if (ev && d.intent !== "events") {
    const title = lang === "ar" ? ev.title_ar || ev.title_en : ev.title_en || ev.title_ar;
    return { kind: "event", event_id: ev.id, text: say(lang, `على فكرة، فيه "${title}" قريب. تقدر تحجز من صفحة الإيفنتات.`, `By the way, "${title}" is coming up. You can sign up on the Events page.`) };
  }
  return null;
}

/** Strips "ال" and a final ه/ة so "السخنه", "سخن" and "سخنة" compare equal. */
const stem = (w: string) => normalizeSearch(w).replace(/^ال/, "").replace(/[هة]$/, "");

/** The one category whose name's words best match the customer's words; none on a tie or no match. */
export function matchCategory(words: string[], cats: Category[]): Category | null {
  const said = words.map(stem).filter((w) => w.length >= 3);
  let best: Category | null = null;
  let bestScore = 0;
  let tie = false;
  for (const cat of cats) {
    const names = `${cat.name_ar ?? ""} ${cat.name_en ?? ""}`.split(/\s+/).map(stem).filter((w) => w.length >= 3);
    const score = names.filter((n) => said.some((w) => w.startsWith(n) || n.startsWith(w))).length;
    if (score > bestScore) {
      best = cat;
      bestScore = score;
      tie = false;
    } else if (score && score === bestScore) tie = true;
  }
  return bestScore && !tie ? best : null;
}
