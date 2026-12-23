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
      await page.screenshot({ path: `${SHOTS}/${lang}-3-chat-reply.png` });

      await page.keyboard.press("Escape");
      await expect(chat).toHaveCount(0);
      await page.screenshot({ path: `${SHOTS}/${lang}-4-menu-with-cart.png` });
    } finally {
      sql(`update settings set voice_enabled = false where id = 1`);
    }
  });
}
