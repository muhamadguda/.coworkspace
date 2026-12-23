import { generateJson, GeminiError } from "@/lib/gemini.server";
import { isValidPhone, normalizePhone } from "@/lib/phone";
import { estimateCost, MAX_CLIP_BYTES, PROMPT_VERSION, RESPONSE_SCHEMA, validateDraft } from "@/lib/voice";
import { anonDb, ipHash, loadContext, sameSite, voiceEnv } from "@/lib/voiceServer";

// Push-to-talk on the customer menu: one short clip in, a draft cart and a short answer out.
// Nothing is ordered here. The customer reviews the cart and taps Send, which goes through
// customer_place_order2 as before. The clip is sent to Google and never stored by dots.

export const maxDuration = 30;

const AUDIO_TYPES = /^audio\/(webm|ogg|mp4|mpeg|aac|wav|x-wav|m4a|x-m4a)(;.*)?$/;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function POST(request: Request) {
  const env = voiceEnv();
  if (!env) return json({ ok: false, reason: "off" }, 503);
  if (!sameSite(request)) return json({ ok: false, reason: "forbidden" }, 403);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_CLIP_BYTES + 20_000) return json({ ok: false, reason: "too_long" }, 413);

  const form = await request.formData().catch(() => null);
  const audio = form?.get("audio");
  if (!(audio instanceof Blob)) return json({ ok: false, reason: "error" }, 400);
  if (audio.size < 1500) return json({ ok: false, reason: "empty" });
  if (audio.size > MAX_CLIP_BYTES) return json({ ok: false, reason: "too_long" }, 413);
  const mime = (audio.type || "audio/webm").toLowerCase();
  if (!AUDIO_TYPES.test(mime)) return json({ ok: false, reason: "error" }, 415);

  const token = String(form?.get("token") ?? "").slice(0, 80) || null;
  const rawPhone = String(form?.get("phone") ?? "");
  const phone = isValidPhone(rawPhone) ? normalizePhone(rawPhone) : null;
  const code = /^\d{6}$/.test(String(form?.get("code") ?? "")) ? String(form?.get("code")) : null;

  const db = anonDb();
  const placeRes = token ? await db.rpc("place_by_token", { p_token: token }) : { data: null };
  const placeId = (placeRes.data as { id?: string } | null)?.id ?? null;

  const gate = await db.rpc("voice_gate", { p_secret: env.secret, p_kind: "menu", p_ip_hash: ipHash(request, env.secret), p_phone: phone, p_place: placeId });
  if (gate.error) return json({ ok: false, reason: "error" }, 500);
  const g = gate.data as { ok: boolean; reason?: string; id?: string; faq?: string; aliases?: Record<string, string> };
  if (!g.ok || !g.id) return json({ ok: false, reason: g.reason ?? "off" });

  const done = (p: Record<string, unknown>) => db.rpc("voice_done", { p_secret: env.secret, p_id: g.id, p: { model: env.model, prompt_version: PROMPT_VERSION, ...p } });

  try {
    const ctx = await loadContext(db, { phone, code, token, faq: g.faq ?? "", aliases: g.aliases ?? {} });
    const data = Buffer.from(await audio.arrayBuffer()).toString("base64");
    const res = await generateJson(env.key, {
      model: env.model,
      system: ctx.system,
      parts: [{ text: ctx.dynamic }, { inline_data: { mime_type: mime.split(";")[0], data } }],
      schema: RESPONSE_SCHEMA,
    });
    const draft = validateDraft(res.json, ctx.index, ctx.allowed);
    const cost = estimateCost(env.model, res.usage);
    await done({
      outcome: "ok",
      intent: draft.intent,
      transcript: draft.transcript,
      draft: { lines: draft.lines, unsure: draft.unsure, sold_out: draft.sold_out },
      flag: draft.flag,
      latency_ms: res.latencyMs,
      ...cost,
    });
    return json({ ok: true, request_id: g.id, ...draft });
  } catch (e) {
    const quota = e instanceof GeminiError && e.quota;
    await done({ outcome: quota ? "google_quota" : "error", error: String((e as Error)?.message ?? e).slice(0, 300) });
    return json({ ok: false, reason: quota ? "busy" : "error" });
  }
}
