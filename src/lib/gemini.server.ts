// Server only: imported by API routes, never by client components.
import type { GeminiUsage } from "./voice";
import { noteLimit, noteUse, order, type PoolModel } from "./modelPool.ts";

// Minimal Gemini REST client for one-shot calls. The key stays on the server (GEMINI_API_KEY);
// nothing here is ever sent to the browser.

const BASE = "https://generativelanguage.googleapis.com/v1beta";

export class GeminiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
  get quota() {
    return this.status === 429;
  }
}

export type GeminiPart = { text: string } | { inline_data: { mime_type: string; data: string } };

export type GeminiCall = {
  model: string;
  system: string;
  parts: GeminiPart[];
  schema: unknown;
  timeoutMs?: number;
  maxOutputTokens?: number;
};

export type GeminiResult = { json: unknown; usage: GeminiUsage | undefined; latencyMs: number };

function thinking(model: string) {
  // Thinking tokens are billed as output, so keep it minimal. 2.5 models take a budget, 3.x a level.
  return model.startsWith("gemini-2.5") ? { thinkingBudget: 0 } : { thinkingLevel: "minimal" };
}

/** JSON from a model that may wrap it in a code fence or add a line around it (Gemma without a schema). */
export function parseLooseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new GeminiError(`bad json: ${text.slice(0, 120)}`, 502);
    try {
      return JSON.parse(m[0]);
    } catch {
      throw new GeminiError(`bad json: ${text.slice(0, 120)}`, 502);
    }
  }
}

async function once(key: string, c: GeminiCall, withThinking: boolean, withSchema = true): Promise<GeminiResult> {
  const started = Date.now();
  const res = await fetch(`${BASE}/models/${encodeURIComponent(c.model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: withSchema ? c.system : `${c.system}\n\nAnswer with one JSON object only, matching this schema, and nothing else: ${JSON.stringify(c.schema)}` }] },
      contents: [{ role: "user", parts: c.parts }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: c.maxOutputTokens ?? 800,
        ...(withSchema ? { responseMimeType: "application/json", responseSchema: c.schema } : {}),
        ...(withThinking ? { thinkingConfig: thinking(c.model) } : {}),
      },
    }),
    signal: AbortSignal.timeout(c.timeoutMs ?? 12_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new GeminiError(`gemini ${res.status}: ${body.slice(0, 200)}`, res.status);
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
    usageMetadata?: GeminiUsage;
    promptFeedback?: { blockReason?: string };
  };
  if (data.promptFeedback?.blockReason) throw new GeminiError(`blocked: ${data.promptFeedback.blockReason}`, 400);
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  return { json: parseLooseJson(text), usage: data.usageMetadata, latencyMs: Date.now() - started };
}

/** One call with one retry on 429 or 5xx, and one retry without thinkingConfig if the model rejects it. */
export async function generateJson(key: string, c: GeminiCall): Promise<GeminiResult> {
  let withThinking = true;
  for (let attempt = 0; ; attempt++) {
    try {
      return await once(key, c, withThinking);
    } catch (e) {
      const err = e instanceof GeminiError ? e : new GeminiError(String((e as Error)?.message ?? e), 0);
      if (err.status === 400 && withThinking && /thinking/i.test(err.message)) {
        withThinking = false;
        continue;
      }
      const retryable = err.status === 429 || err.status >= 500 || err.status === 0;
      if (attempt >= 1 || !retryable) throw err;
      await new Promise((r) => setTimeout(r, err.status === 429 ? 1500 : 600));
    }
  }
}

/**
 * The same call across the model pool: the first fresh model answers; a 429, an unknown model or a model
 * that won't take the schema moves on to the next. Throws the last error when every model fails, so the
 * caller's quota and error handling stay as they were. Returns which model answered.
 */
export async function generateJsonPool(key: string, pool: PoolModel[], c: Omit<GeminiCall, "model">): Promise<GeminiResult & { model: string }> {
  const audio = c.parts.some((p) => "inline_data" in p);
  const models = order(pool, audio);
  let last: GeminiError = new GeminiError("no model in pool", 503);
  for (const m of models) {
    const call = { ...c, model: m.id };
    noteUse(m.id);
    try {
      // Gemma takes no response schema: ask for JSON in the prompt instead.
      const r = m.id.startsWith("gemma") ? await once(key, call, true, false) : await generateJson(key, call);
      return { ...r, model: m.id };
    } catch (e) {
      const err = e instanceof GeminiError ? e : new GeminiError(String((e as Error)?.message ?? e), 0);
      last = err;
      if (err.status === 429) noteLimit(m.id, err.message);
      else if (err.status === 404 || err.status === 403) noteLimit(m.id, "per day");
      else if (err.status === 400 && /schema|mime|json mode/i.test(err.message)) {
        try {
          const r = await once(key, call, true, false);
          return { ...r, model: m.id };
        } catch (e2) {
          last = e2 instanceof GeminiError ? e2 : last;
        }
      } else if (err.status !== 0 && err.status < 500 && err.status !== 502) throw err;
    }
  }
  throw last;
}
