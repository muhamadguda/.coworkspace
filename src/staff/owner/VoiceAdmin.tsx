"use client";

// Owner: voice ordering switch (off by default), FAQ the assistant answers from, free-tier limits,
// today's use and cost, and the last day's flags.

import { useEffect, useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, rpc, supabase } from "@/lib/supabase";
import type { DictKey } from "@/lib/dict";
import { Button, Card, Field, Input, Pill, SectionTitle, Textarea, Toggle, useToast } from "@/components/ui";
import { refresh } from "../store";
import { useOnline, useSnap } from "../hooks";

type Summary = {
  attempts: number;
  ok: number;
  failed: number;
  sent_orders: number;
  cost_usd: number;
  cost_per_order_usd: number | null;
  quota_used: number;
  quota: number;
  paused_until: string | null;
  status: "on" | "off" | "paused" | "quota";
  by_path?: Record<string, { n: number; cost_usd: number }>;
  flags: { at: string; flag: string; transcript: string | null; place_ar: string; place_en: string }[];
};

export function VoiceAdmin() {
  const snap = useSnap();
  return <VoiceAdminBody key={snap.settings.updated_at ?? "s"} />;
}

function VoiceAdminBody() {
  const { t, n, time } = useI18n();
  const snap = useSnap();
  const online = useOnline();
  const toast = useToast();
  const errText = useErrorText();
  const s = snap.settings;
  const [enabled, setEnabled] = useState(!!s.voice_enabled);
  const [faq, setFaq] = useState(s.voice_faq ?? "");
  const [rpm, setRpm] = useState(String(s.voice_rpm ?? 10));
  const [rpd, setRpd] = useState(String(s.voice_rpd ?? 500));
  const [cap, setCap] = useState(String(s.voice_cap_usd ?? 1));
  const [nudges, setNudges] = useState(s.voice_nudges !== false);
  const [live, setLive] = useState(!!s.voice_live_enabled);
  const [liveSeconds, setLiveSeconds] = useState(String(s.voice_live_seconds ?? 180));
  const [busy, setBusy] = useState(false);
  const [sum, setSum] = useState<Summary | null>(null);

  useEffect(() => {
    let alive = true;
    rpc<Summary>("owner_voice_summary")
      .then((r) => alive && setSum(r))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [s.updated_at]);

  // Settings exist only once the voice migration is live.
  if (s.voice_enabled === undefined) return null;

  async function save() {
    setBusy(true);
    const row = {
      voice_enabled: enabled,
      voice_faq: faq.slice(0, 8000),
      voice_rpm: Math.min(1000, Math.max(1, Math.round(Number(rpm) || 10))),
      voice_rpd: Math.min(100000, Math.max(1, Math.round(Number(rpd) || 500))),
      voice_cap_usd: Math.min(1000, Math.max(0, Number(cap) || 0)),
      ...(s.voice_nudges !== undefined ? { voice_nudges: nudges } : {}),
      ...(s.voice_live_enabled !== undefined ? { voice_live_enabled: live, voice_live_seconds: Math.min(900, Math.max(30, Math.round(Number(liveSeconds) || 180))) } : {}),
      updated_at: new Date().toISOString(),
    };
    const { error } = await supabase().from("settings").update(row).eq("id", 1);
    setBusy(false);
    if (error) return toast(errText(errorCode(error)), "error");
    await refresh();
    toast(t("common.saved"));
  }

  const statusTone = sum?.status === "on" ? "free" : sum?.status === "off" ? "neutral" : "warn";

  return (
    <Card className="p-4 grid gap-5" data-voice-admin>
      <SectionTitle action={<Button variant="primary" busy={busy} disabled={!online} onClick={save}>{t("common.save")}</Button>}>{t("vo.title")}</SectionTitle>
      <p className="text-sm text-muted">{t("vo.hint")}</p>
      <Toggle id="vo-enabled" checked={enabled} onChange={setEnabled} label={t("vo.enabled")} />
      {s.voice_nudges !== undefined ? <Toggle id="vo-nudges" checked={nudges} onChange={setNudges} label={t("vo.nudges")} /> : null}
      {s.voice_live_enabled !== undefined ? (
        <div className="grid gap-2">
          <Toggle id="vo-live" checked={live} onChange={setLive} label={t("vo.live")} />
          <p className="text-sm text-muted">{t("vo.liveHint")}</p>
          {live ? (
            <Field label={t("vo.liveSeconds")}>
              <Input id="vo-live-seconds" numeric value={liveSeconds} onChange={(e) => setLiveSeconds(e.target.value)} />
            </Field>
          ) : null}
        </div>
      ) : null}
      <Field label={t("vo.faq")} hint={t("vo.faqHint")}>
        <Textarea id="vo-faq" rows={6} maxLength={8000} value={faq} onChange={(e) => setFaq(e.target.value)} />
      </Field>
      <fieldset className="grid gap-3 sm:grid-cols-3">
        <Field label={t("vo.rpm")} hint={t("vo.limitsHint")}><Input id="vo-rpm" numeric value={rpm} onChange={(e) => setRpm(e.target.value)} /></Field>
        <Field label={t("vo.rpd")}><Input id="vo-rpd" numeric value={rpd} onChange={(e) => setRpd(e.target.value)} /></Field>
        <Field label={t("vo.cap")} hint={t("vo.capHint")}><Input id="vo-cap" numeric value={cap} onChange={(e) => setCap(e.target.value)} /></Field>
      </fieldset>

      {sum ? (
        <div className="grid gap-3">
          <h3 className="font-semibold flex items-center gap-2">
            {t("vo.today")} <Pill tone={statusTone}>{t(`vo.st.${sum.status}` as DictKey)}</Pill>
          </h3>
          <dl className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-sm">
            <div><dt className="text-muted">{t("vo.attempts")}</dt><dd className="num font-bold">{sum.attempts}</dd></div>
            <div><dt className="text-muted">{t("vo.sent")}</dt><dd className="num font-bold">{sum.sent_orders}</dd></div>
            <div><dt className="text-muted">{t("vo.cost")}</dt><dd className="num font-bold">${Number(sum.cost_usd).toFixed(4)}</dd></div>
            <div><dt className="text-muted">{t("vo.perOrder")}</dt><dd className="num font-bold">{sum.cost_per_order_usd == null ? "–" : `$${Number(sum.cost_per_order_usd).toFixed(4)}`}</dd></div>
            <div><dt className="text-muted">{t("vo.quota")}</dt><dd className="num font-bold">{sum.quota_used} / {sum.quota}</dd></div>
          </dl>
          {sum.by_path && Object.keys(sum.by_path).length ? (
            <div className="grid gap-1 text-sm">
              <h3 className="font-semibold">{t("vo.paths")}</h3>
              {Object.entries(sum.by_path).map(([p, v]) => (
                <p key={p} className="flex justify-between gap-3">
                  <span>{t(`vo.path.${p}` as DictKey)}</span>
                  <span className="num">{v.n} · ${Number(v.cost_usd).toFixed(4)}</span>
                </p>
              ))}
            </div>
          ) : null}
          <h3 className="font-semibold">{t("vo.flags")}</h3>
          {sum.flags.length ? (
            <ul className="grid gap-2 text-sm">
              {sum.flags.map((f, i) => (
                <li key={i} className="border-s-4 border-busy ps-3">
                  <span className="num">{time(f.at)}</span> · {t(`vo.flag.${f.flag}` as DictKey)}
                  {f.place_ar || f.place_en ? ` · ${n({ name_ar: f.place_ar, name_en: f.place_en })}` : ""}
                  {f.transcript ? <span className="block text-muted">“{f.transcript}”</span> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">{t("vo.noFlags")}</p>
          )}
        </div>
      ) : null}
    </Card>
  );
}
