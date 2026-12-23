import { test, expect } from "@playwright/test";
import { openStart, roomTile, signIn, sql } from "./helpers";

test.describe.configure({ mode: "serial" });

test("room session from start to paid bill", async ({ page }) => {
  await signIn(page);
  const phone = "011" + String(Date.now()).slice(-8);

  const start = await openStart(page, "Room 2");
  await start.locator("#customer-search").fill(phone);
  await start.getByRole("button", { name: "Add customer" }).click();
  await expect(start.getByText(phone)).toBeVisible();
  await start.getByRole("button", { name: "Start session" }).click();

  await expect.poll(() => sql(`select count(*) from room_sessions s join places p on p.id = s.place_id where p.name_en = 'Room 2' and s.status = 'active'`)).toBe("1");

  await roomTile(page, "Room 2").click();
  await page.getByRole("dialog").getByRole("button", { name: "End session" }).click();
  await page.getByRole("button", { name: /End and calculate/ }).click();
  await expect.poll(() => sql(`select count(*) from room_sessions s join places p on p.id = s.place_id where p.name_en = 'Room 2' and s.status = 'active'`)).toBe("0");

  // Minimum one hour at the PlayStation single rate (120).
  await expect.poll(() => sql(`select room_fee_share from bills b join customers c on c.id = b.customer_id where c.phone = '${phone}' and b.status = 'open'`)).toBe("120.00");

  await page.keyboard.press("Escape");
  await roomTile(page, "Room 2").click();
  await page.getByRole("dialog").getByRole("button", { name: "Checkout" }).first().click();
  const co = page.getByRole("dialog").last();
  await co.getByRole("button", { name: "Rest" }).first().click();
  await co.getByText("Print receipt").click(); // no print dialog in CI
  await co.getByRole("button", { name: /Close bill/ }).click();

  await expect.poll(() => sql(`select b.status || ':' || b.total from bills b join customers c on c.id = b.customer_id where c.phone = '${phone}' order by b.opened_at desc limit 1`)).toBe("closed:120.00");
  await expect.poll(() => sql(`select coalesce(sum(p.amount), 0) from payments p join bills b on b.id = p.bill_id join customers c on c.id = b.customer_id where c.phone = '${phone}' and p.method = 'cash'`)).toBe("120.00");
});

test("work continues offline and syncs when back online", async ({ page, context }) => {
  await signIn(page);
  const phone = "012" + String(Date.now()).slice(-8);
  await context.setOffline(true);
  await expect(page.getByText("Offline", { exact: false }).first()).toBeVisible({ timeout: 20_000 });

  const start = await openStart(page, "Room 3");
  await start.locator("#customer-search").fill(phone);
  await start.getByRole("button", { name: "Add customer" }).click();
  await start.getByRole("button", { name: "Start session" }).click();
  await expect(roomTile(page, "Room 3")).toContainText("In use");
  expect(sql(`select count(*) from customers where phone = '${phone}'`)).toBe("0");

  await context.setOffline(false);
  await expect.poll(() => sql(`select count(*) from room_sessions s join customers c on c.id = s.booker_customer_id where c.phone = '${phone}' and s.status = 'active'`), { timeout: 45_000 }).toBe("1");
});

test("a sale lowers stock, sells the item out at zero, and the owner sees it", async ({ page }) => {
  const walkIn = "015" + String(Date.now()).slice(-8);
  const id = sql(`update menu_items set track_stock = true, stock_qty = 1, low_stock_at = 1 where name_en = 'Espresso' returning id`);
  const owner = sql(`select user_id from staff_profiles where phone = '01000000001'`);
  const asOwner = `select set_config('request.jwt.claims', json_build_object('sub', '${owner}', 'role', 'authenticated')::text, false);`;
  sql(`${asOwner} select public.staff_op3('{"id":"${crypto.randomUUID()}","type":"ensure_customer","payload":{"id":"${crypto.randomUUID()}","phone":"${walkIn}"}}'::jsonb);`);
  const cust = sql(`select id from customers where phone = '${walkIn}'`);
  const bill = crypto.randomUUID();
  sql(`${asOwner} select public.staff_op3('{"id":"${crypto.randomUUID()}","type":"open_bill","payload":{"id":"${bill}","customer_id":"${cust}"}}'::jsonb);`);
  sql(`${asOwner} select public.staff_op3('{"id":"${crypto.randomUUID()}","type":"staff_order","payload":{"bill_id":"${bill}","order_id":"${crypto.randomUUID()}","items":[{"id":"${crypto.randomUUID()}","menu_item_id":"${id}","qty":1,"options":[]}]}}'::jsonb);`);
  expect(sql(`select stock_qty || ':' || available from menu_items where id = '${id}'`)).toBe("0.00:false");

  await signIn(page);
  await page.getByRole("button", { name: "Reports", exact: true }).click();
  await expect(page.getByText("Today so far")).toBeVisible();
  await expect(page.getByText("Running low", { exact: true }).locator("..").getByText("Espresso")).toBeVisible();
});

test("owner searches the menu editor by item or category", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  const search = page.locator("#menu-admin-search");
  await search.fill("brownie");
  await expect(page.getByText("براوني · Brownie")).toBeVisible();
  await expect(page.getByText("شاي · Tea")).toHaveCount(0);
  // A category name keeps the whole category.
  await search.fill("snacks");
  await expect(page.getByText("شيبسي · Chips")).toBeVisible();
  await expect(page.getByText("براوني · Brownie")).toHaveCount(0);
  await search.fill("zzzz");
  await expect(page.getByText("No results for “zzzz”")).toBeVisible();
});

test("counter takeaway for a customer with a custom menu shows their menu and prices", async ({ page }) => {
  const phone = "016" + String(Date.now()).slice(-8);
  const owner = sql(`select user_id from staff_profiles where phone = '01000000001'`);
  const asOwner = `select set_config('request.jwt.claims', json_build_object('sub', '${owner}', 'role', 'authenticated')::text, false);`;
  const menu = sql(`insert into custom_menus (name_ar, name_en) values ('خاص', 'E2E pad menu') returning id`);
  sql(`insert into custom_menu_items (menu_id, menu_item_id, price) select '${menu}', id, 7 from menu_items where name_en = 'Tea'`);
  sql(`${asOwner} select public.owner_add_member('menu', '${menu}', '${phone}', 'Pad Customer');`);
  const cust = sql(`select id from customers where phone = '${phone}'`);
  const bill = crypto.randomUUID();
  sql(`${asOwner} select public.staff_op3('{"id":"${crypto.randomUUID()}","type":"open_bill","payload":{"id":"${bill}","customer_id":"${cust}"}}'::jsonb);`);

  await signIn(page);
  const card = page.locator(`[data-bill="${bill}"]`);
  await card.getByRole("button", { name: "Add items" }).click();
  const pad = page.getByRole("dialog");
  await expect(pad.locator("#order-pad-custom")).toHaveText("This customer's custom menu and prices");
  const tea = pad.getByRole("button", { name: /^Tea/ });
  await expect(tea).toBeVisible();
  await expect(tea).toContainText("7");
  await expect(pad.getByRole("button", { name: /^Espresso/ })).toHaveCount(0);
  // Staff can still sell something off their menu, at the regular price.
  await pad.locator("#order-pad-full").click();
  await expect(pad.getByRole("button", { name: /^Espresso/ })).toBeVisible();
  await expect(tea).toContainText("7");
});

test("on a phone, the pad's category tabs show, and one item cancels on its own with its reason", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 740 });
  const phone = "017" + String(Date.now()).slice(-8);
  const owner = sql(`select user_id from staff_profiles where phone = '01000000001'`);
  const asOwner = `select set_config('request.jwt.claims', json_build_object('sub', '${owner}', 'role', 'authenticated')::text, false);`;
  const cust = crypto.randomUUID();
  const bill = crypto.randomUUID();
  sql(`${asOwner} select public.staff_op3('{"id":"${crypto.randomUUID()}","type":"ensure_customer","payload":{"id":"${cust}","phone":"${phone}"}}'::jsonb);`);
  sql(`${asOwner} select public.staff_op3('{"id":"${crypto.randomUUID()}","type":"open_bill","payload":{"id":"${bill}","customer_id":"${cust}"}}'::jsonb);`);

  await signIn(page);
  const card = page.locator(`[data-bill="${bill}"]`);
  await card.getByRole("button", { name: "Add items" }).click();
  const pad = page.getByRole("dialog");
  // The tab strip used to be squeezed to a thin empty bar once the menu was taller than the sheet.
  const firstTab = pad.locator("#order-pad-cats button").first();
  await expect(firstTab).toBeVisible();
  expect((await firstTab.boundingBox())!.height).toBeGreaterThanOrEqual(36);

  // Two plain items (no options sheet), regular menu, in stock.
  const names = sql(`select string_agg(name_en, '|' order by sort) from (select name_en, sort from menu_items where active and public and available and options = '[]'::jsonb and (not track_stock or stock_qty > 5) order by sort limit 2) x`).split("|");
  for (const name of names) {
    await pad.locator("#order-pad-search").fill(name);
    await pad.getByRole("button", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).first().click();
  }
  await pad.getByRole("button", { name: /^Add to bill/ }).click();

  await expect(card.getByRole("button", { name: "Cancel whole order (2 items)" })).toBeVisible();
  await card.locator("[data-cancel-item]").first().click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("button", { name: "Cancel item" })).toBeDisabled();
  await sheet.locator("#void-reason").fill("extra");
  await sheet.getByRole("button", { name: "Cancel item" }).click();
  await expect(card.locator("[data-cancel-item]")).toHaveCount(1);
  await expect(card.getByRole("button", { name: "Cancel order" })).toBeVisible();
  const list = card.locator("[data-cancelled-list]");
  await expect(list.locator("summary")).toHaveText("Cancelled (1)");
  await list.locator("summary").click();
  await expect(list).toContainText("extra");
});

test("cancel 1 of 3 teas with a reason, then change the sugar before serving", async ({ page }) => {
  const phone = "018" + String(Date.now()).slice(-8);
  const owner = sql(`select user_id from staff_profiles where phone = '01000000001'`);
  const asOwner = `select set_config('request.jwt.claims', json_build_object('sub', '${owner}', 'role', 'authenticated')::text, false);`;
  const cust = crypto.randomUUID();
  const bill = crypto.randomUUID();
  const item = crypto.randomUUID();
  const tea = sql(`select id from menu_items where name_en = 'Tea'`);
  const [grp, first, second] = sql(`select options->0->>'id' || '|' || (options->0->'choices'->0->>'id') || '|' || (options->0->'choices'->1->>'id') from menu_items where id = '${tea}'`).split("|");
  const op = (type: string, payload: object) => `${asOwner} select public.staff_op10('${JSON.stringify({ id: crypto.randomUUID(), type, payload })}'::jsonb);`;
  sql(op("ensure_customer", { id: cust, phone }));
  sql(op("open_bill", { id: bill, customer_id: cust }));
  sql(op("staff_order", { bill_id: bill, order_id: crypto.randomUUID(), items: [{ id: item, menu_item_id: tea, qty: 3, options: [{ group_id: grp, choice_id: first }] }] }));

  await signIn(page);
  const card = page.locator(`[data-bill="${bill}"]`);
  const line = card.locator(`[data-item="${item}"]`);
  await expect(line).toContainText("3×");
  await card.locator(`[data-cancel-item="${item}"]`).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.locator("#cancel-qty")).toHaveText("1");
  await sheet.locator("#void-reason").fill("extra");
  await sheet.getByRole("button", { name: "Cancel 1 of 3" }).click();
  await expect(line).toContainText("2×");
  await expect(card.locator("[data-cancelled-list] summary")).toHaveText("Cancelled (1)");

  await line.getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog");
  await edit.locator(`[data-choice="${grp}:${second}"]`).click();
  await edit.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => sql(`select options->0->>'choice_id' from order_items where id = '${item}'`)).toBe(second);
  await expect.poll(() => sql(`select qty from order_items where id = '${item}'`)).toBe("2");
});

test("a VIP customer shows the crown and checkout takes the VIP discount off by itself", async ({ page }) => {
  const phone = "017" + String(Date.now()).slice(-8);
  const owner = sql(`select user_id from staff_profiles where phone = '01000000001'`);
  const asOwner = `select set_config('request.jwt.claims', json_build_object('sub', '${owner}', 'role', 'authenticated')::text, false);`;
  const cust = crypto.randomUUID();
  const bill = crypto.randomUUID();
  sql(`update settings set vip_time_pct = 10, vip_fnb_pct = 20 where id = 1`);
  sql(`${asOwner} select public.staff_op10('{"id":"${crypto.randomUUID()}","type":"ensure_customer","payload":{"id":"${cust}","phone":"${phone}","name":"VIP Guest"}}'::jsonb);`);
  sql(`${asOwner} select public.owner_set_vip('${cust}', true);`);
  sql(`${asOwner} select public.staff_op10('{"id":"${crypto.randomUUID()}","type":"open_bill","payload":{"id":"${bill}","customer_id":"${cust}"}}'::jsonb);`);
  const tea = sql(`select id from menu_items where name_en = 'Tea'`);
  sql(`${asOwner} select public.staff_op10('{"id":"${crypto.randomUUID()}","type":"staff_order","payload":{"bill_id":"${bill}","order_id":"${crypto.randomUUID()}","items":[{"id":"${crypto.randomUUID()}","menu_item_id":"${tea}","qty":5,"options":[]}]}}'::jsonb);`);
  sql(`update bills set room_fee_share = 100 where id = '${bill}'`);
  const items = Number(sql(`select sum(oi.qty * oi.unit_price) from order_items oi join orders o on o.id = oi.order_id where o.bill_id = '${bill}'`));
  const fnbOff = Math.round(items * 0.2 * 100) / 100;
  const total = (100 + items - 10 - fnbOff).toFixed(2);

  await signIn(page);
  const card = page.locator(`[data-bill="${bill}"]`);
  await expect(card.locator("[data-vip]")).toBeVisible();
  await card.getByRole("button", { name: "Checkout" }).click();
  const co = page.getByRole("dialog").last();
  await expect(co.locator("[data-vip-time]")).toContainText("10");
  await expect(co.locator("[data-vip-fnb]")).toContainText(String(fnbOff));
  await co.getByRole("button", { name: "Rest" }).first().click();
  await co.getByText("Print receipt").click(); // no print dialog in CI
  await co.getByRole("button", { name: /Close bill/ }).click();

  await expect.poll(() => sql(`select status || ':' || discount_kind || ':' || total || ':' || vip_time_off from bills where id = '${bill}'`)).toBe(`closed:vip:${total}:10.00`);
  sql(`update settings set vip_time_pct = 0, vip_fnb_pct = 0 where id = 1`);
});
