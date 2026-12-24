"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { trackHeaderHeight } from "./SectionNav";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, rpc, supabase } from "@/lib/supabase";
import { currentSubscription, getPushSubscription, pushSupport } from "@/lib/push";
import { Button, Card, Field, Input, LangSwitch, StaffLogo, Pill, Sheet, cx, useToast } from "@/components/ui";
import { AlertBar, useAlerts } from "./alerts";
import { audioReady, keepAwake, unlockAudio } from "./alarm";
import { carriedFloat, currentBusinessDay } from "./derive";
import { canReceive, nameOf, openTill, tillsOf, waitingTill } from "@/lib/till";
import { LockBanner, MyShiftLine, OpenTillForm, ReceiveTillForm, ShiftEndBanner, TillBanner } from "./components/TillSheets";
import { RETRYABLE, clearLocal, dismissFailed, dispatch, getState, retryFailed, stopStore, useStaff } from "./store";
import { useIsOwner, useNow, useSnap } from "./hooks";
import { Board, type StartPreset } from "./views/Board";
import { OrdersView } from "./views/Orders";
import { BillsView } from "./views/Bills";
import { BookingsView } from "./views/Bookings";
import { CustomersView } from "./views/Customers";
import { DayView } from "./views/Day";
import { InventoryView } from "./views/Inventory";
import { EventsAdmin } from "./owner/EventsAdmin";
import { MenuAdmin } from "./owner/MenuAdmin";
import { StationsAdmin } from "./owner/StationsAdmin";
import { CustomMenusAdmin } from "./owner/CustomMenusAdmin";
import { SettingsAdmin } from "./owner/SettingsAdmin";
import { TeamAdmin } from "./owner/TeamAdmin";
import { StaffPayAdmin } from "./owner/StaffPayAdmin";
import { Reports } from "./owner/Reports";
import { ExpensesAdmin } from "./owner/ExpensesAdmin";
import { VouchersAdmin } from "./owner/VouchersAdmin";
import { Guide } from "./Guide";
import { QrCodesView } from "./views/QrCodes";

type Tab = "board" | "orders" | "kitchen" | "bills" | "bookings" | "customers" | "day" | "inventory" | "menu" | "custommenus" | "stations" | "vouchers" | "events" | "settings" | "team" | "pay" | "expenses" | "reports" | "qr" | "guide";
const OWNER_TABS: Tab[] = ["menu", "custommenus", "stations", "vouchers", "events", "settings", "team", "pay", "expenses", "reports"];

export function Shell() {
  const { t } = useI18n();
  const snap = useSnap();
  const isOwner = useIsOwner();
  const router = useRouter();
  const [tab, setTab] = useState<Tab>(() => (location.hash.slice(1) as Tab) || "board");
  const [focus, setFocus] = useState<string | undefined>();
  const [boardKey, setBoardKey] = useState(0);
  const [shiftStarted, setShiftStarted] = useState(audioReady);
  const [preset, setPreset] = useState<StartPreset | null>(null);

  const goto = useCallback((x: string, f?: string) => {
    setTab(x as Tab);
    setFocus(f);
    if (f) setBoardKey((k) => k + 1);
    history.replaceState(null, "", `#${x}`);
    window.scrollTo({ top: 0 });
  }, []);

  useEffect(() => {
    const onStart = (e: Event) => {
      setPreset((e as CustomEvent<StartPreset>).detail);
      goto("board");
    };
    const onGoto = (e: Event) => goto((e as CustomEvent<string>).detail);
    window.addEventListener("dot:start-session", onStart);
    window.addEventListener("dot:goto", onGoto);
    return () => {
      window.removeEventListener("dot:start-session", onStart);
      window.removeEventListener("dot:goto", onGoto);
    };
  }, [goto]);

  const { alerts, muted, mute, unmute } = useAlerts(goto);
  const day = currentBusinessDay(snap, useNow(30000));
  const dayOpen = snap.cash_day?.business_day === day;
  const toast = useToast();
  // Open 24/7: when the business day changes mid-shift, start the new day by itself with the drawer
  // carried over, instead of locking the counter behind "Start day". Idempotent on the server.
  const usesTills = tillsOf(snap).length > 0;
  useEffect(() => {
    // With shift tills, the till decides the day (a shift keeps the day it started on).
    if (!shiftStarted || dayOpen || usesTills) return;
    const float = carriedFloat(snap, day);
    if (float == null) return;
    dispatch("open_day", { opening_float: float });
    toast(t("s.dayRolled", { day }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shiftStarted, dayOpen, day]);

  if (!shiftStarted || (!dayOpen && !usesTills && carriedFloat(snap, day) == null)) return <ShiftGate onStarted={() => setShiftStarted(true)} />;

  const newCount = snap.orders.filter((o) => o.status === "new").length;
  const outCount = snap.items.filter((i) => i.active && i.track_stock && (i.stock_qty ?? 0) <= 0).length;
  const pendingBookings = snap.bookings.filter((b) => b.status === "pending").length;
  const tabs: { id: Tab; label: string; badge?: number }[] = [
    { id: "board", label: t("s.nav.board") },
    { id: "orders", label: t("s.nav.orders"), badge: newCount },
    { id: "kitchen", label: t("k.nav") },
    { id: "bills", label: t("s.nav.bills") },
    { id: "bookings", label: t("s.nav.bookings"), badge: pendingBookings },
    { id: "customers", label: t("s.nav.customers") },
    { id: "day", label: t("s.nav.day") },
    { id: "inventory", label: t("s.nav.inventory"), badge: outCount },
    ...(isOwner
      ? ([
          { id: "menu", label: t("s.nav.menu") },
          { id: "custommenus", label: t("stn.menus") },
          { id: "stations", label: t("stn.nav") },
          { id: "vouchers", label: t("vc.nav") },
          { id: "events", label: t("s.nav.events") },
          { id: "settings", label: t("s.nav.settings") },
          { id: "team", label: t("s.nav.team") },
          { id: "pay", label: t("sp.nav") },
          { id: "expenses", label: t("ex.nav") },
          { id: "reports", label: t("s.nav.reports") },
        ] as { id: Tab; label: string }[])
      : ([{ id: "qr", label: t("s.nav.qr") }] as { id: Tab; label: string }[])),
    { id: "guide", label: t("s.nav.guide") },
  ];
  const active = !isOwner && OWNER_TABS.includes(tab) ? "board" : tab;

  return (
    <div className="min-h-dvh flex flex-col">
      <header ref={trackHeaderHeight} className="tile-stripe sticky top-0 z-30 bg-bg border-b-2 border-line print:hidden" style={{ paddingTop: "env(safe-area-inset-top, 0px)" }}>
        <div className="flex items-center justify-between gap-3 py-2" style={{ paddingInline: "max(16px, env(safe-area-inset-left, 0px))" }}>
          <div className="flex items-center gap-3 min-w-0">
            <StaffLogo className="h-7" />
            <span className="text-sm text-muted hidden md:inline num">{day}</span>
          </div>
          <div className="flex items-center gap-2">
            <SyncPill />
            <LangSwitch />
            <UserMenu />
          </div>
        </div>
        {/* Big, labelled buttons with icons; they wrap instead of hiding off-screen, and the open one is filled. */}
        <nav aria-label="Sections" className="flex flex-wrap gap-2 pb-3 pt-1" style={{ paddingInline: "max(16px, env(safe-area-inset-left, 0px))" }}>
          {tabs.map((x) => (
            <button
              key={x.id}
              type="button"
              // The kitchen screen is its own full-screen page (for a screen in the kitchen or at the bar).
              onClick={() => (x.id === "kitchen" ? router.push("/staff/kitchen") : goto(x.id))}
              aria-current={active === x.id ? "page" : undefined}
              className={cx(
                "h-12 ps-3 pe-4 rounded-[6px] border-2 text-[15px] font-bold inline-flex items-center gap-2 transition-colors",
                active === x.id ? "bg-strong text-bg border-strong shadow-[0_3px_0_0_var(--color-accent)]" : "bg-surface border-line text-ink hover:border-strong",
              )}
            >
              <TabIcon id={x.id} />
              {x.label}
              {x.badge ? <span className="num min-w-6 h-6 px-1.5 grid place-items-center rounded-full bg-busy text-white text-xs">{x.badge}</span> : null}
            </button>
          ))}
        </nav>
      </header>

      <main className="flex-1 grid gap-4 py-4 content-start" style={{ paddingInline: "max(16px, env(safe-area-inset-left, 0px))", paddingBottom: "max(24px, env(safe-area-inset-bottom, 0px))" }}>
        <FailedOps />
        <TillBanner />
        <LockBanner />
        <ShiftEndBanner />
        <AlertBar alerts={alerts} muted={muted} onMute={mute} onUnmute={unmute} />
        {active === "board" && <Board key={boardKey} focus={focus} preset={preset} onPresetHandled={() => setPreset(null)} />}
        {active === "orders" && <OrdersView />}
        {active === "bills" && <BillsView />}
        {active === "bookings" && <BookingsView />}
        {active === "customers" && <CustomersView />}
        {active === "day" && <DayView />}
        {active === "inventory" && <InventoryView />}
        {active === "menu" && <MenuAdmin />}
        {active === "custommenus" && <CustomMenusAdmin />}
        {active === "stations" && <StationsAdmin />}
        {active === "events" && <EventsAdmin />}
        {active === "settings" && <SettingsAdmin />}
        {active === "team" && <TeamAdmin />}
        {active === "pay" && <StaffPayAdmin />}
        {active === "vouchers" && <VouchersAdmin />}
        {active === "expenses" && <ExpensesAdmin />}
        {active === "reports" && <Reports />}
        {active === "qr" && <QrCodesView />}
        {active === "guide" && <Guide />}
      </main>
    </div>
  );
}

function ShiftGate({ onStarted }: { onStarted: () => void }) {
  const { t } = useI18n();
  const snap = useSnap();
  const isOwner = snap.me.role === "owner";
  const open = openTill(snap);
  const waiting = waitingTill(snap);
  const now = useNow(30000);
  const last = tillsOf(snap).filter((x) => x.closed_at).sort((a, b) => b.closed_at!.localeCompare(a.closed_at!))[0];
  const suggested = last?.received_cash ?? last?.closing_cash ?? snap.last_cash_day?.closing_counted ?? (snap.cash_day ? carriedFloat(snap, snap.cash_day.business_day) : null);

  function start() {
    unlockAudio();
    void keepAwake();
    onStarted();
  }

  return (
    <div className="min-h-dvh grid place-items-center p-4">
      <Card className="w-full max-w-md p-6 grid gap-5 tile-stripe">
        <div className="flex items-center justify-between">
          <StaffLogo className="h-9" />
          <div className="flex items-center gap-2">
            <SyncPill />
            <LangSwitch />
          </div>
        </div>
        <MyShiftLine />
        {waiting && canReceive(snap, waiting, now) ? (
          <>
            <ReceiveTillForm till={waiting} onDone={start} />
            {isOwner ? <Button variant="ghost" onClick={start}>{t("tl.skip")}</Button> : null}
          </>
        ) : waiting ? (
          <>
            <p className="font-semibold">{t("tl.waiting", { from: nameOf(snap, waiting.opened_by), to: waiting.handed_to ? nameOf(snap, waiting.handed_to) : t("tl.owner") })}</p>
            <Button size="lg" onClick={start}>{t("tl.continue")}</Button>
          </>
        ) : open && !isOwner && open.opened_by !== snap.me.user_id ? (
          // Someone else's shift: only they (or the owner) change things. Take over through their handoff.
          <>
            <div className="grid gap-1">
              <h1 className="font-display text-2xl font-bold">{t("tl.lockedBanner", { name: nameOf(snap, open.opened_by) })}</h1>
              <p className="text-sm text-muted">{t("tl.lockedHint", { name: nameOf(snap, open.opened_by) })}</p>
            </div>
            <Button size="lg" onClick={start}>{t("tl.lookOnly")}</Button>
          </>
        ) : open ? (
          <>
            <div className="grid gap-1">
              <h1 className="font-display text-2xl font-bold">{t("s.startShift")}</h1>
              <p className="text-sm text-muted">{open.opened_by === snap.me.user_id ? t("s.startShiftHint") : t("tl.notYours", { name: nameOf(snap, open.opened_by) })}</p>
            </div>
            <Button variant="accent" size="lg" onClick={start}>
              {t("s.startShift")}
            </Button>
          </>
        ) : (
          <>
            <OpenTillForm suggested={suggested ?? null} onDone={start} />
            {isOwner ? <Button variant="ghost" onClick={start}>{t("tl.skip")}</Button> : null}
          </>
        )}
        <p className="text-xs text-muted">{snap.me.name} · <span className="num">{snap.me.phone}</span></p>
      </Card>
    </div>
  );
}

function SyncPill() {
  const { t } = useI18n();
  const online = useStaff((s) => s.online);
  const pending = useStaff((s) => s.queue.filter((q) => q.state === "pending").length);
  if (!online) return <Pill tone="busy">{t("s.offline")}{pending ? ` · ${t("s.pendingSync", { n: pending })}` : ""}</Pill>;
  if (pending) return <Pill tone="warn">{t("s.syncing", { n: pending })}</Pill>;
  return <Pill tone="free">{t("s.online")}</Pill>;
}

function FailedOps() {
  const { t } = useI18n();
  const toast = useToast();
  const errText = useErrorText();
  const failed = useStaff((s) => s.failed);
  if (!failed.length) return null;
  return (
    <div className="grid gap-2">
      {failed.map((f, i) => (
        <div key={i} className="flex flex-wrap items-center justify-between gap-2 border-2 border-busy bg-busy-bg rounded-[2px] px-3 py-2">
          <span className="text-sm font-semibold text-busy">
            {t("s.syncFailed")}: {errText(f.code)} <span className="num text-xs opacity-70">({f.op.type})</span>
          </span>
          <span className="flex gap-2">
            {RETRYABLE.includes(f.code) ? (
              <Button size="sm" variant="accent" onClick={() => { if (!retryFailed(i)) toast(errText(f.code)); }}>{t("s.retry")}</Button>
            ) : null}
            <Button size="sm" onClick={() => dismissFailed(i)}>{t("s.dismiss")}</Button>
          </span>
        </div>
      ))}
    </div>
  );
}

/** Push alerts for this device: new orders and booking requests (owners also get app errors). */
function StaffAlerts() {
  const { t, lang } = useI18n();
  const toast = useToast();
  const errText = useErrorText();
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    currentSubscription()
      .then((sub) => (sub?.endpoint ? rpc<boolean>("staff_push_status", { p_endpoint: sub.endpoint }) : false))
      .then((v) => setOn(!!v))
      .catch(() => setOn(false));
  }, []);

  async function toggle() {
    setBusy(true);
    setMsg(null);
    try {
      const support = pushSupport();
      if (support !== "ok") {
        setMsg(t(support === "ios-needs-install" ? "n.ios" : support === "denied" ? "n.blocked" : "n.unsupported"));
        return;
      }
      const sub = await getPushSubscription();
      if (!sub) {
        setMsg(t("n.blocked"));
        return;
      }
      await rpc("staff_push_subscribe", { p_sub: sub, p_lang: lang, p_on: !on });
      setOn(!on);
      toast(t("common.saved"));
    } catch (e) {
      toast(errText(errorCode(e)), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-2 border-2 border-line rounded-[2px] p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">{t("n.staffAlerts")}</span>
        <Button size="sm" variant={on ? "outline" : "accent"} busy={busy} disabled={on === null} onClick={toggle}>
          {on ? t("n.turnOff") : t("n.turnOn")}
        </Button>
      </div>
      <p className="text-xs text-muted">{t("n.staffAlertsHint")}</p>
      {msg ? <p className="text-sm text-warn font-semibold">{msg}</p> : null}
    </div>
  );
}

function UserMenu() {
  const { t } = useI18n();
  const errText = useErrorText();
  const toast = useToast();
  const snap = useSnap();
  const [open, setOpen] = useState(false);
  const [oldPw, setOldPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [busy, setBusy] = useState(false);

  async function changePw() {
    setBusy(true);
    try {
      await rpc("change_own_password", { p_old: oldPw, p_new: newPw });
      toast(t("common.saved"));
      setOldPw("");
      setNewPw("");
      setOpen(false);
    } catch (e) {
      toast(errText(errorCode(e)), "error");
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    await stopStore();
    if (!getState().queue.some((q) => q.state === "pending")) await clearLocal();
    await supabase().auth.signOut();
    location.reload();
  }

  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)} className="max-w-36">
        <span className="truncate">{snap.me.name}</span>
      </Button>
      <Sheet open={open} onClose={() => setOpen(false)} title={snap.me.name} footer={<Button variant="danger" onClick={logout}>{t("s.logout")}</Button>}>
        <p className="text-sm text-muted num">{snap.me.phone} · {snap.me.role}</p>
        <StaffAlerts />
        <div className="grid gap-3">
          <h4 className="font-semibold">{t("s.changePassword")}</h4>
          <Field label={t("s.currentPassword")}>
            <Input id="pw-old" type="password" value={oldPw} onChange={(e) => setOldPw(e.target.value)} autoComplete="current-password" />
          </Field>
          <Field label={t("s.newPassword")}>
            <Input id="pw-new" type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" />
          </Field>
          <Button variant="primary" busy={busy} disabled={!oldPw || newPw.length < 6} onClick={changePw}>
            {t("common.save")}
          </Button>
        </div>
      </Sheet>
    </>
  );
}

/** Simple line icons so each section is recognisable at a glance. */
function TabIcon({ id }: { id: Tab }) {
  const d: Record<Tab, string> = {
    board: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
    kitchen: "M6 13.9A4 4 0 0 1 7.5 6a5 5 0 0 1 9 0A4 4 0 0 1 18 13.9V20H6zM6 17h12",
    vouchers: "M3 7h18v3a2 2 0 0 0 0 4v3H3v-3a2 2 0 0 0 0-4zM9 9l6 6M9.5 14.5h.01M14.5 9.5h.01",
    expenses: "M12 3v18M17 7H9.5a3 3 0 0 0 0 6h5a3 3 0 0 1 0 6H6",
    orders: "M5 8h12v5a5 5 0 0 1-5 5h-2a5 5 0 0 1-5-5zM17 9h1.5a2.5 2.5 0 0 1 0 5H17M8 3v2M11 3v2M14 3v2",
    bills: "M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6M9 16h3",
    bookings: "M4 6h16v14H4zM4 10h16M8 3v5M16 3v5",
    customers: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14a6 6 0 0 1 3.5 6",
    day: "M3 7h18v10H3zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 10v4M18 10v4",
    inventory: "M3 8l9-5 9 5v8l-9 5-9-5zM3 8l9 5 9-5M12 13v8",
    menu: "M5 5h14M5 10h14M5 15h14M5 20h9",
    custommenus: "M6 3h12v18H6zM9 8h6M9 12h6M9 16h3M4 7h2M4 11h2",
    stations: "M3 5h18v11H3zM8 20h8M12 16v4",
    events: "M12 3l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.4 6.8 19.1l1-5.8-4.3-4.1 5.9-.9z",
    settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 13a7.6 7.6 0 0 0 0-2l2-1.5-2-3.5-2.4 1a7.5 7.5 0 0 0-1.7-1L15 3.5h-4L10.6 6a7.5 7.5 0 0 0-1.7 1l-2.4-1-2 3.5 2 1.5a7.6 7.6 0 0 0 0 2l-2 1.5 2 3.5 2.4-1a7.5 7.5 0 0 0 1.7 1l.4 2.5h4l.4-2.5a7.5 7.5 0 0 0 1.7-1l2.4 1 2-3.5z",
    team: "M4 5h16v14H4zM9 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM5.5 17a3.5 3.5 0 0 1 7 0M14 9h4M14 13h3",
    pay: "M3 6h18v12H3zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM3 10h2M19 14h2",
    reports: "M4 20V10M10 20V4M16 20v-7M22 20H2",
    qr: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2zM7 7h.01M17 7h.01M7 17h.01",
    guide: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17.5v.01",
  };
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="size-5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d={d[id]} />
    </svg>
  );
}
