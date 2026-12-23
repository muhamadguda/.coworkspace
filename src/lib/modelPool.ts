// The text model pool. Each free model has its own quota, so Dot spreads across several: the best one first,
// the next one when the first is near its free limit or Google says 429. Counts are kept per server instance
// (enough to stay under the per-minute limits); a 429 benches that model for a minute, or until Google's day
// resets when it says the daily quota is gone. Pure, so it is unit tested.

export type PoolModel = { id: string; rpm: number; rpd: number; audio: boolean };

// Free-tier limits as third parties read them in AI Studio (Dec 2026); Google shows the real ones only there.
// Order is quality for this task, best first. Gemma takes no audio and no response schema.
export const KNOWN: Record<string, Omit<PoolModel, "id">> = {
  "gemini-3.5-flash-lite": { rpm: 15, rpd: 500, audio: true },
  "gemini-3.1-flash-lite": { rpm: 15, rpd: 500, audio: true },
  "gemma-4-26b-a4b-it": { rpm: 30, rpd: 14400, audio: false },
  "gemini-3.8-flash": { rpm: 5, rpd: 20, audio: true },
};
export const DEFAULT_POOL = ["gemini-3.1-flash-lite", "gemini-3.5-flash-lite", "gemma-4-26b-a4b-it", "gemini-3.8-flash"];

/** The pool from GEMINI_TEXT_MODELS (comma separated, best first), else the default with GEMINI_VOICE_MODEL first. */
export function poolFrom(envList: string | undefined, primary: string | undefined): PoolModel[] {
  const ids = (envList ? envList.split(",") : [primary ?? "", ...DEFAULT_POOL]).map((s) => s.trim()).filter(Boolean);
  const seen = new Set<string>();
  return ids
    .filter((id) => (seen.has(id) ? false : (seen.add(id), true)))
    .map((id) => ({ id, ...(KNOWN[id] ?? { rpm: 10, rpd: 250, audio: !id.startsWith("gemma") }) }));
}

type Usage = { minute: number[]; day: number[]; benchUntil: number };
const usage = new Map<string, Usage>();
const DAY = 86_400_000;

const get = (id: string): Usage => {
  let u = usage.get(id);
  if (!u) usage.set(id, (u = { minute: [], day: [], benchUntil: 0 }));
  return u;
};

/** Models to try now, in order: benched or nearly full ones (90% of a limit) go to the back, not out. */
export function order(pool: PoolModel[], audio: boolean, now = Date.now()): PoolModel[] {
  const usable = pool.filter((m) => !audio || m.audio);
  const fresh: PoolModel[] = [];
  const tired: PoolModel[] = [];
  for (const m of usable) {
    const u = get(m.id);
    u.minute = u.minute.filter((t) => t > now - 60_000);
    u.day = u.day.filter((t) => t > now - DAY);
    const near = u.minute.length >= Math.floor(m.rpm * 0.9) || u.day.length >= Math.floor(m.rpd * 0.9);
    (u.benchUntil > now || near ? tired : fresh).push(m);
  }
  return [...fresh, ...tired.filter((m) => get(m.id).benchUntil <= now), ...tired.filter((m) => get(m.id).benchUntil > now)];
}

export function noteUse(id: string, now = Date.now()) {
  const u = get(id);
  u.minute.push(now);
  u.day.push(now);
}

/** Google said 429: rest the model for a minute, or a day's worth when the message names the daily quota. */
export function noteLimit(id: string, message: string, now = Date.now()) {
  get(id).benchUntil = now + (/per ?day|PerDay|daily/i.test(message) ? 6 * 3_600_000 : 60_000);
}

export function resetPool() {
  usage.clear();
}
