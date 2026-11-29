import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, dayRate, lateMinutes, loanBalance, monthRange, payslip, spanMinutes, weekStart, workedMinutes } from "./staffpay.ts";

test("weeks start on Saturday", () => {
  assert.equal(weekStart("2026-11-28"), "2026-11-28"); // Sat
  assert.equal(weekStart("2026-11-29"), "2026-11-28"); // Sun
  assert.equal(weekStart("2026-12-04"), "2026-11-28"); // Fri
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
});

test("month range rolls the year", () => {
  assert.deepEqual(monthRange("2026-12"), ["2026-12-01", "2027-01-01"]);
  assert.deepEqual(monthRange("2026-03-01"), ["2026-03-01", "2026-04-01"]);
});

test("overnight shifts and hours worked", () => {
  assert.equal(spanMinutes("09:00", "17:00"), 480);
  assert.equal(spanMinutes("22:00", "06:00"), 480);
  assert.equal(workedMinutes({ starts: "22:00", ends: "06:00", status: "present", clock_in: null, clock_out: null }), 480);
  assert.equal(workedMinutes({ starts: "09:00", ends: "17:00", status: "late", clock_in: "09:30", clock_out: "17:00" }), 450);
  assert.equal(workedMinutes({ starts: "09:00", ends: "17:00", status: "absent", clock_in: null, clock_out: null }), 0);
});

test("late minutes, also across midnight", () => {
  assert.equal(lateMinutes("09:00", "09:20"), 20);
  assert.equal(lateMinutes("09:00", "08:50"), 0);
  assert.equal(lateMinutes("23:50", "00:10"), 20);
  assert.equal(lateMinutes("09:00", null), 0);
});

test("payslip and loan balance", () => {
  const e = [
    { kind: "advance" as const, amount: 500 },
    { kind: "deduction" as const, amount: 200 },
    { kind: "repayment" as const, amount: 300 },
    { kind: "bonus" as const, amount: 100 },
    { kind: "loan" as const, amount: 2000 },
  ];
  assert.deepEqual(payslip(6000, e), { salary: 6000, bonus: 100, advance: 500, deduction: 200, repayment: 300, net: 5100 });
  assert.equal(loanBalance(e), 1700);
  assert.equal(dayRate(6000), 200);
});
