"use client";

// A room booking inside the chat. Dot (rules or model) only fills in what the customer said; this card
// checks it against live data (rooms, rates, booked times, shop hours) and the customer's tap sends the
// request. Staff still confirm it, as from the Book tab. Nothing here books by itself.

import { useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, isNetworkError, rpcNewest } from "@/lib/supabase";
import { isValidPhone, normalizePhone } from "@/lib/phone";
import { modeFits, rateFor } from "@/lib/pricing";
import { cairoDay, cairoToIso, inShopHours } from "@/lib/cairoTime";
import type { BookingDraft } from "@/lib/voice";
import type { Catalog } from "@/lib/types";
import { Button, Input, Pill, Select, cx } from "@/components/ui";
import { NotifyButton } from "@/components/NotifyButton";
import { getIdentity, setIdentity } from "./local";
import { bindDevice, codeFor } from "./devicePass";

const LENGTHS = [60, 120, 180, 240];

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cx("h-9 px-3 shrink-0 rounded-[2px] border-2 text-sm font-semibold", on ? "border-strong bg-strong text-bg" : "border-line bg-bg")}
    >
      {children}
    </button>
  );
}

export function BookingCard({
  catalog,
  ask,
  sent,
  onSent,
  onMore,
}: {
  catalog: Catalog;
  ask: BookingDraft;
  sent: { id: string; code: string | null } | null;
  onSent: (b: { id: string; code: string | null }) => void;
  onMore: () => void;
}) {
  const { t, n, money, time, date, dur, lang } = useI18n();
  const errText = useErrorText();
  const rooms = catalog.places.filter((p) => p.kind === "room");
  const [roomId, setRoomId] = useState(ask.place_id && rooms.some((r) => r.id === ask.place_id) ? ask.place_id : rooms.length === 1 ? rooms[0].id : "");
  const [day, setDay] = useState(ask.day ?? "");
  const [start, setStart] = useState(ask.start ?? "");
  const [minutes, setMinutes] = useState(ask.minutes ?? 120);
  const modes = catalog.modes.filter((m) => modeFits(m, "room") && !m.staff_only);
  const [modeId, setModeId] = useState(modes[0]?.id ?? "");
  const me = getIdentity();
  const [phone, setPhone] = useState(me.phone);
  const [code, setCode] = useState(me.code);
  const [askCode, setAskCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // "Now" for the free/taken check, read once when the card appears.
  const [now] = useState(() => Date.now());

  const room = rooms.find((r) => r.id === roomId);
  if (!rooms.length) return null;

  if (sent) {
    return (
      <div className="ms-9 grid gap-2 rounded-[2px] border-2 border-free bg-surface p-3" data-chat-booked>
        <div className="flex items-center justify-between gap-3">
          <span className="font-display text-lg font-bold">{t("as.bookSent")}</span>
          <Pill tone="warn">{t("c.book.status.pending")}</Pill>
        </div>
        <p className="text-sm text-muted">{t("as.bookSentHint")}</p>
        {sent.code ? (
          <div className="grid gap-0.5 text-center border-2 border-strong rounded-[2px] p-2">
            <span className="text-xs text-muted">{t("c.yourCodeIs")}</span>
            <span className="num text-3xl font-bold tracking-[0.3em]">{sent.code}</span>
            <span className="text-xs">{t("c.keepCode")}</span>
          </div>
        ) : null}
        <NotifyButton kind="booking" refId={sent.id} label={t("n.booking")} className="justify-self-start" />
      </div>
    );
  }

  const days = Array.from({ length: 7 }, (_, i) => cairoDay(i));
  const dayLabel = (d: string, i: number) =>
    i === 0 ? t("as.today") : i === 1 ? t("as.tomorrow") : new Date(`${d}T12:00:00+02:00`).toLocaleDateString(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { weekday: "short", day: "numeric", timeZone: "Africa/Cairo" });
  const times = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);

  const startsAt = day && start ? cairoToIso(day, start) : null;
  const startMs = startsAt ? new Date(startsAt).getTime() : 0;
  const endMs = startMs + minutes * 60_000;
  const s = catalog.settings;
  const past = !!startsAt && startMs < now - 5 * 60_000;
  const closed = !!startsAt && !inShopHours(startsAt, minutes, s.open_time, s.close_time);
  const taken =
    !!startsAt &&
    (catalog.schedule.some((b) => b.place_id === roomId && new Date(b.starts_at).getTime() < endMs && new Date(b.starts_at).getTime() + b.duration_minutes * 60_000 > startMs) ||
      (!!room?.busy && startMs < now + 3600_000));
  const ready = !!room && !!startsAt && !!modeId && !past && !closed && !taken;
  const rate = room && modeId ? rateFor(catalog.modes, catalog.mode_prices, room.id, modeId) : 0;

  async function send() {
    if (!ready || busy) return;
    if (!isValidPhone(phone)) {
      setError(t("err.bad_phone"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const args = {
        p_phone: normalizePhone(phone),
        p_name: me.name,
        p_place_id: roomId,
        p_mode_id: modeId,
        p_starts_at: startsAt,
        p_duration: minutes,
        p_open: false,
        p_group_size: null,
        p_note: "",
      };
      const sentCode = (await codeFor(phone, code)) || null;
      const res = await rpcNewest<{ booking_id: string; customer_code: string | null }>("customer_book3", { ...args, p_code: sentCode }, "customer_book2", args);
      bindDevice(phone, res.customer_code ?? sentCode);
      const prev = getIdentity();
      const p = normalizePhone(phone);
      setIdentity({ phone: p, code: res.customer_code ?? sentCode ?? (prev.phone === p ? prev.code : ""), name: prev.name });
      onSent({ id: res.booking_id, code: res.customer_code });
    } catch (e) {
      const c = isNetworkError(e) ? "network" : errorCode(e);
      if (c === "code_required") setAskCode(true);
      setError(errText(c));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ms-9 grid gap-3 rounded-[2px] border-2 border-strong bg-surface p-3" data-chat-booking>
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-display text-lg font-bold">{t("as.bookTitle")}</span>
        {startsAt ? (
          past ? <Pill tone="busy">{t("as.bookPast")}</Pill> : closed ? <Pill tone="busy">{t("as.bookClosed")}</Pill> : taken ? <Pill tone="busy">{t("as.bookTaken")}</Pill> : room ? <Pill tone="free">{t("as.bookFree")}</Pill> : null
        ) : null}
      </div>

      {rooms.length > 1 ? (
        <div className="flex gap-1.5 overflow-x-auto no-scrollbar" role="radiogroup" aria-label={t("c.book.room")}>
          {rooms.map((r) => (
            <Chip key={r.id} on={r.id === roomId} onClick={() => setRoomId(r.id)}>{n(r)}</Chip>
          ))}
        </div>
      ) : (
        <span className="font-semibold">{n(rooms[0])}</span>
      )}

      <div className="flex gap-1.5 overflow-x-auto no-scrollbar" role="radiogroup" aria-label={t("c.book.date")}>
        {days.map((d, i) => (
          <Chip key={d} on={d === day} onClick={() => setDay(d)}>{dayLabel(d, i)}</Chip>
        ))}
      </div>

      <div className="grid grid-cols-[1fr_auto] gap-2 items-center">
        <Select aria-label={t("c.book.time")} value={start} onChange={(e) => setStart(e.target.value)} data-chat-booking-time>
          <option value="">{t("c.book.time")}</option>
          {times.map((x) => (
            <option key={x} value={x}>{time(cairoToIso(cairoDay(0), x))}</option>
          ))}
        </Select>
        <div className="flex gap-1" role="radiogroup" aria-label={t("c.book.duration")}>
          {LENGTHS.map((m) => (
            <Chip key={m} on={m === minutes} onClick={() => setMinutes(m)}><span className="num">{m / 60}</span>{lang === "ar" ? "س" : "h"}</Chip>
          ))}
        </div>
      </div>

      {modes.length > 1 ? (
        <div className="flex gap-1.5 overflow-x-auto no-scrollbar" role="radiogroup" aria-label={t("c.book.mode")}>
          {modes.map((m) => (
            <Chip key={m.id} on={m.id === modeId} onClick={() => setModeId(m.id)}>{n(m)}</Chip>
          ))}
        </div>
      ) : null}

      {room && startsAt ? (
        <div className="grid gap-1 border-t-2 border-dashed border-line pt-2 text-sm">
          <div className="flex justify-between gap-3">
            <span>{date(startsAt)} · {time(startsAt)} · {dur(minutes)}</span>
            <span className="num">{money(rate)}{t("common.perHour")}</span>
          </div>
          <div className="flex justify-between gap-3 font-bold">
            <span>{t("as.bookAbout")}</span>
            <span className="num">{money(Math.round((rate * minutes) / 60))}</span>
          </div>
          {closed && s.open_time && s.close_time ? <p className="text-xs text-muted">{t("as.bookHours", { open: s.open_time, close: s.close_time })}</p> : null}
        </div>
      ) : null}

      {!isValidPhone(me.phone) || askCode ? (
        <div className="grid gap-2">
          {!isValidPhone(me.phone) ? <Input type="tel" inputMode="tel" dir="ltr" aria-label={t("common.phone")} placeholder={t("common.phone")} value={phone} onChange={(e) => setPhone(e.target.value)} /> : null}
          {askCode ? <Input numeric dir="ltr" aria-label={t("common.code")} placeholder={t("common.code")} maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} /> : null}
        </div>
      ) : (
        <p className="text-xs text-muted">{t("as.confirmAs", { phone: `•••${me.phone.slice(-3)}` })}</p>
      )}

      {error ? <p className="text-sm text-busy" role="alert">{error}</p> : null}

      <div className="grid grid-cols-[1fr_auto] gap-2">
        <Button variant="accent" size="lg" busy={busy} disabled={!ready} onClick={send} data-chat-booking-send>
          {t("c.book.send")}
        </Button>
        <Button size="lg" onClick={onMore}>{t("as.bookMore")}</Button>
      </div>
    </div>
  );
}
