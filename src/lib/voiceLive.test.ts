import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesToBase64, indexFromNumbers, LIVE_TOOLS, pcm16Base64ToFloat, runTool, toPcm16 } from "./voiceLive.ts";
import type { MenuItem } from "./types.ts";
import type { DraftLine } from "./voice.ts";

const item = (id: string, ar: string, en: string, o: Partial<MenuItem> = {}): MenuItem => ({
  id, category_id: "drinks", name_ar: ar, name_en: en, desc_ar: "", desc_en: "", price: 40, image_url: null, options: [], available: true, active: true, sort: 0, ...o,
});
const latte = item("latte", "لاتيه", "Latte", { price: 45 });
const tea = item("tea", "شاي", "Tea", { price: 15 });
const brownie = item("brownie", "براوني", "Brownie", { available: false });
const turkish = item("turk", "قهوة تركي", "Turkish coffee", { price: 25, options: [{ id: "g", name_ar: "السكر", name_en: "Sugar", choices: [{ id: "c1", name_ar: "سادة", name_en: "Plain" }, { id: "c2", name_ar: "مظبوط", name_en: "Medium" }] }] });
const secret = item("secret", "سري", "Secret");
const items = [latte, tea, brownie, turkish, secret];
const index = indexFromNumbers({ "1": "latte", "2": "tea", "3": "brownie", "4": "turk", "5": "secret", "9": "gone" }, items);
const allowed = new Set(["latte", "tea", "brownie", "turk"]);
const priceOf = (id: string) => items.find((i) => i.id === id)?.price ?? 0;
const run = (name: string, args: Record<string, unknown>, cart: DraftLine[] = []) => runTool(name, args, cart, index, allowed, priceOf);

test("live: the index is rebuilt from the server's numbers and skips unknown ids", () => {
  assert.equal(index.byNo.get(1)?.id, "latte");
  assert.equal(index.byNo.has(9), false);
  assert.equal(index.noOf.get("turk"), 4);
});

test("live: add_item adds, merges the same line, and refuses what is not on this customer's menu", () => {
  let r = run("add_item", { item: 1, qty: 2 });
  assert.deepEqual(r.cart.map((l) => [l.menu_item_id, l.qty]), [["latte", 2]]);
  r = run("add_item", { item: 1, qty: 1 }, r.cart);
  assert.deepEqual(r.cart.map((l) => [l.menu_item_id, l.qty]), [["latte", 3]]);
  assert.equal(run("add_item", { item: 5, qty: 1 }).response.error, "not_on_menu", "an item outside the allowed set");
  assert.equal(run("add_item", { item: 77, qty: 1 }).response.error, "not_on_menu");
  assert.equal(run("add_item", { item: 3, qty: 1 }).response.error, "sold_out");
});

test("live: choices map by code; a missing choice is flagged", () => {
  const ok = run("add_item", { item: 4, qty: 1, choices: ["A2"] });
  assert.equal(ok.cart[0].options[0].choice_id, "c2");
  assert.equal(ok.needsChoice, undefined);
  const missing = run("add_item", { item: 4, qty: 1 });
  assert.equal(missing.needsChoice, "turk");
  assert.equal(missing.response.needs_choice, true);
});

test("live: quantities are capped and floods refused", () => {
  assert.equal(run("add_item", { item: 2, qty: 500 }).cart[0].qty, 20);
  let cart = run("add_item", { item: 2, qty: 20 }).cart;
  cart = run("add_item", { item: 1, qty: 20 }, cart).cart;
  assert.equal(run("add_item", { item: 4, qty: 1, choices: ["A1"] }, cart).response.error, "cart_full");
});

test("live: set_qty, remove_item and get_cart", () => {
  let cart = run("add_item", { item: 1, qty: 2 }).cart;
  cart = run("add_item", { item: 2, qty: 1 }, cart).cart;
  cart = run("set_qty", { item: 2, qty: 3 }, cart).cart;
  const got = run("get_cart", {}, cart).response as { total_egp: number; lines: { qty: number }[] };
  assert.equal(got.total_egp, 2 * 45 + 3 * 15);
  cart = run("set_qty", { item: 2, qty: 0 }, cart).cart;
  assert.deepEqual(cart.map((l) => l.menu_item_id), ["latte"]);
  cart = run("remove_item", { item: 1 }, cart).cart;
  assert.equal(cart.length, 0);
  assert.equal(run("set_qty", { item: 1, qty: 2 }, cart).response.error, "not_in_cart");
});

test("live: no tool can place an order", () => {
  const names = LIVE_TOOLS[0].functionDeclarations.map((f) => f.name);
  assert.ok(!names.some((n) => /order|send|pay|checkout/.test(n) && n !== "open_review"), names.join());
  assert.equal(run("place_order", {}).response.error, "unknown_tool");
  assert.equal(run("open_review", {}).review, true);
});

test("live: audio is downsampled to 16 kHz PCM16 and decodes back", () => {
  const f = new Float32Array(480).fill(0.5);
  const pcm = toPcm16(f, 48000);
  assert.equal(pcm.length, 160);
  assert.ok(Math.abs(pcm[0] - 0.5 * 0x7fff) < 2);
  const back = pcm16Base64ToFloat(bytesToBase64(new Uint8Array(pcm.buffer)));
  assert.equal(back.length, 160);
  assert.ok(Math.abs(back[10] - 0.5) < 0.001);
  assert.equal(toPcm16(new Float32Array([-2]), 16000)[0], -0x8000, "clipped");
});
