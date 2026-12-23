import { test } from "node:test";
import assert from "node:assert/strict";
import { menuFromBook, padItems } from "./padMenu.ts";
import type { MenuItem } from "./types.ts";

const item = (id: string, price: number, active = true): MenuItem => ({
  id, category_id: "c", name_ar: id, name_en: id, desc_ar: "", desc_en: "", price, image_url: null, options: [], available: true, active, sort: 0,
});
const all = [item("tea", 20), item("coffee", 40), item("old", 10, false)];

test("no custom menu: every active item at the regular price", () => {
  assert.deepEqual(padItems(all, null).map((i) => [i.id, i.price]), [["tea", 20], ["coffee", 40]]);
  assert.deepEqual(padItems(all, { exclusive: false, items: [] }).map((i) => [i.id, i.price]), [["tea", 20], ["coffee", 40]]);
});

test("customer's own custom menu: only its items, at its prices", () => {
  const menu = { exclusive: true, items: [{ id: "tea", price: 15 }] };
  assert.deepEqual(padItems(all, menu).map((i) => [i.id, i.price]), [["tea", 15]]);
});

test("full menu on request still keeps the custom prices", () => {
  const menu = { exclusive: true, items: [{ id: "tea", price: 15 }] };
  assert.deepEqual(padItems(all, menu, true).map((i) => [i.id, i.price]), [["tea", 15], ["coffee", 40]]);
});

test("place or event menu adds prices on top of the regular menu", () => {
  const menu = { exclusive: false, items: [{ id: "coffee", price: 30 }] };
  assert.deepEqual(padItems(all, menu).map((i) => [i.id, i.price]), [["tea", 20], ["coffee", 30]]);
});

test("inactive items never show, even on a custom menu", () => {
  const menu = { exclusive: true, items: [{ id: "old", price: 5 }] };
  assert.deepEqual(padItems(all, menu), []);
});

test("offline book: customer menu plus place menu, lowest price wins", () => {
  const book = {
    customers: { mona: { exclusive: true, items: [{ id: "tea", price: 15 }] } },
    places: { t1: { exclusive: false, items: [{ id: "tea", price: 12 }, { id: "coffee", price: 35 }] } },
  };
  assert.equal(menuFromBook(book, "walkin", null), null);
  assert.deepEqual(menuFromBook(book, "mona", null), { exclusive: true, items: [{ id: "tea", price: 15 }] });
  assert.deepEqual(menuFromBook(book, "walkin", "t1"), { exclusive: false, items: [{ id: "tea", price: 12 }, { id: "coffee", price: 35 }] });
  assert.deepEqual(menuFromBook(book, "mona", "t1"), { exclusive: true, items: [{ id: "tea", price: 12 }, { id: "coffee", price: 35 }] });
});
