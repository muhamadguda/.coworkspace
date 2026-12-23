import { test } from "node:test";
import assert from "node:assert/strict";
import { computeRoomFee } from "./billing.ts";
import { clockAt, durationText, timeRows } from "./timeBill.ts";

const settings = { min_session_minutes: 60, billing_step_minutes: 15, grace_minutes: 10 };
const names: Record<string, string> = { single: "PlayStation single", multi: "PlayStation multiplayer" };
const en = { span: "{a} – {b}", now: "now", extra: "Minimum / rounding", happy: "Happy hour" };
const ar = { span: "من {a} لحد {b}", now: "دلوقتي", extra: "حد أدنى/تقريب", happy: "هابي آور" };
const money = (n: number) => `${n} EGP`;
// Cairo is UTC+2 in December.
const segs = [
  { mode_id: "single", rate: 120, started_at: "2026-12-22T19:15:00Z", ended_at: "2026-12-22T20:15:00Z" },
  { mode_id: "multi", rate: 150, started_at: "2026-12-22T20:15:00Z", ended_at: "2026-12-22T21:45:00Z" },
];

test("clock and duration: Cairo 12-hour, Arabic and English", () => {
  assert.equal(clockAt(Date.parse("2026-12-22T19:15:00Z"), "en"), "9:15 PM");
  assert.equal(clockAt(Date.parse("2026-12-22T19:15:00Z"), "ar"), "9:15 م");
  assert.equal(durationText(90, "en"), "1h 30m");
  assert.equal(durationText(90, "ar"), "1 س 30 د");
  assert.equal(durationText(45, "en"), "45 min");
});

test("one row per mode with start, end, duration and amount", () => {
  const end = "2026-12-22T21:45:00Z";
  const fee = computeRoomFee({ segments: segs, kind: "open", plannedEnd: null, end, settings });
  const rows = timeRows({ segments: segs, fee, end, nowMs: Date.parse(end), lang: "en", modeName: (id) => names[id], words: en, money });
  assert.deepEqual(rows, [
    { label: "PlayStation single", note: "9:15 PM – 10:15 PM · 1h", amount: 120 },
    { label: "PlayStation multiplayer", note: "10:15 PM – 11:45 PM · 1h 30m", amount: 225 },
  ]);
  assert.equal(rows.reduce((a, r) => a + r.amount, 0), fee.fee);
});

test("past midnight shows dates; a running session ends 'now'", () => {
  const s = [{ mode_id: "multi", rate: 150, started_at: "2026-12-22T21:30:00Z", ended_at: null }];
  const nowMs = Date.parse("2026-12-22T23:10:00Z"); // 1:10 AM on the 23rd in Cairo
  const fee = computeRoomFee({ segments: s, kind: "open", plannedEnd: null, end: new Date(nowMs), settings });
  const rows = timeRows({ segments: s, fee, end: null, nowMs, lang: "en", modeName: (id) => names[id], words: en, money });
  assert.equal(rows[0].note.startsWith("22 Dec 11:30 PM – now · 1h 40m"), true);
  // 100 minutes billed as 105 (15-minute step): one extra row so the rows add up to the fee.
  assert.equal(rows.length, 2);
  assert.equal(rows[1].label, "Minimum / rounding");
  assert.equal(rows[1].note, "+5 min");
  assert.equal(Math.round((rows[0].amount + rows[1].amount) * 100) / 100, fee.fee);
});

test("Arabic wording", () => {
  const end = "2026-12-22T21:45:00Z";
  const fee = computeRoomFee({ segments: segs, kind: "open", plannedEnd: null, end, settings });
  const rows = timeRows({ segments: segs, fee, end, nowMs: Date.parse(end), lang: "ar", modeName: (id) => (id === "multi" ? "بلايستيشن مالتي" : "بلايستيشن فردي"), words: ar, money });
  assert.equal(rows[1].label, "بلايستيشن مالتي");
  assert.equal(rows[1].note, "من 10:15 م لحد 11:45 م · 1 س 30 د");
});

test("no segments, no rows", () => {
  assert.deepEqual(timeRows({ segments: [], fee: { lines: [], extraMinutes: 0, extraAmount: 0 }, end: null, nowMs: 0, lang: "en", modeName: () => "", words: en, money }), []);
});
