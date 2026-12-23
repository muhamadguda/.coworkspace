import { test } from "node:test";
import assert from "node:assert/strict";
import { matchesSearch, normalizeSearch, searchList } from "./search.ts";

test("folds Arabic spelling variants", () => {
  assert.equal(normalizeSearch("أحمد"), "احمد");
  assert.equal(normalizeSearch("إسلام"), "اسلام");
  assert.equal(normalizeSearch("قهوة"), "قهوه");
  assert.equal(normalizeSearch("مصطفى"), "مصطفي");
  assert.equal(normalizeSearch("قَهْوَة"), "قهوه");
  assert.equal(normalizeSearch("شـــاي"), "شاي");
});

test("folds digits, case and spaces", () => {
  assert.equal(normalizeSearch("٧٥"), "75");
  assert.equal(normalizeSearch("۱۲"), "12");
  assert.equal(normalizeSearch("  Latte   ICED "), "latte iced");
  assert.equal(normalizeSearch(null), "");
  assert.equal(normalizeSearch(42), "42");
});

test("every word must match some field", () => {
  assert.ok(matchesSearch("", "anything"));
  assert.ok(matchesSearch("  ", "anything"));
  assert.ok(matchesSearch("قهوه", "قهوة تركي", "Turkish coffee"));
  assert.ok(matchesSearch("turkish قهوة", "قهوة تركي", "Turkish coffee"));
  assert.ok(matchesSearch("احمد ٠١٠", "أحمد علي", "01012345678"));
  assert.ok(!matchesSearch("latte", "قهوة تركي", "Turkish coffee"));
  assert.ok(!matchesSearch("coffee tea", "Turkish coffee"));
  assert.ok(matchesSearch("x", null, undefined, "X"));
});

test("searchList keeps order and returns the same list for an empty query", () => {
  const list = [{ n: "Latte" }, { n: "Tea" }, { n: "Iced latte" }];
  assert.equal(searchList(list, "", (x) => [x.n]), list);
  assert.deepEqual(searchList(list, "LATTE", (x) => [x.n]).map((x) => x.n), ["Latte", "Iced latte"]);
  assert.deepEqual(searchList(list, "zzz", (x) => [x.n]), []);
});
