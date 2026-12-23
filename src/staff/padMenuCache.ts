"use client";

// The last menu (and prices) the server gave for a customer at a place, kept on the device, so the
// order pad shows the right prices offline too, and the counter's total matches what the server charges.
import { get as idbGet, set as idbSet } from "idb-keyval";
import { rpc } from "@/lib/supabase";
import type { BillMenu } from "@/lib/padMenu";

const KEY = "dot.padmenu.v1";
type Cache = Record<string, { at: number; menu: BillMenu }>;
let mem: Cache | null = null;
const keyOf = (customerId: string, placeId: string | null) => `${customerId}:${placeId ?? ""}`;

async function load(): Promise<Cache> {
  if (mem) return mem;
  try {
    mem = ((await idbGet(KEY)) as Cache | undefined) ?? {};
  } catch {
    mem = {};
  }
  return mem;
}

async function save(c: Cache) {
  // Keep it small: the 200 most recent.
  const keep = Object.entries(c).sort((a, b) => b[1].at - a[1].at).slice(0, 200);
  mem = Object.fromEntries(keep);
  await idbSet(KEY, mem).catch(() => {});
}

export async function cachedBillMenu(customerId: string, placeId: string | null): Promise<BillMenu | null> {
  return (await load())[keyOf(customerId, placeId)]?.menu ?? null;
}

/** Ask the server; remember the answer. Falls back to the remembered one when offline. */
export async function fetchBillMenu(customerId: string, placeId: string | null): Promise<BillMenu | null> {
  try {
    const menu = await rpc<BillMenu>("staff_menus_for", { p_customer: customerId, p_place: placeId });
    const c = await load();
    c[keyOf(customerId, placeId)] = { at: Date.now(), menu };
    await save(c);
    return menu;
  } catch {
    return cachedBillMenu(customerId, placeId);
  }
}

const fresh = new Map<string, number>();
/** Background: remember the menus of every open bill while online, at most every 10 minutes each. */
export function prefetchBillMenus(bills: { customer_id: string; place_id: string | null; status: string }[]) {
  const now = Date.now();
  for (const b of bills) {
    if (b.status !== "open") continue;
    const k = keyOf(b.customer_id, b.place_id);
    if ((fresh.get(k) ?? 0) > now - 10 * 60_000) continue;
    fresh.set(k, now);
    void fetchBillMenu(b.customer_id, b.place_id);
  }
}
