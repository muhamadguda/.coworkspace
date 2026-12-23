"use client";

// Per-device conveniences for customers. Nothing here is trusted by the server.

export type Identity = { phone: string; code: string; name: string; oldCode?: boolean };
export type MyOrder = { id: string; at: number };
export type QrPlace = { token: string; id: string; kind: "room" | "table" | "area"; name_ar: string; name_en: string; at: number };

const read = <T,>(k: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const write = (k: string, v: unknown) => {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, JSON.stringify(v));
  } catch {}
};

export const getIdentity = (): Identity => {
  const me = read<Identity>("dot.me", { phone: "", code: "", name: "" });
  // Codes are 6 digits now; an old saved 4-digit code no longer works, so it is dropped (oldCode says it happened).
  return /^\d{6}$/.test(me.code ?? "") ? me : { ...me, code: "", oldCode: /^\d{4}$/.test(me.code ?? "") };
};
export const setIdentity = (v: Identity | null) => write("dot.me", v ? { phone: v.phone, code: v.code, name: v.name } : null);

export const getMyOrders = () => read<MyOrder[]>("dot.orders", []).filter((o) => Date.now() - o.at < 12 * 3600_000);
export const addMyOrder = (id: string) => write("dot.orders", [{ id, at: Date.now() }, ...getMyOrders()].slice(0, 20));

// The QR place is remembered for 6 hours so a refresh doesn't lose it.
export const getQrPlace = () => {
  const p = read<QrPlace | null>("dot.place", null);
  return p && Date.now() - p.at < 6 * 3600_000 ? p : null;
};
export const setQrPlace = (p: QrPlace | null) => write("dot.place", p);

// Last order (to order the same again) and starred items. Per device, never sent to the server.
export type SavedLine = { key: string; menu_item_id: string; qty: number; options: { group_id: string; choice_id: string; group_ar: string; group_en: string; choice_ar: string; choice_en: string }[]; note: string };
type LastOrder = { at: number; lines: SavedLine[] };
const subs = new Set<() => void>();
const notify = () => subs.forEach((f) => f());
/** For useSyncExternalStore: re-render when favorites or the last order change. */
export const subscribeSaved = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};
// Cached so the same stored value gives the same object (useSyncExternalStore needs that).
const cache = new Map<string, { raw: string | null; val: unknown }>();
const cached = <T,>(k: string, fallback: T): T => {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(k);
  } catch {}
  const c = cache.get(k);
  if (c && c.raw === raw) return c.val as T;
  const val = read<T>(k, fallback);
  cache.set(k, { raw, val });
  return val;
};
const NO_FAVS: string[] = [];
export const getLastOrder = () => cached<LastOrder | null>("dot.lastOrder", null);
export const setLastOrder = (lines: SavedLine[]) => {
  write("dot.lastOrder", { at: Date.now(), lines });
  notify();
};
export const getFavorites = () => cached<string[]>("dot.favs", NO_FAVS);
export const toggleFavorite = (id: string) => {
  const f = getFavorites();
  write("dot.favs", f.includes(id) ? f.filter((x) => x !== id) : [id, ...f].slice(0, 30));
  notify();
};
