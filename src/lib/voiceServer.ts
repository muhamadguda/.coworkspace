// Server only: shared by the voice API routes. Reads GEMINI_API_KEY and PUSH_SECRET from the environment;
// with either missing, voice stays off and the mic never shows.
import { createHash } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Catalog, MenuItem } from "./types";
import { buildDynamicPrompt, buildStaticPrompt, eventLines, indexMenu, roomLines, type MenuIndex } from "./voice";

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://avqsypqflrjcylmneycj.supabase.co";
const KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "sb_publishable_fZ8Wgd44dppdKFonV3WjIg_i1DArY9q";

export function voiceEnv(): { key: string; secret: string; model: string } | null {
  const key = process.env.GEMINI_API_KEY;
  const secret = process.env.PUSH_SECRET;
  if (!key || !secret) return null;
  return { key, secret, model: process.env.GEMINI_VOICE_MODEL || "gemini-3.1-flash-lite" };
}

export function anonDb(): SupabaseClient {
  return createClient(URL, KEY, { auth: { persistSession: false } });
}

/** Only our own pages may call: browsers always send Origin on a POST fetch. */
export function sameSite(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    const o = new globalThis.URL(origin).host;
    return o === new globalThis.URL(request.url).host || o === request.headers.get("host");
  } catch {
    return false;
  }
}

export function ipHash(request: Request, secret: string): string {
  const ip = (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || request.headers.get("x-real-ip") || "unknown";
  return createHash("sha256").update(`${secret}:${ip}`).digest("hex").slice(0, 32);
}

export type VoiceContext = {
  system: string;
  dynamic: string;
  index: MenuIndex;
  allowed: Set<string>;
  catalog: Catalog;
  placeId: string | null;
  /** Every item this customer can see: the public menu plus their own custom items. */
  items: MenuItem[];
  priceOf: (id: string) => number;
  vip: { time_pct: number; fnb_pct: number } | null;
};

type Mine = { exclusive?: boolean; items?: MenuItem[]; vip?: { time_pct: number; fnb_pct: number } | null } | null;

/** Live data for one request: the public catalog (menu, rooms, events) and this customer's own menu and prices. */
export async function loadContext(
  db: SupabaseClient,
  opts: { phone: string | null; code: string | null; token: string | null; faq: string; aliases: Record<string, string> },
): Promise<VoiceContext> {
  const [cat, mine, place] = await Promise.all([
    db.rpc("public_catalog2"),
    opts.token || (opts.phone && opts.code) ? db.rpc("customer_menus2", { p_phone: opts.phone ?? "", p_code: opts.code ?? "", p_token: opts.token }) : Promise.resolve({ data: null, error: null }),
    opts.token ? db.rpc("place_by_token", { p_token: opts.token }) : Promise.resolve({ data: null, error: null }),
  ]);
  if (cat.error || !cat.data) throw new Error(`catalog: ${cat.error?.message ?? "empty"}`);
  const catalog = cat.data as Catalog;
  const own: Mine = mine.data && !(mine.data as { error?: string }).error ? (mine.data as Mine) : null;
  const ownItems = own?.items ?? [];
  const exclusive = !!own?.exclusive && ownItems.length > 0;
  const publicItems = (catalog.items ?? []).filter((i) => i.public !== false);
  const index = indexMenu(publicItems, ownItems);
  const allowed = new Set<string>(exclusive ? ownItems.map((i) => i.id) : [...publicItems.map((i) => i.id), ...ownItems.map((i) => i.id)]);
  const price = new Map(ownItems.map((i) => [i.id, Number(i.price)]));
  const priceOf = (id: string) => price.get(id) ?? Number(publicItems.find((i) => i.id === id)?.price ?? 0);
  const items = [...publicItems.filter((i) => !price.has(i.id)), ...ownItems];
  const p = place.data as { id: string; name_ar: string; name_en: string } | null;
  const system = buildStaticPrompt({ venueName: catalog.settings?.venue_name || "dots", faq: opts.faq, publicItems, aliases: opts.aliases, index });
  const dynamic = buildDynamicPrompt({
    index,
    ownItems,
    priceOf,
    exclusive,
    aliases: opts.aliases,
    placeName: p ? `${p.name_ar} / ${p.name_en}` : null,
    events: eventLines(catalog.events),
    rooms: roomLines(catalog),
  });
  return { system, dynamic, index, allowed, catalog, placeId: p?.id ?? null, items, priceOf, vip: own?.vip ?? null };
}
