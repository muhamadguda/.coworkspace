// Server only: imported by API routes, never by client components.
import type { GeminiUsage } from "./voice";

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

async function once(key: string, c: GeminiCall, withThinking: boolean): Promise<GeminiResult> {
  const started = Date.now();
  const res = await fetch(`${BASE}/models/${encodeURIComponent(c.model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: c.system }] },
      contents: [{ role: "user", parts: c.parts }],
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: c.maxOutputTokens ?? 800,
        responseMimeType: "application/json",
        responseSchema: c.schema,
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
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new GeminiError(`bad json: ${text.slice(0, 120)}`, 502);
  }
  return { json, usage: data.usageMetadata, latencyMs: Date.now() - started };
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
