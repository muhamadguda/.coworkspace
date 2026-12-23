import { createClient } from "@supabase/supabase-js";
import { generateJson, GeminiError } from "@/lib/gemini.server";
import { estimateCost, indexMenu, PROMPT_VERSION, RESPONSE_SCHEMA, buildStaticPrompt, validateDraft } from "@/lib/voice";
import { anonDb, ipHash, sameSite, voiceEnv } from "@/lib/voiceServer";
import type { MenuItem } from "@/lib/types";

// Staff dictation on the counter pad, for what the rules on the device couldn't parse.
// Staff only (their session token), text only (the device's own speech-to-text), and the reply
// only fills the pad; staff still tap "Add to bill".

export const maxDuration = 20;

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://avqsypqflrjcylmneycj.supabase.co";
const KEY = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "sb_publishable_fZ8Wgd44dppdKFonV3WjIg_i1DArY9q";
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function POST(request: Request) {
  const env = voiceEnv();
  if (!env) return json({ ok: false, reason: "off" }, 503);
  if (!sameSite(request)) return json({ ok: false, reason: "forbidden" }, 403);
  const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ ok: false, reason: "forbidden" }, 401);
  if (Number(request.headers.get("content-length") ?? 0) > 20_000) return json({ ok: false, reason: "too_long" }, 413);
  const body = (await request.json().catch(() => null)) as { text?: string; item_ids?: string[]; lang?: string } | null;
  const text = String(body?.text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const ids = (Array.isArray(body?.item_ids) ? body.item_ids : []).filter((x) => typeof x === "string" && /^[0-9a-f-]{36}$/.test(x)).slice(0, 300);
  if (!text || !ids.length) return json({ ok: false, reason: "empty" });

  // The staff member's own session: RLS lets staff read the menu, and is_staff() checks they're active.
  const staff = createClient(URL, KEY, { auth: { persistSession: false }, global: { headers: { authorization: `Bearer ${token}` } } });
  const isStaff = await staff.rpc("is_staff");
  if (isStaff.error || isStaff.data !== true) return json({ ok: false, reason: "forbidden" }, 403);
  const { data: rows, error } = await staff.from("menu_items").select("id, category_id, name_ar, name_en, price, options, available, active, sort, aliases, archived_at").in("id", ids);
  if (error || !rows?.length) return json({ ok: false, reason: "error" }, 500);
  const items = (rows as (MenuItem & { aliases?: string })[]).filter((i) => i.active && !i.archived_at);

  const db = anonDb();
  const gate = await db.rpc("voice_gate", { p_secret: env.secret, p_kind: "pad", p_ip_hash: ipHash(request, env.secret), p_phone: null, p_place: null });
  const g = gate.data as { ok: boolean; reason?: string; id?: string } | null;
  if (gate.error || !g?.ok || !g.id) return json({ ok: false, reason: g?.reason ?? "error" });
  await db.rpc("voice_set_path", { p_secret: env.secret, p_id: g.id, p_path: "ai_text" });
  const done = (p: Record<string, unknown>) => db.rpc("voice_done", { p_secret: env.secret, p_id: g.id, p: { model: env.model, prompt_version: PROMPT_VERSION, ...p } });

  try {
    const index = indexMenu(items);
    const aliases = Object.fromEntries(items.filter((i) => i.aliases).map((i) => [i.id, i.aliases!]));
    const system =
      buildStaticPrompt({ venueName: "dots", faq: "", publicItems: items, aliases, index }) +
      "\n\nA STAFF MEMBER is dictating an order for a customer's bill at the counter. Only fill lines; reply in one short line listing what you added.";
    const res = await generateJson(env.key, {
      model: env.model,
      system,
      parts: [{ text: `Staff said (transcript): "${text.replace(/"/g, "'")}"\nAnswer as JSON.` }],
      schema: RESPONSE_SCHEMA,
      timeoutMs: 10_000,
    });
    const draft = validateDraft(res.json, index, new Set(items.map((i) => i.id)));
    draft.transcript = text;
    await done({ outcome: "ok", intent: draft.intent, transcript: text, draft: { lines: draft.lines, unsure: draft.unsure }, flag: "none", latency_ms: res.latencyMs, ...estimateCost(env.model, res.usage) });
    return json({ ok: true, request_id: g.id, path: "ai_text", ...draft });
  } catch (e) {
    const quota = e instanceof GeminiError && e.quota;
    await done({ outcome: quota ? "google_quota" : "error", error: String((e as Error)?.message ?? e).slice(0, 300) });
    return json({ ok: false, reason: quota ? "busy" : "error" });
  }
}
