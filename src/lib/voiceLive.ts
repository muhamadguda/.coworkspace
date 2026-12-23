// Live two-way talk (Gemini Live): the extra rules for a spoken conversation, the tools the model may call,
// and the code that runs those tools against the cart in the customer's browser. Pure, so it is unit tested.
// There is deliberately no tool that places an order: the customer taps Send on the review sheet.

import type { MenuItem } from "./types.ts";
import { validateDraft, type DraftLine, type MenuIndex } from "./voice.ts";

export const LIVE_RULES = `LIVE CALL RULES:
- This is a spoken call and you are Dot (دوت). Speak natural Egyptian Arabic (عامية مصرية: "إزيك"، "عايز إيه"، "تمام"، "حاضر") with an Egyptian accent, never formal Arabic (فصحى). If the customer speaks English, answer in English. Match how they talk. One or two short sentences per turn.
- Never say أوضة or غرفة. Call a space "ورك سبيس", even when the customer says أوضة.
- Use add_item for every item the customer wants, with the item number from MENU and choice codes. Use remove_item and set_qty for changes. Use get_cart before reading the order back.
- When they seem done, read the order back from get_cart (items and total) and call open_review, then tell them to check it and tap Send.
- If you are not sure which item they mean, ask one short question with at most 3 options. Never add an item you are unsure of.
- At most one gentle suggestion in the whole call (something that goes with their order or an event this week), and never again after a no.
- Never place an order, give a discount or change a price. Never discuss other customers.`;

/** Gemini function declarations (OpenAPI subset), kept small to save tokens. */
export const LIVE_TOOLS = [
  {
    functionDeclarations: [
      {
        name: "add_item",
        description: "Add an item from MENU to the customer's cart.",
        parameters: {
          type: "OBJECT",
          properties: { item: { type: "INTEGER" }, qty: { type: "INTEGER" }, choices: { type: "ARRAY", items: { type: "STRING" } }, note: { type: "STRING" } },
          required: ["item", "qty"],
        },
      },
      { name: "remove_item", description: "Remove an item from the cart.", parameters: { type: "OBJECT", properties: { item: { type: "INTEGER" } }, required: ["item"] } },
      { name: "set_qty", description: "Change how many of an item are in the cart.", parameters: { type: "OBJECT", properties: { item: { type: "INTEGER" }, qty: { type: "INTEGER" } }, required: ["item", "qty"] } },
      { name: "get_cart", description: "The cart as it stands, with this customer's prices and the total in EGP.", parameters: { type: "OBJECT", properties: {} } },
      { name: "open_review", description: "Show the customer the review sheet so they can check and tap Send. Does not place the order.", parameters: { type: "OBJECT", properties: {} } },
    ],
  },
];

/** The browser only learns item numbers from the server; this rebuilds the index from them. */
export function indexFromNumbers(numbers: Record<string, string>, items: MenuItem[]): MenuIndex {
  const byId = new Map(items.map((i) => [i.id, i]));
  const byNo = new Map<number, MenuItem>();
  const noOf = new Map<string, number>();
  for (const [no, id] of Object.entries(numbers)) {
    const it = byId.get(id);
    if (!it) continue;
    byNo.set(Number(no), it);
    noOf.set(id, Number(no));
  }
  return { byNo, noOf };
}

export type ToolOutcome = { cart: DraftLine[]; response: Record<string, unknown>; review?: boolean; needsChoice?: string };

const sameLine = (a: DraftLine, b: DraftLine) => a.menu_item_id === b.menu_item_id && a.note === b.note && a.options.map((o) => o.choice_id).join() === b.options.map((o) => o.choice_id).join();

/** Runs one tool call against the cart. Unknown items, bad choices and floods are refused, same as push-to-talk. */
export function runTool(name: string, args: Record<string, unknown>, cart: DraftLine[], index: MenuIndex, allowed: Set<string>, priceOf: (id: string) => number): ToolOutcome {
  const itemNo = Number(args?.item);
  const it = index.byNo.get(itemNo);
  switch (name) {
    case "add_item": {
      const d = validateDraft({ intent: "order", flag: "none", reply: "", lines: [{ item: itemNo, qty: args?.qty, choices: args?.choices, note: args?.note }] }, index, allowed);
      if (d.sold_out.length) return { cart, response: { ok: false, error: "sold_out" } };
      const line = d.lines[0];
      if (!line) return { cart, response: { ok: false, error: "not_on_menu" } };
      if (cart.reduce((a, l) => a + l.qty, 0) + line.qty > 40 || cart.length >= 20) return { cart, response: { ok: false, error: "cart_full" } };
      const ex = cart.find((l) => sameLine(l, line));
      const next = ex ? cart.map((l) => (l === ex ? { ...l, qty: Math.min(20, l.qty + line.qty) } : l)) : [...cart, line];
      return { cart: next, response: { ok: true, added: `${line.qty}x ${it?.name_en ?? ""}`, needs_choice: line.needs_choice }, needsChoice: line.needs_choice ? line.menu_item_id : undefined };
    }
    case "remove_item": {
      if (!it) return { cart, response: { ok: false, error: "not_on_menu" } };
      return { cart: cart.filter((l) => l.menu_item_id !== it.id), response: { ok: true } };
    }
    case "set_qty": {
      if (!it || !cart.some((l) => l.menu_item_id === it.id)) return { cart, response: { ok: false, error: "not_in_cart" } };
      const qty = Math.round(Number(args?.qty));
      if (!Number.isFinite(qty)) return { cart, response: { ok: false, error: "bad_qty" } };
      if (qty <= 0) return { cart: cart.filter((l) => l.menu_item_id !== it.id), response: { ok: true } };
      return { cart: cart.map((l) => (l.menu_item_id === it.id ? { ...l, qty: Math.min(20, qty) } : l)), response: { ok: true } };
    }
    case "get_cart": {
      const lines = cart.map((l) => ({ item: index.noOf.get(l.menu_item_id), name: index.byNo.get(index.noOf.get(l.menu_item_id) ?? -1)?.name_ar, qty: l.qty, price_egp: priceOf(l.menu_item_id) }));
      const total = Math.round(cart.reduce((a, l) => a + l.qty * priceOf(l.menu_item_id), 0) * 100) / 100;
      return { cart, response: { lines, total_egp: total, note: "VIP discounts, if any, are applied on the bill." } };
    }
    case "open_review":
      return { cart, review: true, response: { ok: true, shown: cart.length > 0 } };
    default:
      return { cart, response: { ok: false, error: "unknown_tool" } };
  }
}

// ---- Audio: Gemini Live takes 16 kHz mono PCM16 in and sends 24 kHz PCM16 back, both base64. ----

/** Float samples at any rate → 16 kHz PCM16 (simple averaging; speech needs nothing better). */
export function toPcm16(input: Float32Array, fromRate: number, toRate = 16000): Int16Array {
  const ratio = fromRate / toRate;
  const n = Math.floor(input.length / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio);
    const b = Math.min(input.length, Math.floor((i + 1) * ratio)) || a + 1;
    let sum = 0;
    for (let j = a; j < b; j++) sum += input[j];
    const v = Math.max(-1, Math.min(1, sum / Math.max(1, b - a)));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** base64 PCM16 (little endian) → floats for an AudioBuffer. */
export function pcm16Base64ToFloat(b64: string): Float32Array {
  const bin = atob(b64);
  const n = Math.floor(bin.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    if (v & 0x8000) v -= 0x10000;
    out[i] = v / 0x8000;
  }
  return out;
}
