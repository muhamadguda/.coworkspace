import { GoogleGenAI, Modality } from "@google/genai";
import { isValidPhone, normalizePhone } from "@/lib/phone";
import { PROMPT_VERSION } from "@/lib/voice";
import { LIVE_RULES, LIVE_TOOLS } from "@/lib/voiceLive";
import { anonDb, ipHash, loadContext, sameSite, voiceEnv } from "@/lib/voiceServer";

// Live two-way talk on the customer menu. This route never streams audio itself: it checks the gate,
// builds the prompt from live data and mints a one-use, short-lived Gemini token locked to that prompt,
// the model and the cart tools. The browser then talks to Gemini directly with that token. The API key
// never leaves the server, and no tool can place an order: the customer still taps Send.

export const maxDuration = 20;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** A flat guess per call, so the owner's daily dollar cap still counts live calls (free tier bills $0). */
const LIVE_EST_USD = 0.02;

export async function POST(request: Request) {
  const env = voiceEnv();
  if (!env) return json({ ok: false, reason: "off" }, 503);
  if (!sameSite(request)) return json({ ok: false, reason: "forbidden" }, 403);

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ ok: false, reason: "error" }, 400);
  const token = String(body.token ?? "").slice(0, 80) || null;
  const rawPhone = String(body.phone ?? "");
  const phone = isValidPhone(rawPhone) ? normalizePhone(rawPhone) : null;
  const code = /^\d{6}$/.test(String(body.code ?? "")) ? String(body.code) : null;
  const lang = body.lang === "en" ? "en" : "ar";

  const db = anonDb();
  const placeRes = token ? await db.rpc("place_by_token", { p_token: token }) : { data: null };
  const placeId = (placeRes.data as { id?: string } | null)?.id ?? null;

  const gate = await db.rpc("voice_gate", { p_secret: env.secret, p_kind: "live", p_ip_hash: ipHash(request, env.secret), p_phone: phone, p_place: placeId });
  if (gate.error) return json({ ok: false, reason: "error" }, 500);
  const g = gate.data as { ok: boolean; reason?: string; id?: string; faq?: string; live_seconds?: number; aliases?: Record<string, string> };
  if (!g.ok || !g.id) return json({ ok: false, reason: g.reason ?? "off" });

  const model = process.env.GEMINI_LIVE_MODEL || "gemini-live-1";
  const done = (p: Record<string, unknown>) => db.rpc("voice_done", { p_secret: env.secret, p_id: g.id, p: { model, prompt_version: PROMPT_VERSION, ...p } });
  const seconds = Math.min(900, Math.max(30, Number(g.live_seconds) || 180));

  try {
    await db.rpc("voice_set_path", { p_secret: env.secret, p_id: g.id, p_path: "live" });
    const ctx = await loadContext(db, { phone, code, token, faq: g.faq ?? "", aliases: g.aliases ?? {} });
    const dynamic = ctx.dynamic.replace("Listen to the customer's clip and answer as JSON.", `The call starts now. Greet them briefly in ${lang === "en" ? "English" : "Egyptian Arabic"}.`);
    const started = Date.now();
    const ai = new GoogleGenAI({ apiKey: env.key, httpOptions: { apiVersion: process.env.GEMINI_LIVE_API_VERSION || "v1alpha" } });
    const now = Date.now();
    const auth = await ai.authTokens.create({
      config: {
        uses: 1,
        expireTime: new Date(now + (seconds + 60) * 1000).toISOString(),
        newSessionExpireTime: new Date(now + 60 * 1000).toISOString(),
        liveConnectConstraints: {
          model,
          config: {
            responseModalities: [Modality.AUDIO],
            systemInstruction: `${ctx.system}\n\n${LIVE_RULES}\n\n${dynamic}`,
            tools: LIVE_TOOLS as never,
            inputAudioTranscription: {},
            outputAudioTranscription: {},
          },
        },
        lockAdditionalFields: [],
      },
    });
    if (!auth?.name) throw new Error("no token");

    const numbers: Record<string, string> = {};
    for (const [no, it] of ctx.index.byNo) if (ctx.allowed.has(it.id)) numbers[String(no)] = it.id;
    const prices: Record<string, number> = {};
    for (const id of Object.values(numbers)) prices[id] = ctx.priceOf(id);

    await done({ outcome: "ok", intent: "live", latency_ms: Date.now() - started, cost_usd: LIVE_EST_USD });
    // Room R-numbers in the same order as ROOMS in the prompt, so propose_booking can name one.
    const rooms = (ctx.catalog.places ?? []).filter((p) => p.kind === "room" && p.active !== false).map((p) => p.id);
    return json({ ok: true, request_id: g.id, token: auth.name, model, seconds, numbers, prices, rooms, api_version: process.env.GEMINI_LIVE_API_VERSION || "v1alpha" });
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    const quota = /429|quota|RESOURCE_EXHAUSTED/i.test(msg);
    await done({ outcome: quota ? "google_quota" : "error", error: msg.slice(0, 300) });
    return json({ ok: false, reason: quota ? "busy" : "error" });
  }
}
