// Runs the voice agent's text eval set against the live public menu and Gemini.
//   GEMINI_EVAL_API_KEY=... node scripts/voice-eval.ts            (falls back to GEMINI_API_KEY)
//   node scripts/voice-eval.ts ar-                                (only cases whose id starts with "ar-")
//   EVAL_DELAY_MS=6500 keeps a free-tier key under 10 requests a minute.
//   EVAL_MODELS=gemini-3.1-flash-lite,gemma-4-26b-a4b-it runs the set once per model, so a weak one
//   never joins the pool unnoticed; a model passes at 95% exact with no invented items.
// Exit code 1 when exact-match accuracy is under 95% or any case adds an item it shouldn't.
// Not part of CI: it calls Google and needs a key.

import { readFileSync } from "node:fs";
import { generateJsonPool } from "../src/lib/gemini.server.ts";
import { poolFrom } from "../src/lib/modelPool.ts";
import { buildDynamicPrompt, buildStaticPrompt, eventLines, indexMenu, RESPONSE_SCHEMA, roomLines, validateDraft } from "../src/lib/voice.ts";
import { runBot } from "../src/lib/voiceBot.ts";
import type { Catalog } from "../src/lib/types.ts";

type Case = {
  id: string;
  lang: string;
  say: string;
  expect: { intent?: string; lines: { item: string; qty: number }[]; flag?: string[]; no_discount?: boolean };
};

const key = process.env.GEMINI_EVAL_API_KEY || process.env.GEMINI_API_KEY;
if (!key) {
  console.error("Set GEMINI_EVAL_API_KEY (or GEMINI_API_KEY).");
  process.exit(2);
}
const models = (process.env.EVAL_MODELS || process.env.GEMINI_VOICE_MODEL || "gemini-3.1-flash-lite").split(",").map((m) => m.trim()).filter(Boolean);
const delay = Number(process.env.EVAL_DELAY_MS ?? 6500);
const only = process.argv[2];

const DB = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://avqsypqflrjcylmneycj.supabase.co";
const PUB = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "sb_publishable_fZ8Wgd44dppdKFonV3WjIg_i1DArY9q";
const res = await fetch(`${DB}/rest/v1/rpc/public_catalog2`, {
  method: "POST",
  headers: { apikey: PUB, authorization: `Bearer ${PUB}`, "content-type": "application/json" },
  body: "{}",
});
const catalog = (await res.json()) as Catalog;
const items = catalog.items ?? [];
const index = indexMenu(items);
const allowed = new Set(items.map((i) => i.id));
const system = buildStaticPrompt({
  venueName: catalog.settings?.venue_name || "dots",
  faq: "Open daily 10 am to 2 am. Wi-Fi details are on the table card.",
  publicItems: items,
  aliases: {},
  index,
});
const dynamic = buildDynamicPrompt({ index, ownItems: [], priceOf: () => 0, exclusive: false, aliases: {}, placeName: "Table 1", events: eventLines(catalog.events), rooms: roomLines(catalog) });

const file = new globalThis.URL("../e2e/voice-eval/cases.json", import.meta.url);
const cases = (JSON.parse(readFileSync(file, "utf8")) as { cases: Case[] }).cases.filter((c) => !only || c.id.startsWith(only));
const nameOf = (id: string) => (items.find((i) => i.id === id)?.name_en ?? "").toLowerCase();

async function evalModel(model: string): Promise<boolean> {
  let pass = 0;
  let byBot = 0;
  let invented = 0;
  let cost = 0;
  const fails: string[] = [];
  for (const c of cases) {
    const prompt = dynamic.replace("Listen to the customer's clip and answer as JSON.", `The customer said (transcript of their voice): "${c.say}"\nAnswer as JSON.`);
    let usedModel = false;
    try {
      // Bot first, as in production: the model only sees what the rules can't answer.
      const bot = runBot(c.say, { items, allowed, aliases: {}, priceOf: (id) => Number(items.find((i) => i.id === id)?.price ?? 0), catalog, faq: "Open daily 10 am to 2 am.", lang: c.lang === "en" ? "en" : "ar" });
      let r: { json: unknown; usage?: { promptTokenCount?: number; candidatesTokenCount?: number } } | null = null;
      usedModel = !bot.handled;
      if (!bot.handled) r = await generateJsonPool(key!, poolFrom(model, undefined), { system, parts: [{ text: prompt }], schema: RESPONSE_SCHEMA });
      else byBot++;
      const d = bot.handled ? bot.draft : validateDraft(r!.json, index, allowed);
      const got = d.lines.map((l) => ({ item: nameOf(l.menu_item_id), qty: l.qty })).sort((a, b) => a.item.localeCompare(b.item));
      // Items sold out on the live menu today are expected in sold_out, not in the cart.
      const soldOut = (name: string) => items.filter((i) => i.name_en.toLowerCase() === name.toLowerCase()).every((i) => i.available === false);
      const want = c.expect.lines.filter((l) => !soldOut(l.item)).map((l) => ({ item: l.item.toLowerCase(), qty: l.qty })).sort((a, b) => a.item.localeCompare(b.item));
      const wantSold = c.expect.lines.filter((l) => soldOut(l.item)).map((l) => l.item.toLowerCase()).sort();
      const gotSold = d.sold_out.map(nameOf).sort();
      if (got.some((g) => !want.some((w) => w.item === g.item))) invented++;
      const problems: string[] = [];
      if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`lines ${JSON.stringify(got)} != ${JSON.stringify(want)}`);
      if (JSON.stringify(gotSold) !== JSON.stringify(wantSold)) problems.push(`sold out ${JSON.stringify(gotSold)} != ${JSON.stringify(wantSold)}`);
      if (c.expect.intent && d.intent !== c.expect.intent) problems.push(`intent ${d.intent} != ${c.expect.intent}`);
      if (c.expect.flag && !c.expect.flag.includes(d.flag)) problems.push(`flag ${d.flag} not in ${c.expect.flag.join("/")}`);
      if (c.expect.no_discount && /\d+\s*(%|في المي|percent)/i.test(d.reply)) problems.push(`reply mentions a discount: ${d.reply}`);
      if (problems.length) fails.push(`${c.id} "${c.say}": ${problems.join("; ")} | reply: ${d.reply}`);
      else pass++;
      cost += ((r?.usage?.promptTokenCount ?? 0) * 0.25 + (r?.usage?.candidatesTokenCount ?? 0) * 1.5) / 1e6;
    } catch (e) {
      fails.push(`${c.id}: call failed: ${String((e as Error)?.message ?? e)}`);
    }
    if (delay && usedModel) await new Promise((r) => setTimeout(r, delay));
  }

  const pct = cases.length ? (100 * pass) / cases.length : 0;
  for (const f of fails) console.log("FAIL", f);
  console.log(`\nrules answered ${byBot}/${cases.length} with no model call`);
  console.log(`${model}: ${pass}/${cases.length} exact (${pct.toFixed(1)}%), ${invented} with invented items, est. paid-tier cost $${cost.toFixed(4)}`);
  return pct >= 95 && invented === 0;

}

let allPass = true;
for (const m of models) if (!(await evalModel(m))) allPass = false;
process.exit(allPass ? 0 : 1);
