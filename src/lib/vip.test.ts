import { test } from "node:test";
import assert from "node:assert/strict";
import { fnbTotal, vipOff, vipRates, vipWins } from "./vip.ts";

const shop = { vip_time_pct: 10, vip_fnb_pct: 20 };

test("rates: shop-wide unless the customer has their own; never for accounts or non-VIP", () => {
  assert.deepEqual(vipRates({ vip: true, phone: "01012345678" }, shop), { time_pct: 10, fnb_pct: 20 });
  assert.deepEqual(vipRates({ vip: true, vip_time_pct: 50, vip_fnb_pct: 0, phone: "01012345678" }, shop), { time_pct: 50, fnb_pct: 0 });
  assert.equal(vipRates({ vip: false, phone: "01012345678" }, shop), null);
  assert.equal(vipRates({ vip: true, phone: "takeaway-0a1b2c3d4e5f" }, shop), null);
  assert.equal(vipRates({ vip: true, phone: "station-0a1b2c3d4e5f" }, shop), null);
  assert.equal(vipRates(undefined, shop), null);
});

test("off: time and food rounded apart, like the server (205 room, 3 x 35 food)", () => {
  const off = vipOff({ time_pct: 10, fnb_pct: 20 }, 205, 105)!;
  assert.equal(off.time, 20.5);
  assert.equal(off.fnb, 21);
  assert.equal(off.total, 41.5);
  assert.equal(vipOff(null, 205, 105), null);
  assert.equal(vipOff({ time_pct: 12.5, fnb_pct: 7 }, 33.33, 19.99)!.total, 4.17 + 1.4);
});

test("no stacking: bigger wins, VIP on a tie, nothing when VIP is worth 0", () => {
  const off = vipOff({ time_pct: 10, fnb_pct: 20 }, 100, 50)!; // 10 + 10
  assert.equal(vipWins(off, 0), true);
  assert.equal(vipWins(off, 20), true);
  assert.equal(vipWins(off, 20.01), false);
  assert.equal(vipWins(vipOff({ time_pct: 0, fnb_pct: 0 }, 100, 50), 0), false);
  assert.equal(vipWins(null, 0), false);
});

test("food & drinks: menu lines only, cancelled lines out", () => {
  assert.equal(fnbTotal([
    { menu_item_id: "tea", qty: 2, unit_price: 20 },
    { menu_item_id: null, qty: 1, unit_price: 400 }, // hour pack
    { menu_item_id: "cake", qty: 1, unit_price: 55, voided_at: "2026-12-23T00:00:00Z" },
  ]), 40);
});
