import { GeminiError, generateJsonPool } from "@/lib/gemini.server";
import { foldPrompt, historyText, readState, readTurns, routerContext, stateText, SUMMARY_SCHEMA } from "@/lib/chatMemory";
import { poolFrom } from "@/lib/modelPool";
import { isValidPhone, normalizePhone } from "@/lib/phone";
import { estimateCost, MAX_CLIP_BYTES, PROMPT_VERSION, RESPONSE_SCHEMA, validateDraft, type VoiceDraft } from "@/lib/voice";
import { pickNudge, runBot, type Nudge } from "@/lib/voiceBot";
import { decide, decisionCost, routeAnswer } from "@/lib/voiceRouter";
import { anonDb, ipHash, loadContext, sameSite, voiceEnv } from "@/lib/voiceServer";

// Voice on the customer menu. Bot first, model only on a miss:
//  - text (the browser's own speech-to-text): the rules in voiceBot answer exact orders, prices, rooms now,
//    events, FAQ lines, greetings and staff calls at no cost. On a miss, one Gemini Decision call sorts the
//    message (voiceRouter) and code answers what it is sure of; only the rest goes to Gemini as text.
//  - audio (browsers without speech-to-text): one Gemini call hears and parses the clip.
// Nothing is ordered here: the customer reviews the cart and taps Send. dots never stores the audio.

export const maxDuration = 30;

const AUDIO_TYPES = /^audio\/(webm|ogg|mp4|mpeg|aac|wav|x-wav|m4a|x-m4a)(;.*)?$/;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Whether voice can run at all (key and secret present), without revealing either. */
export async function GET() {
  return json({ ready: !!voiceEnv() });
}

export async function POST(request: Request) {
  const env = voiceEnv();
  if (!env) return json({ ok: false, reason: "off" }, 503);
  if (!sameSite(request)) return json({ ok: false, reason: "forbidden" }, 403);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_CLIP_BYTES + 20_000) return json({ ok: false, reason: "too_long" }, 413);

  const form = await request.formData().catch(() => null);
  if (!form) return json({ ok: false, reason: "error" }, 400);
  const audio = form.get("audio");
  const text = String(form.get("text") ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const lang = form.get("lang") === "en" ? "en" : "ar";
  const wantsNudge = form.get("nudge") !== "0";
  const parseJson = (v: FormDataEntryValue | null) => {
    try {
      return typeof v === "string" && v ? JSON.parse(v.slice(0, 12_000)) : null;
    } catch {
      return null;
    }
  };
  // Chat memory, kept by the browser: recent turns, a small state object and older turns to fold into the summary.
  const turns = readTurns(parseJson(form.get("history")));
  const state = readState(parseJson(form.get("state")));
  const fold = readTurns(parseJson(form.get("fold")), 12, 300);
  if (!text && !(audio instanceof Blob)) return json({ ok: false, reason: "empty" });
  if (!text && audio instanceof Blob) {
    if (audio.size < 1500) return json({ ok: false, reason: "empty" });
    if (audio.size > MAX_CLIP_BYTES) return json({ ok: false, reason: "too_long" }, 413);
    if (!AUDIO_TYPES.test((audio.type || "audio/webm").toLowerCase())) return json({ ok: false, reason: "error" }, 415);
  }

  const token = String(form.get("token") ?? "").slice(0, 80) || null;
  const rawPhone = String(form.get("phone") ?? "");
  const phone = isValidPhone(rawPhone) ? normalizePhone(rawPhone) : null;
  const code = /^\d{6}$/.test(String(form.get("code") ?? "")) ? String(form.get("code")) : null;

  const db = anonDb();
  const placeRes = token ? await db.rpc("place_by_token", { p_token: token }) : { data: null };
  const placeId = (placeRes.data as { id?: string } | null)?.id ?? null;

  const gate = await db.rpc("voice_gate", { p_secret: env.secret, p_kind: "menu", p_ip_hash: ipHash(request, env.secret), p_phone: phone, p_place: placeId });
  if (gate.error) return json({ ok: false, reason: "error" }, 500);
  const g = gate.data as { ok: boolean; reason?: string; id?: string; faq?: string; nudges?: boolean; aliases?: Record<string, string> };
  if (!g.ok || !g.id) return json({ ok: false, reason: g.reason ?? "off" });

  const setPath = (path: string) => db.rpc("voice_set_path", { p_secret: env.secret, p_id: g.id, p_path: path });
  const done = (p: Record<string, unknown>) => db.rpc("voice_done", { p_secret: env.secret, p_id: g.id, p: { model: env.model, prompt_version: PROMPT_VERSION, ...p } });

  try {
    const ctx = await loadContext(db, { phone, code, token, faq: g.faq ?? "", aliases: g.aliases ?? {} });
    let draft: VoiceDraft;
    let path: "bot" | "ai_text" | "ai_audio";
    let usage: Parameters<typeof estimateCost>[1] = undefined;
    let latency = 0;
    const started = Date.now();
    const pool = poolFrom(process.env.GEMINI_TEXT_MODELS, env.model);
    let usedModel = env.model;
    let summary: { summary: string; folded: number; cost: ReturnType<typeof estimateCost> } | null = null;

    const bot = text ? runBot(text, { items: ctx.items, allowed: ctx.allowed, aliases: g.aliases ?? {}, priceOf: ctx.priceOf, catalog: ctx.catalog, faq: g.faq ?? "", lang }) : null;
    // The Decision router: off with VOICE_ROUTER=off; any failure just means Flash-Lite answers.
    const routed = text && !bot?.handled && process.env.VOICE_ROUTER !== "off" ? await decide(env.key, process.env.GEMINI_DECISION_MODEL || "gemini-decision-2", text, routerContext(state, turns)) : null;
    const routerDraft = routed ? routeAnswer(routed.decision, text, { lang, catalog: ctx.catalog }) : null;
    const routerCost = routed ? decisionCost(routed.decision.tokens) : 0;
    if (bot?.handled) {
      draft = bot.draft;
      path = "bot";
      latency = Date.now() - started;
    } else if (routerDraft && routed) {
      // Answered by code on the router's word: logged as a rules answer, with the Decision model and its cost.
      draft = routerDraft;
      path = "bot";
      latency = Date.now() - started;
    } else {
      path = text ? "ai_text" : "ai_audio";
      await setPath(path);
      // The fixed prompt (rules, persona, menu) stays first and identical, so Google's caching can discount it;
      // what changes per turn (state, recent turns, the message) comes last.
      const memory = `${stateText(state)}${historyText(turns)}`;
      const parts = text
        ? [{ text: ctx.dynamic.replace("Listen to the customer's clip and answer as JSON.", `${memory}The customer wrote or said (their phone's transcript of their voice): "${text.replace(/"/g, "'")}"\nAnswer as JSON.`) }]
        : [{ text: ctx.dynamic.replace("Listen to the customer's clip and answer as JSON.", `${memory}Listen to the customer's clip and answer as JSON.`) }, { inline_data: { mime_type: ((audio as Blob).type || "audio/webm").split(";")[0], data: Buffer.from(await (audio as Blob).arrayBuffer()).toString("base64") } }];
      const res = await generateJsonPool(env.key, pool, { system: ctx.system, parts, schema: RESPONSE_SCHEMA });
      usedModel = res.model;
      draft = validateDraft(res.json, ctx.index, ctx.allowed, (ctx.catalog.places ?? []).filter((p) => p.kind === "room" && p.active !== false));
      if (text) draft.transcript = text;
      usage = res.usage;
      latency = res.latencyMs;
      // Rolling summary: older turns fold into 2-3 lines, on a turn that already used the model, so the chat
      // never restarts. A failed fold is skipped; the browser sends the same turns next time.
      if (fold.length) {
        try {
          const f = await generateJsonPool(env.key, pool, { system: "You summarise café chats for an ordering assistant.", parts: [{ text: foldPrompt(state.summary ?? "", fold) }], schema: SUMMARY_SCHEMA, maxOutputTokens: 200, timeoutMs: 6000 });
          const sm = String((f.json as { summary?: unknown })?.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
          if (sm) summary = { summary: sm, folded: fold.length, cost: estimateCost(f.model, f.usage) };
        } catch {
          /* keep going without it */
        }
      }
    }
    if (path === "bot") await setPath("bot");

    let nudge: Nudge | null = null;
    if (g.nudges && wantsNudge) {
      const ids = [...new Set(draft.lines.map((l) => l.menu_item_id))];
      const pairs = ids.length ? ((await db.rpc("voice_pairings", { p_items: ids })).data as Record<string, string[]> | null) : null;
      const replyLang = draft.language === "en" ? "en" : draft.language === "ar" ? "ar" : lang;
      nudge = pickNudge(draft, { lang: replyLang, items: ctx.items, allowed: ctx.allowed, pairs: pairs ?? {}, events: ctx.catalog.events, vip: ctx.vip });
    }

    const base = path === "bot" ? { tokens_in: routerDraft && routed ? routed.decision.tokens : 0, tokens_out: 0, cost_usd: 0 } : estimateCost(usedModel, usage);
    // Every model call of this turn is counted: the answer, the router and the summary fold.
    const cost = {
      tokens_in: base.tokens_in + (routed && !routerDraft ? routed.decision.tokens : 0) + (summary?.cost.tokens_in ?? 0),
      tokens_out: base.tokens_out + (summary?.cost.tokens_out ?? 0),
      cost_usd: Math.round((base.cost_usd + routerCost + (summary?.cost.cost_usd ?? 0)) * 1e6) / 1e6,
    };
    await done({
      model: routerDraft && routed ? routed.model : usedModel,
      outcome: "ok",
      intent: draft.intent,
      transcript: draft.transcript,
      draft: {
        lines: draft.lines,
        unsure: draft.unsure,
        sold_out: draft.sold_out,
        nudge: nudge?.kind ?? null,
        router: routed ? { topic: routed.decision.topic, conf: Math.round(routed.decision.topicConf * 100) / 100, answered: !!routerDraft, model: routed.model } : null,
      },
      flag: draft.flag,
      latency_ms: latency,
      ...cost,
    });
    return json({ ok: true, request_id: g.id, path, ...draft, nudge, ...(summary ? { summary: summary.summary, folded: summary.folded } : {}) });
  } catch (e) {
    const quota = e instanceof GeminiError && e.quota;
    await done({ outcome: quota ? "google_quota" : "error", error: String((e as Error)?.message ?? e).slice(0, 300) });
    return json({ ok: false, reason: quota ? "busy" : "error" });
  }
}
