import { test, expect, type Page } from "@playwright/test";
import { sql } from "./helpers";

// Pictures of the assistant on a phone, for design review. The assistant's replies are stubbed here,
// so this needs no Google key; the real pipeline is covered in customer.spec.ts and the unit tests.
// CI keeps the pictures as the "assistant-screenshots" artifact.

const SHOTS = "e2e-shots";

async function stubAssistant(page: Page, lang: "ar" | "en") {
  const espresso = sql(`select id from menu_items where name_en = 'Espresso' limit 1`);
  const water = sql(`select id from menu_items where name_en = 'Water' limit 1`);
  const croissant = sql(`select id from menu_items where name_en = 'Butter croissant' limit 1`);
  await page.route("**/api/voice", (route) =>
    route.fulfill({
      json: {
        ok: true,
        request_id: "00000000-0000-4000-8000-000000000001",
        path: "bot",
        transcript: "",
        language: lang,
        intent: "order",
        reply: lang === "ar" ? "تمام، حطيت ٢ إسبريسو وواحد مياه. راجع الطلب ودوس ابعت." : "Done: 2 espressos and a water. Check your order and tap Send.",
        flag: "none",
        lines: [
          { menu_item_id: espresso, qty: 2, options: [], note: "", needs_choice: false },
          { menu_item_id: water, qty: 1, options: [], note: "", needs_choice: false },
        ],
        unsure: [],
        sold_out: [],
        show: [espresso, water, croissant],
        nudge: { kind: "pair", text: lang === "ar" ? "ناس كتير بتاخد كرواسون زبدة مع الإسبريسو. أضيفه؟" : "People often have a butter croissant with espresso. Add one?", item_id: croissant },
      },
    }),
  );
}

for (const lang of ["ar", "en"] as const) {
  test(`assistant pictures on a phone (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript((l) => {
      localStorage.setItem("dot.lang", l);
      localStorage.setItem("dot.installed", "1");
    }, lang);
    sql(`update settings set voice_enabled = true where id = 1`);
    try {
      await stubAssistant(page, lang);
      await page.goto("/menu");
      const bar = page.locator("[data-assistant-bar]");
      await expect(bar).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/${lang}-1-menu-bar.png` });

      await bar.click();
      const chat = page.locator("[data-assistant-chat]");
      await expect(chat).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/${lang}-2-chat-empty.png` });

      const box = chat.getByRole("textbox");
      await box.fill(lang === "ar" ? "اتنين إسبريسو وواحد مياه" : "two espressos and a water");
      // The send button sits inside the phone's screen, next to the box.
      const send = await chat.locator("button[type=submit]").boundingBox();
      expect(send && send.x >= 0 && send.x + send.width <= 390 && send.y + send.height <= 844, `send button at ${JSON.stringify(send)}`).toBeTruthy();
      await box.press("Enter");
      await expect(chat.locator("[data-voice-nudge]")).toBeVisible();
      // Menu cards come from live menu data, and the order waits for the customer's Confirm.
      await expect(chat.locator("[data-chat-item]")).toHaveCount(3);
      await expect(chat.locator("[data-chat-confirm]")).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/${lang}-3-chat-reply.png` });
      await chat.locator("[data-chat-confirm]").scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${SHOTS}/${lang}-3b-chat-confirm.png` });

      await page.keyboard.press("Escape");
      await expect(chat).toHaveCount(0);
      await page.screenshot({ path: `${SHOTS}/${lang}-4-menu-with-cart.png` });
    } finally {
      sql(`update settings set voice_enabled = false where id = 1`);
    }
  });
}

test("chat: nothing is ordered until the customer taps Confirm, then the order is placed with its status", async ({ page }) => {
  const token = sql(`select qr_token from places where name_en = 'Table 2'`);
  const phone = "010" + String(Date.now()).slice(-8);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript((p) => {
    localStorage.setItem("dot.lang", "en");
    localStorage.setItem("dot.installed", "1");
    localStorage.setItem("dot.me", JSON.stringify({ phone: p, code: "", name: "" }));
  }, phone);
  sql(`update settings set voice_enabled = true where id = 1`);
  try {
    await stubAssistant(page, "en");
    await page.goto(`/menu?t=${token}`);
    await page.locator("[data-assistant-bar]").click();
    const chat = page.locator("[data-assistant-chat]");
    await chat.getByRole("textbox").fill("two espressos and a water");
    await chat.getByRole("textbox").press("Enter");
    const confirm = chat.locator("[data-chat-confirm]");
    await expect(confirm).toContainText("Table 2");
    await expect(confirm).toContainText("Espresso");
    expect(sql(`select count(*) from orders o join customers c on c.id = o.customer_id where c.phone = '${phone}'`)).toBe("0");

    // A card's + adds one more, and the confirm card follows the cart.
    await chat.locator("[data-chat-item]").filter({ hasText: "Water" }).first().getByRole("button", { name: "+ Water" }).click();
    await expect(confirm).toContainText("2× Water");

    await chat.locator("[data-chat-confirm-button]").click();
    await expect(chat.locator("[data-chat-placed]")).toBeVisible();
    await expect.poll(() => sql(`select coalesce(sum(oi.qty), 0) from order_items oi join orders o on o.id = oi.order_id join customers c on c.id = o.customer_id where c.phone = '${phone}'`)).toBe("4");
  } finally {
    sql(`update settings set voice_enabled = false where id = 1`);
    // Out of the counter's queue, so later tests accept their own orders.
    sql(`update orders set status = 'rejected' where customer_id in (select id from customers where phone = '${phone}') and status = 'new'`);
  }
});

test("chat booking: a card to check, and only the customer's tap sends the request", async ({ page }) => {
  const room = sql(`select id from places where kind = 'room' and active order by sort limit 1`);
  const phone = "010" + String(Date.now()).slice(-8);
  const day = sql(`select to_char((now() at time zone 'Africa/Cairo')::date + 3, 'YYYY-MM-DD')`);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript((p) => {
    localStorage.setItem("dot.lang", "en");
    localStorage.setItem("dot.installed", "1");
    localStorage.setItem("dot.me", JSON.stringify({ phone: p, code: "", name: "" }));
  }, phone);
  sql(`update settings set voice_enabled = true where id = 1`);
  try {
    await page.route("**/api/voice", (route) =>
      route.fulfill({
        json: {
          ok: true, request_id: "00000000-0000-4000-8000-000000000002", path: "bot", transcript: "", language: "en", intent: "rooms",
          reply: "Here's the booking. Check it and send the request; the team confirms it.", flag: "none",
          lines: [], unsure: [], sold_out: [], show: [], nudge: null,
          booking: { place_id: room, day, start: "18:00", minutes: 120 },
        },
      }),
    );
    await page.goto("/menu");
    await page.locator("[data-assistant-bar]").click();
    const chat = page.locator("[data-assistant-chat]");
    await chat.getByRole("textbox").fill("book room 1 in three days 6 to 8");
    await chat.getByRole("textbox").press("Enter");
    const card = chat.locator("[data-chat-booking]");
    await expect(card).toBeVisible();
    await expect(card.getByText("Free", { exact: true })).toBeVisible();
    await card.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/en-5-chat-booking.png` });
    expect(sql(`select count(*) from bookings b join customers c on c.id = b.customer_id where c.phone = '${phone}'`)).toBe("0");

    await card.locator("[data-chat-booking-send]").click();
    await expect(chat.locator("[data-chat-booked]")).toBeVisible();
    await expect.poll(() => sql(`select b.status || ' ' || b.duration_minutes from bookings b join customers c on c.id = b.customer_id where c.phone = '${phone}'`)).toBe("pending 120");
    await page.screenshot({ path: `${SHOTS}/en-6-chat-booked.png` });
  } finally {
    sql(`update settings set voice_enabled = false where id = 1`);
  }
});

test("chat order: the phone is asked on the card, without leaving the chat, and a known number needs no code on its own phone", async ({ browser }) => {
  const token = sql(`select qr_token from places where name_en = 'Table 2'`);
  const phone = "010" + String(Date.now()).slice(-8);
  const run = async (expectCode: boolean) => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(() => {
      localStorage.setItem("dot.lang", "en");
      localStorage.setItem("dot.installed", "1");
    });
    await stubAssistant(page, "en");
    await page.goto(`/menu?t=${token}`);
    await page.locator("[data-assistant-bar]").click();
    const chat = page.locator("[data-assistant-chat]");
    await chat.getByRole("textbox").fill("two espressos and a water");
    await chat.getByRole("textbox").press("Enter");
    const card = chat.locator("[data-chat-confirm]");
    await card.locator("[data-chat-confirm-phone]").fill(phone);
    await card.locator("[data-chat-confirm-button]").click();
    if (expectCode) {
      // A number with an account, on another account's phone, needs its code right on the card.
      await expect(card.locator("[data-chat-confirm-code]")).toBeVisible();
      await expect(chat).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/en-7-chat-code.png` });
      await card.locator("[data-chat-confirm-code]").fill(sql(`select code from customers where phone = '${phone}'`));
      await card.locator("[data-chat-confirm-button]").click();
    }
    await expect(chat.locator("[data-chat-placed]")).toBeVisible();
    await page.close();
  };
  sql(`update settings set voice_enabled = true where id = 1`);
  try {
    await run(false);
    // The same customer again from a cleared browser on the same phone: phone only.
    await run(false);
    await expect.poll(() => sql(`select count(*) from orders o join customers c on c.id = o.customer_id where c.phone = '${phone}'`)).toBe("2");
  } finally {
    sql(`update settings set voice_enabled = false where id = 1`);
    sql(`update orders set status = 'rejected' where customer_id in (select id from customers where phone = '${phone}') and status = 'new'`);
  }
});

test("phone only: no code on a phone's own number; another account on the same phone needs its code", async ({ browser }) => {
  const token = sql(`select qr_token from places where name_en = 'Table 2'`);
  const stamp = String(Date.now()).slice(-7);
  const mohamed = "0101" + stamp;
  const hamza = "0102" + stamp;
  sql(`insert into customers (phone, name, code) values ('${hamza}', 'Hamza', '${stamp.slice(-6)}')`);
  const order = async (page: import("@playwright/test").Page, phone: string) => {
    await page.goto(`/menu?t=${token}`);
    await page.locator("[data-assistant-bar]").click();
    const chat = page.locator("[data-assistant-chat]");
    await chat.getByRole("textbox").fill("two espressos and a water");
    await chat.getByRole("textbox").press("Enter");
    const card = chat.locator("[data-chat-confirm]");
    await card.locator("[data-chat-confirm-phone]").fill(phone);
    await card.locator("[data-chat-confirm-button]").click();
    return chat;
  };
  const phonePage = async (width: number) => {
    const ctx = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      localStorage.setItem("dot.lang", "en");
      localStorage.setItem("dot.installed", "1");
    });
    await stubAssistant(page, "en");
    return { ctx, page };
  };
  sql(`update settings set voice_enabled = true where id = 1`);
  try {
    // Mohamed's phone: his own new number, no code.
    const a = await phonePage(390);
    let chat = await order(a.page, mohamed);
    await expect(chat.locator("[data-chat-placed]")).toBeVisible();
    // He forgets himself on this phone and types Hamza's number: the card asks for Hamza's code.
    await a.page.evaluate(() => localStorage.removeItem("dot.me"));
    chat = await order(a.page, hamza);
    await expect(chat.locator("[data-chat-confirm-code]")).toBeVisible();
    expect(sql(`select count(*) from orders o join customers c on c.id = o.customer_id where c.phone = '${hamza}'`)).toBe("0");
    await a.ctx.close();

    // Hamza on his own phone (a different screen): phone only is enough.
    const b = await phonePage(412);
    chat = await order(b.page, hamza);
    await expect(chat.locator("[data-chat-placed]")).toBeVisible();
    await b.ctx.close();
    await expect.poll(() => sql(`select count(*) from orders o join customers c on c.id = o.customer_id where c.phone in ('${mohamed}', '${hamza}')`)).toBe("2");
  } finally {
    sql(`update settings set voice_enabled = false where id = 1`);
    sql(`update orders set status = 'rejected' where customer_id in (select id from customers where phone in ('${mohamed}', '${hamza}')) and status = 'new'`);
  }
});
