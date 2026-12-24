"use client";

import { useState } from "react";
import { useI18n } from "@/lib/i18n";
import { round2 } from "@/lib/billing";
import type { MenuItem, Till, TillCounts } from "@/lib/types";
import { Button, Card, Field, Input, Pill, SectionTitle, Select, Sheet, Textarea, cx, useToast } from "@/components/ui";
import { dispatch, uuid, serverNow } from "../store";
import { useIsOwner, useNow, useSnap } from "../hooks";
import { canReceive, cleanCounts, countDiffs, countItems, isTakeover, nameOf, openTill, shiftLockOwner, tillStats, waitingTill } from "@/lib/till";

const toStrings = (c: TillCounts | null | undefined) => Object.fromEntries(Object.entries(c ?? {}).map(([k, v]) => [k, String(v)]));

/** One number box per item the owner picked to count. `hint` shows a reference under each. */
function CountFields({ items, values, onChange, hint }: { items: MenuItem[]; values: Record<string, string>; onChange: (v: Record<string, string>) => void; hint?: (i: MenuItem) => string | undefined }) {
  const { t, n } = useI18n();
  if (!items.length) return null;
  return (
    <div className="grid gap-2">
      <span className="text-sm font-semibold">{t("tl.items")}</span>
      <div className="grid gap-2 grid-cols-2 sm:grid-cols-3">
        {items.map((i) => (
          <Field key={i.id} label={n(i)} hint={hint?.(i)}>
            <Input id={`count-${i.id}`} numeric value={values[i.id] ?? ""} onChange={(e) => onChange({ ...values, [i.id]: e.target.value })} placeholder="0" />
          </Field>
        ))}
      </div>
    </div>
  );
}

const validCash = (v: string) => v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0;

/** First till (or after the last one was confirmed): count and open. */
export function OpenTillForm({ suggested, onDone }: { suggested: number | null; onDone: () => void }) {
  const { t, money } = useI18n();
  const snap = useSnap();
  const items = countItems(snap);
  const [cash, setCash] = useState(suggested != null ? String(suggested) : "");
  const [counts, setCounts] = useState<Record<string, string>>({});
  return (
    <div className="grid gap-4">
      <div className="grid gap-1">
        <h1 className="font-display text-2xl font-bold">{t("tl.openTitle")}</h1>
        <p className="text-sm text-muted">{t("tl.openHint")}</p>
      </div>
      <Field label={t("tl.cash")} hint={suggested != null ? t("s.startDay.lastClose", { amount: money(suggested) }) : undefined}>
        <Input id="till-open-cash" numeric value={cash} onChange={(e) => setCash(e.target.value)} placeholder="0" />
      </Field>
      <CountFields items={items} values={counts} onChange={setCounts} hint={(i) => t("tl.onRecord", { n: String(i.stock_qty ?? 0) })} />
      <Button
        variant="accent"
        size="lg"
        disabled={!validCash(cash)}
        onClick={() => {
          dispatch("till_open", { id: uuid(), cash: round2(Number(cash)), counts: cleanCounts(counts) });
          onDone();
        }}
      >
        {t("tl.openSubmit")}
      </Button>
    </div>
  );
}

/** Confirm a handoff: my own count opens my till. A note goes to the owner. */
export function ReceiveTillForm({ till, onDone }: { till: Till; onDone: () => void }) {
  const { t, money } = useI18n();
  const snap = useSnap();
  const toast = useToast();
  const items = countItems(snap);
  const giver = nameOf(snap, till.opened_by);
  // Taking over a handoff meant for someone else (it waited too long): a note for the owner is needed.
  const [takeover] = useState(() => isTakeover(snap, till));
  const [cash, setCash] = useState(till.closing_cash != null ? String(till.closing_cash) : "");
  const [counts, setCounts] = useState<Record<string, string>>(() => toStrings(till.closing_counts));
  const [withNote, setWithNote] = useState(takeover);
  const [note, setNote] = useState("");
  const mine = cleanCounts(counts);
  const differs = validCash(cash) && (round2(Number(cash)) !== till.closing_cash || countDiffs(till.closing_counts, mine).length > 0);
  const submit = () => {
    dispatch("till_receive", { id: uuid(), from_till: till.id, cash: round2(Number(cash)), counts: mine, note: withNote ? note.trim() : "" });
    toast(t("tl.received"));
    onDone();
  };
  return (
    <div className="grid gap-4">
      <div className="grid gap-1">
        <h2 className="font-display text-2xl font-bold">{t("tl.receiveTitle", { name: giver })}</h2>
        <p className="text-sm text-muted">{t("tl.receiveHint")}</p>
        {takeover ? <p className="text-sm font-semibold text-warn">{t("tl.takeoverHint", { name: nameOf(snap, till.handed_to) })}</p> : null}
      </div>
      {till.close_note ? <p className="text-sm border-s-4 border-line ps-2">{till.close_note}</p> : null}
      <Field label={t("tl.cash")} hint={t("tl.theyCounted", { n: money(till.closing_cash) })}>
        <Input id="till-receive-cash" numeric value={cash} onChange={(e) => setCash(e.target.value)} placeholder="0" />
      </Field>
      <CountFields items={items} values={counts} onChange={setCounts} hint={(i) => (till.closing_counts && i.id in till.closing_counts ? t("tl.theyCounted", { n: String(till.closing_counts[i.id]) }) : undefined)} />
      {differs ? <p className="text-sm font-semibold text-warn">{t("tl.diffWarn", { name: giver })}</p> : null}
      {withNote ? (
        <Field label={t("tl.noteOwner")}>
          <Textarea id="till-receive-note" value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={300} />
        </Field>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {withNote ? (
          <Button variant="accent" size="lg" disabled={!validCash(cash) || !note.trim()} onClick={submit}>{t("tl.receiveNote")}</Button>
        ) : (
          <>
            <Button variant="accent" size="lg" disabled={!validCash(cash)} onClick={submit}>{t("tl.receive")}</Button>
            <Button size="lg" onClick={() => setWithNote(true)}>{t("tl.receiveNote")}</Button>
          </>
        )}
      </div>
    </div>
  );
}

/** Top of the counter: a handoff waiting for me (confirm), or for someone else (selling paused). */
export function TillBanner() {
  const { t } = useI18n();
  const snap = useSnap();
  const [open, setOpen] = useState(false);
  const now = useNow(30000);
  const w = waitingTill(snap);
  if (!w) return null;
  const from = nameOf(snap, w.opened_by);
  const to = w.handed_to ? nameOf(snap, w.handed_to) : t("tl.owner");
  const mine = canReceive(snap, w, now);
  return (
    <div className={cx("flex flex-wrap items-center justify-between gap-2 border-2 rounded-[2px] px-3 py-2", mine ? "border-accent bg-surface" : "border-warn bg-warn-bg")}>
      <span className="font-semibold">{mine && w.handed_to === snap.me.user_id ? t("tl.forYou", { name: from }) : t("tl.waiting", { from, to })}</span>
      {mine ? <Button variant="accent" onClick={() => setOpen(true)}>{t("tl.receive")}</Button> : null}
      <Sheet open={open} onClose={() => setOpen(false)} title={t("tl.receive")}>
        {open ? <ReceiveTillForm till={w} onDone={() => setOpen(false)} /> : null}
      </Sheet>
    </div>
  );
}

/** Someone else's shift is open (or I already handed mine over): this counter only looks. */
export function LockBanner() {
  const { t } = useI18n();
  const snap = useSnap();
  const now = useNow(15000);
  const who = shiftLockOwner(snap, now);
  if (!who) return null;
  const mine = who === snap.me.user_id;
  return (
    <div data-shift-lock className="grid gap-0.5 border-2 border-warn bg-warn-bg rounded-[2px] px-3 py-2">
      <span className="font-semibold">{mine ? t("tl.lockedMine") : t("tl.lockedBanner", { name: nameOf(snap, who) })}</span>
      <span className="text-sm">{mine ? t("tl.lockedMineHint") : t("tl.lockedHint", { name: nameOf(snap, who) })}</span>
    </div>
  );
}

/** Day screen: the open till, and closing it to hand off. */
export function TillCard() {
  const { t, money, time } = useI18n();
  const snap = useSnap();
  const isOwner = useIsOwner();
  const now = useNow(30000);
  const toast = useToast();
  const items = countItems(snap);
  const till = openTill(snap);
  const [cash, setCash] = useState("");
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const next = snap.next_shift?.user_id;
  const [to, setTo] = useState(next && next !== till?.opened_by ? next : "");
  if (!till) return null;
  const st = tillStats(snap, till, now);
  const opener = nameOf(snap, till.opened_by);
  const mayClose = till.opened_by === snap.me.user_id || isOwner;
  const team = (snap.team ?? []).filter((m) => m.user_id !== till.opened_by);
  const diff = validCash(cash) ? round2(Number(cash) - st.expected) : null;
  return (
    <>
      <Card className="p-4 grid gap-2">
        <SectionTitle>{t("tl.title")}</SectionTitle>
        <span className="text-sm text-muted">{t("tl.by", { name: opener, time: time(till.opened_at) })}</span>
        <Row label={t("tl.opening")} value={money(till.opening_cash)} />
        <Row label={t("tl.cashIn")} value={money(st.cash)} />
        <Row label={t("d.cashOut")} value={`− ${money(st.cash_out)}`} />
        <Row label={t("tl.expected")} value={money(st.expected)} strong />
        <div className="grid gap-1 border-t-2 border-line pt-2">
          <Row label={t("co.cash")} value={money(st.cash)} />
          <Row label={t("co.instapay")} value={money(st.instapay)} />
          <Row label={t("co.vf_cash")} value={money(st.vf_cash)} />
          <Row label={t("d.payLater")} value={money(st.pay_later)} />
        </div>
      </Card>
      {mayClose ? (
        <Card className="p-4 grid gap-3">
          <SectionTitle>{t("tl.handoff")}</SectionTitle>
          <p className="text-sm text-muted">{t("tl.handoffHint")}</p>
          <Field label={t("tl.cash")}>
            <Input id="till-close-cash" numeric value={cash} onChange={(e) => setCash(e.target.value)} placeholder="0" />
          </Field>
          {diff != null ? (
            <div className={cx("flex justify-between font-bold", diff === 0 ? "text-free" : "text-busy")}>
              <span>{t("d.difference")}</span>
              <span className="num">{money(diff)}</span>
            </div>
          ) : null}
          <CountFields items={items} values={counts} onChange={setCounts} hint={(i) => t("tl.onRecord", { n: String(i.stock_qty ?? 0) })} />
          <Field label={t("tl.handTo")}>
            <Select id="till-hand-to" value={to} onChange={(e) => setTo(e.target.value)}>
              <option value="">{t("tl.pick")}</option>
              {team.map((m) => (
                <option key={m.user_id} value={m.user_id}>{m.name}</option>
              ))}
              <option value="owner">{t("tl.toOwner")}</option>
            </Select>
          </Field>
          <Field label={t("common.noteOptional")}>
            <Textarea id="till-close-note" value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={300} />
          </Field>
          <Button
            variant="danger"
            disabled={!validCash(cash) || !to}
            onClick={() => {
              const target = to === "owner" ? null : to;
              dispatch("till_handoff", { till_id: till.id, cash: round2(Number(cash)), counts: cleanCounts(counts), note: note.trim(), to: target });
              toast(t("tl.handoffDone", { name: target ? nameOf(snap, target) : t("tl.owner") }));
              setCash("");
              setCounts({});
              setNote("");
              setTo("");
            }}
          >
            {t("tl.handoff")}
          </Button>
        </Card>
      ) : (
        <p className="text-sm text-muted">{t("tl.notYours", { name: opener })}</p>
      )}
    </>
  );
}

/** Owner: the day's tills, who handed to whom, both counts, and what needs a look. */
export function TillList({ day }: { day: string }) {
  const { t, money, time } = useI18n();
  const snap = useSnap();
  const now = serverNow();
  const list = (snap.tills ?? []).filter((x) => x.business_day === day).sort((a, b) => a.opened_at.localeCompare(b.opened_at));
  return (
    <Card className="p-4 grid gap-3">
      <SectionTitle>{t("tl.list")}</SectionTitle>
      {!list.length ? <span className="text-sm text-muted">{t("tl.none")}</span> : null}
      {list.map((x) => {
        const st = tillStats(snap, x, now);
        const gap = x.closing_cash != null ? round2(x.closing_cash - st.expected) : 0;
        return (
          <div key={x.id} className="grid gap-1 border-t-2 border-line pt-2 first:border-t-0 first:pt-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold">
                {nameOf(snap, x.opened_by)}
                {x.closed_at ? ` → ${x.handed_to ? nameOf(snap, x.handed_to) : t("tl.owner")}` : ""}
              </span>
              <span className="text-sm text-muted num">{time(x.opened_at)}{x.closed_at ? ` – ${time(x.closed_at)}` : ""}</span>
              <Pill tone={!x.closed_at ? "accent" : x.received_at ? "free" : "warn"}>{!x.closed_at ? t("tl.open") : x.received_at ? t("tl.done") : t("tl.pending")}</Pill>
              {x.mismatch ? <Pill tone="busy">{t("tl.flagMismatch")}</Pill> : null}
              {x.closed_at && !x.handed_to ? <Pill tone="warn">{t("tl.flagOwner")}</Pill> : null}
              {x.closed_at && gap < 0 ? <Pill tone="busy">{t("tl.flagShort", { amount: money(-gap) })}</Pill> : null}
              {x.closed_at && gap > 0 ? <Pill tone="warn">{t("tl.flagOver", { amount: money(gap) })}</Pill> : null}
            </div>
            <span className="text-sm num">
              {t("tl.opening")} {money(x.opening_cash)} · {t("tl.expected")} {money(st.expected)}
              {x.closing_cash != null ? ` · ${t("tl.closed", { cash: money(x.closing_cash) })}` : ""}
              {x.received_cash != null ? ` · ${t("tl.got", { cash: money(x.received_cash) })}` : ""}
              {` · ${t("d.payLater")} ${money(st.pay_later)}`}
            </span>
            <CountLines till={x} />
            {x.close_note ? <span className="text-sm">“{x.close_note}”</span> : null}
            {x.receive_note ? <span className="text-sm font-semibold">{nameOf(snap, x.received_by)}: “{x.receive_note}”</span> : null}
          </div>
        );
      })}
    </Card>
  );
}

/** Item counts of a till: opened, on record, closed, received. Only items that differ are marked. */
function CountLines({ till }: { till: Till }) {
  const { n } = useI18n();
  const snap = useSnap();
  const ids = [...new Set([...Object.keys(till.opening_counts ?? {}), ...Object.keys(till.closing_counts ?? {}), ...Object.keys(till.received_counts ?? {})])];
  if (!ids.length) return null;
  const name = (id: string) => n(snap.items.find((i) => i.id === id)) || "—";
  const off = new Set([...countDiffs(till.closing_counts, till.received_counts), ...countDiffs(till.closing_counts, till.system_counts)]);
  return (
    <span className="text-xs text-muted num">
      {ids.map((id) => (
        <span key={id} className={cx("me-3", off.has(id) && "text-busy font-semibold")}>
          {name(id)}: {till.opening_counts?.[id] ?? "–"} → {till.closing_counts?.[id] ?? "–"}
          {till.system_counts && id in till.system_counts ? ` (${till.system_counts[id]})` : ""}
          {till.received_counts && id in till.received_counts ? ` / ${till.received_counts[id]}` : ""}
        </span>
      ))}
    </span>
  );
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={cx("flex justify-between gap-2", strong && "font-bold text-lg")}>
      <span>{label}</span>
      <span className="num">{value}</span>
    </div>
  );
}

/** Near the end of my shift, while I hold the till: close it, hand off and clock out. */
export function ShiftEndBanner() {
  const { t, time } = useI18n();
  const snap = useSnap();
  const now = useNow(30000);
  const mine = snap.my_shift;
  const till = openTill(snap);
  if (!mine || !till || till.opened_by !== snap.me.user_id || mine.clock_out) return null;
  const end = Date.parse(mine.end_at);
  if (now.getTime() < end - 15 * 60_000) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-2 border-warn bg-warn-bg rounded-[2px] px-3 py-2">
      <span className="font-semibold">{t(now.getTime() >= end ? "sh.ended" : "sh.endSoon", { time: time(mine.end_at) })}</span>
      <Button variant="accent" onClick={() => window.dispatchEvent(new CustomEvent("dot:goto", { detail: "day" }))}>{t("sh.goHandoff")}</Button>
    </div>
  );
}

/** On the start screen: my shift's planned times. */
export function MyShiftLine() {
  const { t, time } = useI18n();
  const snap = useSnap();
  const mine = snap.my_shift;
  if (!mine) return null;
  return <p className="text-sm font-semibold">{t("sh.mine", { from: time(mine.start_at), to: time(mine.end_at) })}</p>;
}
