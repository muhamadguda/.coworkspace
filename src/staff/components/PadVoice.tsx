"use client";

// Dictation on the counter pad: staff say "اتنين شاي وواحد بيبسي" and the pad fills.
// The rules run right here on the device, at no cost and with no network call; only what they can't
// parse goes to /api/voice/pad (Gemini, text only). Staff still tap "Add to bill". Online only.

import { useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { supabase } from "@/lib/supabase";
import { listen, speechSupported, type Listening } from "@/lib/speech";
import { REASON_TEXT, type VoiceDraft } from "@/lib/voice";
import { runBot } from "@/lib/voiceBot";
import type { MenuItem } from "@/lib/types";
import { Button, cx, useToast } from "@/components/ui";
import { useOnline, useSnap } from "../hooks";

export type PadAdd = { item: MenuItem; options: { group_id: string; choice_id: string }[]; qty: number };

export function PadVoice({ items, onAdd, onPick }: { items: MenuItem[]; onAdd: (lines: PadAdd[]) => void; onPick: (item: MenuItem) => void }) {
  const { t, n, lang } = useI18n();
  const toast = useToast();
  const online = useOnline();
  const snap = useSnap();
  const [state, setState] = useState<"idle" | "listening" | "thinking">("idle");
  const [heard, setHeard] = useState("");
  const live = useRef<Listening | null>(null);

  if (!snap.settings.voice_enabled || !online || !speechSupported()) return null;

  const reason = (r: string) => (REASON_TEXT[r] ?? REASON_TEXT.error)[lang === "ar" ? 0 : 1];

  function apply(d: VoiceDraft) {
    const byId = new Map(items.map((i) => [i.id, i]));
    const ready: PadAdd[] = [];
    for (const l of d.lines) {
      const it = byId.get(l.menu_item_id);
      if (!it) continue;
      if (l.needs_choice) onPick(it);
      else ready.push({ item: it, options: l.options, qty: l.qty });
    }
    if (ready.length) onAdd(ready);
    const unsure = d.unsure.flatMap((u) => u.candidates.map((id) => byId.get(id)).filter(Boolean) as MenuItem[]);
    const sold = d.sold_out.map((id) => byId.get(id)).filter(Boolean) as MenuItem[];
    const parts = [
      ready.length ? ready.map((r) => `${r.qty}× ${n(r.item)}`).join("، ") : "",
      sold.length ? t("v.soldOut", { items: sold.map((i) => n(i)).join("، ") }) : "",
      unsure.length ? t("v.didYouMean", { heard: unsure.map((i) => n(i)).join(" / ") }) : "",
    ].filter(Boolean);
    toast(parts.join(" · ") || reason("empty"), ready.length ? undefined : "error");
  }

  async function run() {
    if (state === "listening") {
      live.current?.stop();
      return;
    }
    setHeard("");
    setState("listening");
    const l = listen(lang === "en" ? "en" : "ar", setHeard, 20);
    live.current = l;
    const { text, error } = await l.done;
    live.current = null;
    if (!text) {
      setState("idle");
      toast(error === "not-allowed" ? t("v.micDenied") : reason("empty"), "error");
      return;
    }
    const allowed = new Set(items.map((i) => i.id));
    const aliases = Object.fromEntries(items.filter((i) => i.aliases).map((i) => [i.id, i.aliases!]));
    const bot = runBot(text, { items, allowed, aliases, priceOf: (id) => items.find((i) => i.id === id)?.price ?? 0, catalog: { places: [], events: [] }, faq: "", lang: lang === "en" ? "en" : "ar" });
    if (bot.handled && bot.draft.intent === "order") {
      apply(bot.draft);
      setState("idle");
      return;
    }
    setState("thinking");
    try {
      const { data } = await supabase().auth.getSession();
      const res = await fetch("/api/voice/pad", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${data.session?.access_token ?? ""}` },
        body: JSON.stringify({ text, item_ids: items.map((i) => i.id), lang }),
      });
      const body = (await res.json().catch(() => ({ ok: false, reason: "error" }))) as { ok: boolean; reason?: string } & Partial<VoiceDraft>;
      if (body.ok) apply(body as VoiceDraft);
      else toast(reason(body.reason ?? "error"), "error");
    } catch {
      toast(reason("error"), "error");
    } finally {
      setState("idle");
    }
  }

  return (
    <div className="flex items-center gap-2" data-pad-voice>
      <Button
        id="order-pad-voice"
        size="sm"
        variant={state === "listening" ? "danger" : "ghost"}
        busy={state === "thinking"}
        aria-pressed={state === "listening"}
        onClick={run}
        className={cx(state === "listening" && "animate-pulse")}
      >
        {state === "listening" ? t("v.stop") : t("v.padTalk")}
      </Button>
      {state !== "idle" && heard ? <span className="text-sm text-muted truncate">“{heard}”</span> : null}
    </div>
  );
}
