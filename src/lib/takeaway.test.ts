import { test } from "node:test";
import assert from "node:assert/strict";
import { isTakeaway, shownPhone, takeawayPhone, whoLabel } from "./takeaway.ts";

test("takeaway phone matches the server's: prefix + first 12 hex digits of the id", () => {
  assert.equal(takeawayPhone("0A1B2C3D-4E5F-4a7b-8c9d-0e1f2a3b4c5d"), "takeaway-0a1b2c3d4e5f");
  assert.match(takeawayPhone(crypto.randomUUID()), /^takeaway-[0-9a-f]{12}$/);
});

test("labels: takeaway with and without a label, regular customers unchanged", () => {
  const id = crypto.randomUUID();
  assert.equal(whoLabel({ name: "", phone: takeawayPhone(id) }, "Takeaway"), "Takeaway");
  assert.equal(whoLabel({ name: "Ahmed, black car", phone: takeawayPhone(id) }, "Takeaway"), "Takeaway · Ahmed, black car");
  assert.equal(whoLabel({ name: "Sara", phone: "01012345678" }, "Takeaway"), "Sara");
  assert.equal(whoLabel({ name: "", phone: "01012345678" }, "Takeaway"), "01012345678");
  assert.equal(whoLabel(null, "Takeaway"), "—");
});

test("a takeaway bill shows no phone, and station accounts are not takeaway", () => {
  assert.equal(shownPhone({ phone: takeawayPhone(crypto.randomUUID()) }), "");
  assert.equal(shownPhone({ phone: "01012345678" }), "01012345678");
  assert.ok(!isTakeaway({ phone: "station-0a1b2c3d4e5f" }));
  assert.ok(isTakeaway({ phone: "takeaway-0a1b2c3d4e5f" }));
});
