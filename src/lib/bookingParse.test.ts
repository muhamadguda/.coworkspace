import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBooking } from "./bookingParse.ts";
import { inShopHours } from "./cairoTime.ts";

const rooms = [
  { id: "ps", name_ar: "أوضة البلايستيشن", name_en: "PlayStation room" },
  { id: "meet", name_ar: "أوضة الاجتماعات", name_en: "Meeting room" },
];
const now = new Date("2026-12-23T10:00:00Z"); // Wednesday, noon in Cairo
const p = (t: string) => parseBooking(t, rooms, now);

test("booking: room, day, time and length in English and Egyptian Arabic", () => {
  assert.deepEqual(p("PlayStation room Friday 6 to 8"), { wants: true, roomId: "ps", day: "2026-12-25", start: "18:00", minutes: 120 });
  assert.deepEqual(p("عايز احجز اوضة البلايستيشن بكره من ٧ ل ١٠"), { wants: true, roomId: "ps", day: "2026-12-24", start: "19:00", minutes: 180 });
  assert.deepEqual(p("احجزلي اوضه الاجتماعات الخميس الساعه سته ساعتين"), { wants: true, roomId: "meet", day: "2026-12-24", start: "18:00", minutes: 120 });
  assert.deepEqual(p("book the meeting room at 3 for 2 hours"), { wants: true, roomId: "meet", day: null, start: "15:00", minutes: 120 });
  assert.deepEqual(p("احجز الجمعه من سبعه لتسعه"), { wants: true, roomId: null, day: "2026-12-25", start: "19:00", minutes: 120 });
  assert.equal(p("book a room tomorrow 10pm to 1am").minutes, 180, "past midnight");
  assert.equal(p("book ps tonight 9 to 11").roomId, "ps", "short names");
  assert.equal(p("book at 10am").start, "10:00");
});

test("booking: an order or a plain question is not a booking", () => {
  assert.equal(p("عايز ٢ شاي").wants, false);
  assert.equal(p("اوضة البلايستيشن فاضيه؟").wants, false);
});

test("shop hours: same rule as the database", () => {
  const at = (h: string) => new Date(`2026-12-25T${h}:00+02:00`).toISOString();
  assert.ok(inShopHours(at("18:00"), 120, "10:00", "02:00"));
  assert.ok(inShopHours(at("23:30"), 150, "10:00", "02:00"));
  assert.ok(!inShopHours(at("23:30"), 180, "10:00", "02:00"));
  assert.ok(inShopHours(at("01:00"), 60, "10:00", "02:00"));
  assert.ok(!inShopHours(at("08:00"), 60, "10:00", "02:00"));
  assert.ok(inShopHours(at("08:00"), 60, null, null), "no hours: always open");
});

test("booking: numbered rooms, and an hour is not a room number", () => {
  const numbered = [
    { id: "r1", name_ar: "أوضة ١", name_en: "Room 1" },
    { id: "r2", name_ar: "أوضة ٢", name_en: "Room 2" },
  ];
  assert.equal(parseBooking("احجز اوضه ٢ بكره الساعه ١", numbered, now).roomId, "r2");
  assert.equal(parseBooking("book room 1 at 2", numbered, now).roomId, "r1");
  assert.equal(parseBooking("book a room at 2", numbered, now).roomId, null);
});

test("booking: customers can say workspace (ورك سبيس) for a space", () => {
  const spaces = [
    { id: "w1", name_ar: "ورك سبيس ١", name_en: "Workspace 1" },
    { id: "w2", name_ar: "ورك سبيس ٢", name_en: "Workspace 2" },
  ];
  assert.equal(parseBooking("احجز ورك سبيس ٢ بكره من ٦ ل ٨", spaces, now).roomId, "w2");
  assert.equal(parseBooking("book workspace 1 friday at 7", spaces, now).roomId, "w1");
});
