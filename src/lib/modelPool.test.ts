import { test } from "node:test";
import assert from "node:assert/strict";
import { noteLimit, noteUse, order, poolFrom, resetPool } from "./modelPool.ts";

test("pool from env, else primary first then the defaults, no repeats", () => {
  assert.deepEqual(poolFrom("a, b,a", undefined).map((m) => m.id), ["a", "b"]);
  const d = poolFrom(undefined, "gemini-3.1-flash-lite").map((m) => m.id);
  assert.equal(d[0], "gemini-3.1-flash-lite");
  assert.equal(new Set(d).size, d.length);
  assert.ok(d.includes("gemma-4-26b-a4b-it"));
});

test("audio skips Gemma; a 429 sends a model to the back; near-full models wait their turn", () => {
  resetPool();
  const pool = poolFrom("gemini-3.1-flash-lite,gemma-4-26b-a4b-it,gemini-3.8-flash", undefined);
  assert.deepEqual(order(pool, true).map((m) => m.id), ["gemini-3.1-flash-lite", "gemini-3.8-flash"]);
  const t = 1_000_000;
  noteLimit("gemini-3.1-flash-lite", "429 RESOURCE_EXHAUSTED GenerateRequestsPerMinute", t);
  assert.equal(order(pool, false, t + 1000)[0].id, "gemma-4-26b-a4b-it");
  assert.equal(order(pool, false, t + 61_000)[0].id, "gemini-3.1-flash-lite", "back after a minute");
  for (let i = 0; i < 14; i++) noteUse("gemini-3.1-flash-lite", t + 62_000 + i);
  assert.equal(order(pool, false, t + 63_000)[0].id, "gemma-4-26b-a4b-it", "13 of 15 a minute is near the limit");
  noteLimit("gemma-4-26b-a4b-it", "Quota exceeded: GenerateRequestsPerDayPerProject", t + 63_000);
  assert.equal(order(pool, false, t + 3_600_000)[0].id, "gemini-3.1-flash-lite", "the day-benched Gemma stays out");
});
