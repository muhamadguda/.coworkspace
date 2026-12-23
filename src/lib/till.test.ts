import { test } from "node:test";
import assert from "node:assert/strict";
import { canReceive, cleanCounts, countDiffs, tillDayAt, tillStats } from "./till.ts";
import type { Snapshot, Till } from "./types.ts";

const till = (x: Partial<Till>): Till => ({
  id: "t", business_day: "2026-12-22", opened_by: "nour", opened_at: "2026-12-22T16:00:00Z", opening_cash: 100, opening_counts: {}, from_till: null, shift_id: null,
  closed_at: null, closed_by: null, closing_cash: null, closing_counts: null, system_counts: null, expected_cash: null, totals: null, close_note: "",
  handed_to: null, received_at: null, received_by: null, received_cash: null, received_counts: null, receive_note: "", mismatch: false, ...x,
});
const snap = (x: Partial<Snapshot>) => ({ payments: [], cash_outs: [], bills: [], tills: [], me: { user_id: "simba", role: "staff" }, ...x }) as unknown as Snapshot;

test("a shift keeps the day it started on, past midnight", () => {
  const s = snap({ tills: [till({})] });
  assert.equal(tillDayAt(s, "2026-12-23T02:00:00Z"), "2026-12-22"); // 4 AM Cairo, Dec 23
  assert.equal(tillDayAt(s, "2026-12-22T15:00:00Z"), null); // before it opened
});

test("between a handoff and its confirm, still the handed-over day; then the next till's", () => {
  const s = snap({ tills: [till({ closed_at: "2026-12-23T04:00:00Z" }), till({ id: "t2", business_day: "2026-12-23", opened_at: "2026-12-23T04:10:00Z", opened_by: "simba" })] });
  assert.equal(tillDayAt(s, "2026-12-23T04:05:00Z"), "2026-12-22");
  assert.equal(tillDayAt(s, "2026-12-23T05:00:00Z"), "2026-12-23");
  const gone = snap({ tills: [till({ closed_at: "2026-12-23T04:00:00Z" })] });
  assert.equal(tillDayAt(gone, "2026-12-23T17:00:00Z"), null); // 13 hours later: back to the clock
});

test("till totals: cash in its window, pay later of bills closed in it", () => {
  const t = till({});
  const s = snap({
    tills: [t],
    payments: [
      { id: "p1", bill_id: "b1", method: "cash", amount: 50, kind: "bill", paid_at: "2026-12-22T17:00:00Z", business_day: "2026-12-22" },
      { id: "p2", bill_id: "b1", method: "instapay", amount: 30, kind: "bill", paid_at: "2026-12-22T17:00:00Z", business_day: "2026-12-22" },
      { id: "p3", bill_id: "b0", method: "cash", amount: 999, kind: "bill", paid_at: "2026-12-22T15:00:00Z", business_day: "2026-12-22" },
      { id: "p4", bill_id: "b2", method: "cash", amount: 5, kind: "bill", paid_at: "2026-12-22T17:30:00Z", business_day: "2026-12-22", voided_at: "2026-12-22T17:31:00Z" },
    ],
    cash_outs: [{ id: "c1", business_day: "2026-12-22", amount: 10, reason: "ice", created_at: "2026-12-22T18:00:00Z" }],
    bills: [{ id: "b1", status: "closed", closed_at: "2026-12-22T17:00:00Z", pay_later: 20 }] as unknown as Snapshot["bills"],
  });
  const st = tillStats(s, t, new Date("2026-12-22T20:00:00Z"));
  assert.deepEqual([st.cash, st.instapay, st.cash_out, st.pay_later, st.expected, st.bills], [50, 30, 10, 20, 140, 1]);
});

test("who may confirm a handoff", () => {
  assert.equal(canReceive(snap({}), till({ closed_at: "x", handed_to: "simba" })), true);
  assert.equal(canReceive(snap({}), till({ closed_at: "x", handed_to: "ali" })), false);
  assert.equal(canReceive(snap({}), till({ closed_at: "x", handed_to: null })), true); // went to the owner: anyone else may take it
  assert.equal(canReceive(snap({ me: { user_id: "nour", role: "staff" } as Snapshot["me"] }), till({ closed_at: "x", handed_to: null })), false);
  assert.equal(canReceive(snap({ me: { user_id: "o", role: "owner" } as Snapshot["me"] }), till({ closed_at: "x", handed_to: "ali" })), true);
});

test("counts: clean input, find differences", () => {
  assert.deepEqual(cleanCounts({ a: "3", b: "", c: "-1", d: "x", e: "2.5" }), { a: 3, e: 2.5 });
  assert.deepEqual(countDiffs({ a: 3, b: 2 }, { a: 3, b: 1, c: 9 }), ["b"]);
});
