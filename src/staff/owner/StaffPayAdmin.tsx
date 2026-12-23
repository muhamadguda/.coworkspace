"use client";

import { useCallback, useEffect, useState } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, rpc, supabase } from "@/lib/supabase";
import { round2 } from "@/lib/billing";
import type { StaffProfile } from "@/lib/types";
import { addDays, dayRate, hhmm, lateMinutes, loanBalance, monthRange, payslip, uncovered, weekStart, workedMinutes, type MoneyEntry, type MoneyKind, type Shift, type ShiftStatus } from "@/lib/staffpay";
import { Button, Card, Empty, Field, Input, Pill, SectionTitle, Segmented, Select, Sheet, cx, useToast } from "@/components/ui";
import { NavSection, SectionNav } from "../SectionNav";
import { useNow, useOnline, useSnap } from "../hooks";
import { currentBusinessDay } from "../derive";

const STATUSES: ShiftStatus[] = ["planned", "present", "late", "absent", "excused"];
const KINDS: MoneyKind[] = ["advance", "loan", "repayment", "deduction", "bonus"];
const statusTone = { planned: "neutral", present: "free", late: "warn", absent: "busy", excused: "accent" } as const;
const SHIFT_COLS = "id,user_id,day,starts,ends,status,clock_in,clock_out,note,auto_out";
const hm = (t: string | null) => (t ? t.slice(0, 5) : "");

/** HH:MM now in Cairo. */
const cairoNow = () => new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Cairo", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());

async function db<T = unknown>(q: PromiseLike<{ data: T | null; error: unknown }>): Promise<T> {
  const { data, error } = await q;
  if (error) throw error;
  return data as T;
}

function useRun() {
  const toast = useToast();
  const errText = useErrorText();
  const { t } = useI18n();
  return useCallback(
    async (fn: () => Promise<unknown>, quiet = false) => {
      try {
        await fn();
        if (!quiet) toast(t("common.saved"));
        return true;
      } catch (e) {
        toast(errText(errorCode(e)), "error");
        return false;
      }
    },
    [toast, errText, t],
  );
}

/** Owner: weekly shifts with attendance, and monthly pay with advances, loans and deductions. */
export function StaffPayAdmin() {
  const { t } = useI18n();
  const snap = useSnap();
  const online = useOnline();
  const today = currentBusinessDay(snap, useNow(60000));
  const people = snap.staff.filter((s) => s.active);
  return (
    <div className="grid gap-6">
      {!online ? <p className="text-busy font-semibold">{t("m.onlineOnly")}</p> : null}
      <SectionNav label={t("sp.nav")} items={[{ id: "sp-shifts", label: t("sp.shifts") }, { id: "sp-pay", label: t("sp.pay") }]} />
      <NavSection id="sp-shifts" className="grid gap-4">
        <Shifts people={people} today={today} />
      </NavSection>
      <NavSection id="sp-pay" className="grid gap-4">
        <Pay people={people} today={today} />
      </NavSection>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shifts & attendance
// ---------------------------------------------------------------------------

function Shifts({ people, today }: { people: StaffProfile[]; today: string }) {
  const { t, lang } = useI18n();
  const online = useOnline();
  const run = useRun();
  const [week, setWeek] = useState(() => weekStart(today));
  const [shifts, setShifts] = useState<Shift[] | null>(null);
  const [adding, setAdding] = useState(false);
  const closeAdd = useCallback(() => setAdding(false), []);

  // The day before the week too: its overnight shifts cover the first morning. A missed clock out is closed first.
  const fetchWeek = useCallback(async () => {
    await rpc("attendance_sweep").catch(() => {});
    return db<Shift[]>(supabase().from("staff_shifts").select(SHIFT_COLS).gte("day", addDays(week, -1)).lt("day", addDays(week, 7)).order("day").order("starts"));
  }, [week]);
  const load = useCallback(async () => setShifts(await fetchWeek()), [fetchWeek]);
  useEffect(() => {
    let alive = true;
    fetchWeek()
      .then((d) => alive && setShifts(d))
      .catch(() => alive && setShifts([]));
    return () => {
      alive = false;
    };
  }, [fetchWeek]);

  async function copyLastWeek() {
    const prev = await db<Shift[]>(supabase().from("staff_shifts").select(SHIFT_COLS).gte("day", addDays(week, -7)).lt("day", week));
    const have = new Set((shifts ?? []).map((s) => `${s.user_id}|${s.day}|${hm(s.starts)}`));
    const rows = prev
      .map((s) => ({ user_id: s.user_id, day: addDays(s.day, 7), starts: s.starts, ends: s.ends, note: s.note }))
      .filter((s) => !have.has(`${s.user_id}|${s.day}|${hm(s.starts)}`));
    if (rows.length) await db(supabase().from("staff_shifts").insert(rows));
    await load();
  }

  const snap = useSnap();
  const name = (id: string) => people.find((p) => p.user_id === id)?.name ?? "—";
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
  const fmtDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString(lang === "ar" ? "ar-EG-u-nu-latn" : "en-GB", { weekday: "long", day: "numeric", month: "numeric", timeZone: "UTC" });

  return (
    <>
      <SectionTitle action={<Button variant="accent" size="sm" disabled={!online || !people.length} onClick={() => setAdding(true)}>{t("sp.addShift")}</Button>}>{t("sp.shifts")}</SectionTitle>
      <p className="text-sm text-muted">{t("sp.shiftsHint")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => setWeek(addDays(week, -7))} aria-label={t("sp.prevWeek")}>‹</Button>
        <span className="font-semibold num">{t("sp.weekOf", { day: fmtDay(week) })}</span>
        <Button size="sm" onClick={() => setWeek(addDays(week, 7))} aria-label={t("sp.nextWeek")}>›</Button>
        {week !== weekStart(today) ? <Button size="sm" variant="ghost" onClick={() => setWeek(weekStart(today))}>{t("common.today")}</Button> : null}
        <Button size="sm" disabled={!online} onClick={() => run(copyLastWeek)}>{t("sp.copyWeek")}</Button>
      </div>
      {!shifts ? (
        <Empty>{t("common.loading")}</Empty>
      ) : (
        <div className="grid gap-3">
          {days.map((d) => {
            const list = shifts.filter((s) => s.day === d);
            return (
              <Card key={d} className={cx("p-3 grid gap-2", d === today && "border-strong")}>
                <div className="flex items-center gap-2 font-bold">
                  {fmtDay(d)} {d === today ? <Pill tone="accent">{t("common.today")}</Pill> : null}
                </div>
                {list.length === 0 ? <span className="text-sm text-muted">{t("sp.noShifts")}</span> : null}
                <Gaps day={d} shifts={shifts} open={snap.settings.open_time} close={snap.settings.close_time} />
                {list.map((s) => (
                  <ShiftRow key={`${s.id}|${s.clock_in}|${s.clock_out}`} s={s} name={name(s.user_id)} isToday={d === today} onChanged={load} />
                ))}
              </Card>
            );
          })}
        </div>
      )}
      {adding ? <AddShift people={people} week={week} days={days} fmtDay={fmtDay} onClose={closeAdd} onSaved={load} /> : null}
      <ShiftLog week={week} shifts={shifts} name={name} version={shifts} />
    </>
  );
}

/** Time in the day no shift covers (within opening hours, if set). */
function Gaps({ day, shifts, open, close }: { day: string; shifts: Shift[]; open?: string | null; close?: string | null }) {
  const { t } = useI18n();
  const gaps = uncovered(day, shifts, open ? open.slice(0, 5) : null, close ? close.slice(0, 5) : null);
  if (!gaps.length) return null;
  return (
    <span className="text-sm font-semibold text-warn">
      {t("sp.uncovered")}: <span className="num" dir="ltr">{gaps.map(([a, b]) => `${hhmm(a)}–${hhmm(b)}`).join(", ")}</span>
    </span>
  );
}

type LogRow = { at: string; action: string; by: string | null; shift_id: string; old: Partial<Shift> | null; new: Partial<Shift> | null };

/** Every change to this week's shifts: who made it and what changed. */
function ShiftLog({ week, name, version }: { week: string; shifts: Shift[] | null; name: (id: string) => string; version: unknown }) {
  const { t, time } = useI18n();
  const [rows, setRows] = useState<LogRow[] | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    rpc<LogRow[]>("owner_shift_log", { p_from: addDays(week, -1), p_to: addDays(week, 6) })
      .then((r) => alive && setRows(r))
      .catch(() => alive && setRows([]));
    return () => {
      alive = false;
    };
  }, [open, week, version]);
  const FIELDS = ["day", "starts", "ends", "status", "clock_in", "clock_out", "note"] as const;
  const show = (v: unknown) => (v == null || v === "" ? "—" : String(v).slice(0, 10).replace(/^(\d\d:\d\d):\d\d$/, "$1"));
  return (
    <Card className="p-3 grid gap-2">
      <button type="button" className="font-bold text-start" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
        {open ? "▾" : "▸"} {t("sp.log")}
      </button>
      {open && !rows ? <span className="text-sm text-muted">{t("common.loading")}</span> : null}
      {open && rows && !rows.length ? <span className="text-sm text-muted">{t("sp.logEmpty")}</span> : null}
      {open && rows?.map((r, i) => {
        const who = name(String(r.new?.user_id ?? r.old?.user_id ?? ""));
        const changed = r.old && r.new ? FIELDS.filter((f) => show(r.old![f]) !== show(r.new![f])) : [];
        return (
          <div key={i} className="text-sm border-t-2 border-line pt-1">
            <span className="num text-muted">{new Date(r.at).toLocaleDateString("en-GB", { day: "numeric", month: "numeric", timeZone: "Africa/Cairo" })} {time(r.at)}</span>
            {" · "}<span className="font-semibold">{r.action === "shift_auto_out" ? t("sp.autoOut") : (r.by ?? "—")}</span>
            {" · "}{t(`sp.log.${r.action}` as "sp.log.shift_update")} {who}
            {changed.length ? <span className="num" dir="ltr"> ({changed.map((f) => `${f}: ${show(r.old![f])} → ${show(r.new![f])}`).join(", ")})</span> : null}
          </div>
        );
      })}
    </Card>
  );
}

function ShiftRow({ s, name, isToday, onChanged }: { s: Shift; name: string; isToday: boolean; onChanged: () => Promise<void> }) {
  const { t, dur } = useI18n();
  const online = useOnline();
  const run = useRun();
  const [ci, setCi] = useState(hm(s.clock_in));
  const [co, setCo] = useState(hm(s.clock_out));

  const save = (patch: Partial<Shift>) => run(async () => {
    await db(supabase().from("staff_shifts").update(patch).eq("id", s.id));
    await onChanged();
  }, true);
  const late = lateMinutes(s.starts, s.clock_in);
  const worked = workedMinutes(s);

  function arrived() {
    const now = cairoNow();
    save({ clock_in: now, status: lateMinutes(s.starts, now) > 10 ? "late" : "present" });
  }

  return (
    <div className="flex flex-wrap items-end gap-2 border-t-2 border-line pt-2">
      <span className="grid min-w-32 flex-1">
        <span className="font-semibold">{name}</span>
        <span className="num text-sm text-muted" dir="ltr">{hm(s.starts)} – {hm(s.ends)}{s.note ? ` · ${s.note}` : ""}</span>
      </span>
      <Pill tone={statusTone[s.status]}>{t(`sp.st.${s.status}`)}{late ? ` +${late}′` : ""}</Pill>
      {s.auto_out ? <Pill tone="warn">{t("sp.autoOut")}</Pill> : null}
      {worked ? <span className="text-sm text-muted">{dur(worked)}</span> : null}
      <Field label={t("sp.status")}>
        <Select id={`sh-st-${s.id}`} className="w-32" value={s.status} disabled={!online} onChange={(e) => save({ status: e.target.value as ShiftStatus })}>
          {STATUSES.map((x) => <option key={x} value={x}>{t(`sp.st.${x}`)}</option>)}
        </Select>
      </Field>
      <Field label={t("sp.clockIn")}>
        <Input id={`sh-in-${s.id}`} type="time" className="w-32" value={ci} disabled={!online} onChange={(e) => setCi(e.target.value)} onBlur={() => ci !== hm(s.clock_in) && save({ clock_in: ci || null })} />
      </Field>
      <Field label={t("sp.clockOut")}>
        <Input id={`sh-out-${s.id}`} type="time" className="w-32" value={co} disabled={!online} onChange={(e) => setCo(e.target.value)} onBlur={() => co !== hm(s.clock_out) && save({ clock_out: co || null })} />
      </Field>
      {isToday && !s.clock_in ? <Button size="sm" variant="free" disabled={!online} onClick={arrived}>{t("sp.arrived")}</Button> : null}
      {isToday && s.clock_in && !s.clock_out ? <Button size="sm" disabled={!online} onClick={() => save({ clock_out: cairoNow() })}>{t("sp.left")}</Button> : null}
      <Button size="sm" variant="ghost" disabled={!online} aria-label={t("common.delete")} onClick={() => run(async () => {
        await db(supabase().from("staff_shifts").delete().eq("id", s.id));
        await onChanged();
      })}>✕</Button>
    </div>
  );
}

function AddShift({ people, week, days, fmtDay, onClose, onSaved }: { people: StaffProfile[]; week: string; days: string[]; fmtDay: (d: string) => string; onClose: () => void; onSaved: () => Promise<void> }) {
  const { t } = useI18n();
  const run = useRun();
  const [who, setWho] = useState(people[0]?.user_id ?? "");
  const [picked, setPicked] = useState<string[]>([]);
  const [starts, setStarts] = useState("09:00");
  const [ends, setEnds] = useState("17:00");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const toggle = (d: string) => setPicked((p) => (p.includes(d) ? p.filter((x) => x !== d) : [...p, d]));

  async function submit() {
    setBusy(true);
    const ok = await run(async () => {
      await db(supabase().from("staff_shifts").insert(picked.map((day) => ({ user_id: who, day, starts, ends, note: note.trim() || null }))));
      await onSaved();
    });
    setBusy(false);
    if (ok) onClose();
  }

  return (
    <Sheet open onClose={onClose} title={t("sp.addShift")} footer={<Button variant="primary" busy={busy} disabled={!who || !picked.length || !starts || !ends} onClick={submit}>{t("common.save")}</Button>}>
      <Field label={t("sp.person")}>
        <Select id="as-who" value={who} onChange={(e) => setWho(e.target.value)}>
          {people.map((p) => <option key={p.user_id} value={p.user_id}>{p.name}</option>)}
        </Select>
      </Field>
      <Field group label={t("sp.days")} hint={t("sp.weekOf", { day: fmtDay(week) })}>
        <div className="flex flex-wrap gap-1.5">
          {days.map((d) => (
            <button key={d} type="button" aria-pressed={picked.includes(d)} onClick={() => toggle(d)}
              className={cx("h-10 px-3 rounded-[2px] border-2 text-sm font-semibold", picked.includes(d) ? "bg-strong text-bg border-strong" : "bg-surface text-ink border-line hover:border-strong")}>
              {fmtDay(d)}
            </button>
          ))}
        </div>
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t("sp.starts")}><Input id="as-starts" type="time" value={starts} onChange={(e) => setStarts(e.target.value)} /></Field>
        <Field label={t("sp.ends")} hint={ends <= starts ? t("sp.overnight") : undefined}><Input id="as-ends" type="time" value={ends} onChange={(e) => setEnds(e.target.value)} /></Field>
      </div>
      <Field label={t("common.noteOptional")}><Input id="as-note" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} /></Field>
    </Sheet>
  );
}

// ---------------------------------------------------------------------------
// Pay: salary, advances, loans, deductions, bonuses
// ---------------------------------------------------------------------------

type PayData = { salaries: Record<string, number>; month: MoneyEntry[]; loans: MoneyEntry[]; shifts: Shift[] };

function Pay({ people, today }: { people: StaffProfile[]; today: string }) {
  const { t, money } = useI18n();
  const [month, setMonth] = useState(() => today.slice(0, 7));
  const [data, setData] = useState<PayData | null>(null);
  const [adding, setAdding] = useState<StaffProfile | null>(null);
  const closeAdd = useCallback(() => setAdding(null), []);

  const fetchMonth = useCallback(async (): Promise<PayData> => {
    const [from, to] = monthRange(month);
    const sb = supabase();
    const [pay, entries, loans, shifts] = await Promise.all([
      db<{ user_id: string; monthly_salary: number }[]>(sb.from("staff_pay").select("user_id,monthly_salary")),
      db<MoneyEntry[]>(sb.from("staff_money").select("*").eq("month", from).order("created_at")),
      db<MoneyEntry[]>(sb.from("staff_money").select("*").in("kind", ["loan", "repayment"])),
      db<Shift[]>(sb.from("staff_shifts").select(SHIFT_COLS).gte("day", from).lt("day", to)),
    ]);
    return { salaries: Object.fromEntries(pay.map((p) => [p.user_id, Number(p.monthly_salary)])), month: entries, loans, shifts };
  }, [month]);
  const load = useCallback(async () => setData(await fetchMonth()), [fetchMonth]);
  useEffect(() => {
    let alive = true;
    fetchMonth()
      .then((d) => alive && setData(d))
      .catch(() => alive && setData({ salaries: {}, month: [], loans: [], shifts: [] }));
    return () => {
      alive = false;
    };
  }, [fetchMonth]);

  const totalNet = data ? round2(people.reduce((a, p) => a + payslip(data.salaries[p.user_id] ?? 0, data.month.filter((e) => e.user_id === p.user_id)).net, 0)) : 0;

  return (
    <>
      <SectionTitle>{t("sp.pay")}</SectionTitle>
      <p className="text-sm text-muted">{t("sp.payHint")}</p>
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t("sp.month")}>
          <Input id="sp-month" type="month" className="w-44" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        </Field>
        {data ? <span className="pb-2">{t("sp.totalNet")}: <b className="num">{money(totalNet)}</b></span> : null}
      </div>
      {!data ? (
        <Empty>{t("common.loading")}</Empty>
      ) : people.length === 0 ? (
        <Empty>{t("common.none")}</Empty>
      ) : (
        people.map((p) => (
          <PayCard key={`${p.user_id}|${data.salaries[p.user_id] ?? 0}`} p={p} salary={data.salaries[p.user_id] ?? 0} entries={data.month.filter((e) => e.user_id === p.user_id)}
            loanLeft={loanBalance(data.loans.filter((e) => e.user_id === p.user_id))} shifts={data.shifts.filter((s) => s.user_id === p.user_id)}
            onAdd={setAdding} onChanged={load} />
        ))
      )}
      {adding && data ? <AddMoney p={adding} month={monthRange(month)[0]} salary={data.salaries[adding.user_id] ?? 0}
        loanLeft={loanBalance(data.loans.filter((e) => e.user_id === adding.user_id))} onClose={closeAdd} onSaved={load} /> : null}
    </>
  );
}

function PayCard({ p, salary, entries, loanLeft, shifts, onAdd, onChanged }: { p: StaffProfile; salary: number; entries: MoneyEntry[]; loanLeft: number; shifts: Shift[]; onAdd: (p: StaffProfile) => void; onChanged: () => Promise<void> }) {
  const { t, money, dur } = useI18n();
  const online = useOnline();
  const run = useRun();
  const [sal, setSal] = useState(String(salary));
  const slip = payslip(salary, entries);
  const count = (st: ShiftStatus) => shifts.filter((s) => s.status === st).length;
  const hours = shifts.reduce((a, s) => a + workedMinutes(s), 0);
  const line = (k: MoneyKind, v: number, sign: "+" | "−") => (v ? <span>{t(`sp.k.${k}`)}: <b className="num">{sign}{money(v)}</b></span> : null);

  return (
    <Card className="p-4 grid gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <span className="font-display text-lg font-bold">{p.name}</span>
        <div className="flex items-end gap-2">
          <Field label={t("sp.salary")}>
            <Input id={`sp-sal-${p.user_id}`} numeric className="w-32" value={sal} onChange={(e) => setSal(e.target.value)} />
          </Field>
          <Button size="sm" disabled={!online || !(Number(sal) >= 0) || round2(Number(sal)) === salary} onClick={() => run(async () => {
            await db(supabase().from("staff_pay").upsert({ user_id: p.user_id, monthly_salary: round2(Number(sal) || 0), updated_at: new Date().toISOString() }));
            await onChanged();
          })}>{t("common.save")}</Button>
        </div>
      </div>
      <div className="flex flex-wrap gap-2 text-sm">
        <Pill tone="free">{t("sp.st.present")}: {count("present")}</Pill>
        <Pill tone="warn">{t("sp.st.late")}: {count("late")}</Pill>
        <Pill tone="busy">{t("sp.st.absent")}: {count("absent")}</Pill>
        <Pill tone="accent">{t("sp.st.excused")}: {count("excused")}</Pill>
        <Pill>{t("sp.hours")}: {dur(hours)}</Pill>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <span>{t("sp.salary")}: <b className="num">{money(slip.salary)}</b></span>
        {line("bonus", slip.bonus, "+")}
        {line("advance", slip.advance, "−")}
        {line("deduction", slip.deduction, "−")}
        {line("repayment", slip.repayment, "−")}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-lg">{t("sp.net")}: <b className={cx("num", slip.net < 0 && "text-busy")}>{money(slip.net)}</b></span>
        {loanLeft > 0 ? <Pill tone="warn">{t("sp.loanLeft")}: {money(loanLeft)}</Pill> : null}
        <Button size="sm" variant="accent" disabled={!online} onClick={() => onAdd(p)}>{t("sp.addMoney")}</Button>
      </div>
      {entries.length ? (
        <div className="grid divide-y-2 divide-line border-t-2 border-line">
          {entries.map((e) => (
            <div key={e.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-sm">
              <span><Pill tone={e.kind === "bonus" ? "free" : e.kind === "loan" ? "warn" : "neutral"}>{t(`sp.k.${e.kind}`)}</Pill> <b className="num">{money(e.amount)}</b>{e.note ? <span className="text-muted"> · {e.note}</span> : null}</span>
              <Button size="sm" variant="ghost" disabled={!online} aria-label={t("common.delete")} onClick={() => run(async () => {
                await db(supabase().from("staff_money").delete().eq("id", e.id));
                await onChanged();
              })}>✕</Button>
            </div>
          ))}
        </div>
      ) : null}
    </Card>
  );
}

function AddMoney({ p, month, salary, loanLeft, onClose, onSaved }: { p: StaffProfile; month: string; salary: number; loanLeft: number; onClose: () => void; onSaved: () => Promise<void> }) {
  const { t, money } = useI18n();
  const run = useRun();
  const [kind, setKind] = useState<MoneyKind>("advance");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const amt = round2(Number(amount) || 0);
  const day = dayRate(salary);

  async function submit() {
    setBusy(true);
    const ok = await run(async () => {
      await db(supabase().from("staff_money").insert({ user_id: p.user_id, kind, amount: amt, month, note: note.trim() || null }));
      await onSaved();
    });
    setBusy(false);
    if (ok) onClose();
  }

  return (
    <Sheet open onClose={onClose} title={`${t("sp.addMoney")} · ${p.name}`} footer={<Button variant="primary" busy={busy} disabled={amt <= 0 || (kind === "repayment" && amt > loanLeft)} onClick={submit}>{t("common.save")}</Button>}>
      <Field group label={t("sp.kind")} hint={t(`sp.kh.${kind}`)}>
        <Segmented value={kind} onChange={setKind} options={KINDS.map((k) => ({ value: k, label: t(`sp.k.${k}`) }))} />
      </Field>
      <Field label={t("sp.amount")} hint={kind === "repayment" ? `${t("sp.loanLeft")}: ${money(loanLeft)}` : undefined}>
        <Input id="am-amount" numeric value={amount} onChange={(e) => setAmount(e.target.value)} />
      </Field>
      {kind === "deduction" && day > 0 ? (
        <div className="flex flex-wrap gap-2">
          {[0.5, 1, 2].map((n) => (
            <Button key={n} size="sm" onClick={() => setAmount(String(round2(day * n)))}>{t("sp.days_n", { n })} = {money(round2(day * n))}</Button>
          ))}
        </div>
      ) : null}
      {kind === "repayment" && loanLeft > 0 ? <Button size="sm" onClick={() => setAmount(String(loanLeft))}>{t("sp.repayAll")}</Button> : null}
      <Field label={t("common.noteOptional")}><Input id="am-note" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} /></Field>
    </Sheet>
  );
}
