// Text search for on-screen lists. Folds Arabic spelling variants, Arabic digits and case,
// so "احمد" finds "أحمد", "قهوه" finds "قهوة" and "٧٥" finds "75".

const ARABIC_MARKS = /[\u064B-\u065F\u0670\u0640]/g; // harakat, dagger alef, tatweel

export function normalizeSearch(s: string | number | null | undefined): string {
  return String(s ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(ARABIC_MARKS, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/[٠-٩]/g, (c) => String(c.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x6f0))
    .replace(/\s+/g, " ")
    .trim();
}

/** True when every word of the query is found in one of the fields. An empty query matches everything. */
export function matchesSearch(q: string, ...fields: (string | number | null | undefined)[]): boolean {
  const words = normalizeSearch(q).split(" ").filter(Boolean);
  if (!words.length) return true;
  const hay = fields.map(normalizeSearch).join(" ");
  return words.every((w) => hay.includes(w));
}

/** Filters a list by the query; returns the list itself when the query is empty. */
export function searchList<T>(list: T[], q: string, fields: (x: T) => (string | number | null | undefined)[]): T[] {
  if (!normalizeSearch(q)) return list;
  return list.filter((x) => matchesSearch(q, ...fields(x)));
}

/** Show a search box once a list is longer than this. */
export const SEARCH_MIN = 8;
