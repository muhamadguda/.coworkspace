"use client";

// Counter state: last server snapshot + a persisted queue of operations.
// The UI always renders snapshot ⊕ queue, so it works the same online and offline.
// Ops are sent in order; each is idempotent on the server (applied_ops), so retries are safe.

import { useSyncExternalStore } from "react";
import { get as idbGet, set as idbSet, del as idbDel } from "idb-keyval";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { errorCode, isAuthError, isNetworkError, rpc, supabase } from "@/lib/supabase";
import type { Snapshot } from "@/lib/types";
import { applyOp, type Op, type OpType } from "./reducer";
import { reportError } from "@/lib/report";
import { prefetchBillMenus, refreshMenuBook } from "./padMenuCache";
import { HANDOFF_PAUSED_OPS, SHIFT_FREE_OPS, handoffPending, shiftLockOwner } from "@/lib/till";

type QueuedOp = Op & { state: "pending" | "sent"; sentAt?: number };
export type FailedOp = { op: Op; code: string; at: number };

type State = {
  base: Snapshot | null;
  queue: QueuedOp[];
  failed: FailedOp[];
  online: boolean;
  syncing: boolean;
  loaded: boolean;
  lastSyncAt: number | null;
  view: Snapshot | null;
  needsAuth: boolean; // signed out / token expired: queued work waits for a sign-in
};

const STORE_KEY = "dot.staff.v1";
let state: State = { base: null, queue: [], failed: [], online: true, syncing: false, loaded: false, lastSyncAt: null, view: null, needsAuth: false };
const listeners = new Set<() => void>();

function computeView(base: Snapshot | null, queue: QueuedOp[]) {
  if (!base) return null;
  return queue.reduce((s, op) => {
    try {
      return applyOp(s, op);
    } catch {
      return s;
    }
  }, base);
}

function set(partial: Partial<State>, persist = true) {
  const next = { ...state, ...partial };
  if ("base" in partial || "queue" in partial) next.view = computeView(next.base, next.queue);
  state = next;
  listeners.forEach((l) => l());
  if (persist && ("base" in partial || "queue" in partial || "failed" in partial)) schedulePersist();
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePersist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    // Refused changes are kept too, so a reload never hides a checkout the server turned down.
    idbSet(STORE_KEY, { base: state.base, queue: state.queue.map(({ state: _s, sentAt: _a, ...op }) => op), failed: state.failed }).catch(() => {});
  }, 150);
}

export function useStaff<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => selector(state),
    () => selector(state),
  );
}
export const getState = () => state;

// ---------------------------------------------------------------- lifecycle
let started = false;
let channel: RealtimeChannel | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
// Live updates (Supabase Realtime) tell the counter when something changed, so the full
// snapshot is only reloaded then. The heartbeat is a safety net: every 5 minutes while
// live updates are connected, every 30 seconds while they are not. Reloading every 30 s
// regardless was ~75 MB a day per open counter, enough to outgrow the free plan's egress.
let realtimeLive = false;
const SAFETY_RELOAD_MS = 5 * 60_000;

/** Called after a successful sign-in: resume syncing queued work. */
export function resumeAfterSignIn() {
  set({ needsAuth: false }, false);
  void flush().then(refresh);
}

/** The cached counter state, if this device has one (for starting offline). */
export async function cachedUserId(): Promise<string | null> {
  try {
    const saved = (await idbGet(STORE_KEY)) as { base: Snapshot | null } | undefined;
    return saved?.base?.me?.user_id ?? null;
  } catch {
    return null;
  }
}

export async function startStore(userId: string) {
  if (started) return;
  started = true;
  try {
    const saved = (await idbGet(STORE_KEY)) as { base: Snapshot | null; queue: Op[]; failed?: FailedOp[] } | undefined;
    const savedUser = saved?.base?.me?.user_id;
    // Changes queued by someone else are never sent under this sign-in (the next person could be the owner,
    // whose rights would then apply). They stay on screen as refused, so the work can be redone by hand.
    const mine = (o: Op) => (o.by ?? savedUser) === userId;
    const queue = (saved?.queue ?? []).filter(mine).map((o) => ({ ...o, state: "pending" as const }));
    const others = (saved?.queue ?? []).filter((o) => !mine(o)).map((op) => ({ op, code: "op_other_user", at: Date.now() }));
    const failed = [...(saved?.failed ?? []), ...others];
    if (saved?.base && savedUser === userId) set({ base: saved.base, queue, failed });
    else if (queue.length || failed.length) set({ queue, failed });
  } catch {}
  set({ loaded: true, online: navigator.onLine }, false);
  window.addEventListener("online", onOnline);
  window.addEventListener("offline", () => set({ online: false }, false));
  heartbeat = setInterval(() => {
    if (!realtimeLive || Date.now() - (state.lastSyncAt ?? 0) > SAFETY_RELOAD_MS) void refresh();
  }, 30_000);
  document.addEventListener("visibilitychange", onVisible);
  subscribeRealtime();
  await flush();
  await refresh();
}

export async function stopStore() {
  started = false;
  window.removeEventListener("online", onOnline);
  document.removeEventListener("visibilitychange", onVisible);
  if (heartbeat) clearInterval(heartbeat);
  if (channel) await supabase().removeChannel(channel);
  channel = null;
}

export async function clearLocal() {
  await idbDel(STORE_KEY).catch(() => {});
  state = { base: null, queue: [], failed: [], online: true, syncing: false, loaded: false, lastSyncAt: null, view: null, needsAuth: false };
  listeners.forEach((l) => l());
}

/** Coming back to the tab after a while: catch up at once instead of waiting for the heartbeat. */
function onVisible() {
  if (document.visibilityState === "visible" && Date.now() - (state.lastSyncAt ?? 0) > 60_000) scheduleRefresh(200);
}

function onOnline() {
  set({ online: true }, false);
  void flush().then(refresh);
}

function subscribeRealtime() {
  const sb = supabase();
  channel = sb.channel("staff-feed");
  for (const table of ["orders", "order_items", "bookings", "bills", "room_sessions", "session_segments", "menu_items", "payments", "customers", "cash_days", "cash_outs", "customer_bundles", "staff_calls", "tills"]) {
    // 1.5 s debounce: one counter action touches several tables (order + items + bill).
    channel.on("postgres_changes", { event: "*", schema: "public", table }, () => scheduleRefresh(1500));
  }
  channel.subscribe((status) => {
    const wasLive = realtimeLive;
    realtimeLive = status === "SUBSCRIBED";
    // Reconnected after a gap: changes may have been missed while it was down.
    if (realtimeLive && !wasLive) scheduleRefresh(500);
  });
}

export function scheduleRefresh(ms = 400) {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => void refresh(), ms);
}

let refreshing = false;
export async function refresh() {
  if (refreshing) return;
  if (state.queue.some((q) => q.state === "pending")) {
    void flush();
    return;
  }
  if (!(await hasSession())) {
    set({ needsAuth: true }, false);
    return;
  }
  refreshing = true;
  const startedAt = Date.now();
  try {
    const snap = await loadSnapshot();
    // The device's clock can be wrong. Measure it against the server (halfway through the request) and
    // use the corrected time for every op and every timer, so fees don't depend on a tablet's clock.
    const serverMs = Date.parse(snap.server_time);
    if (Number.isFinite(serverMs)) clockOffset = serverMs - (startedAt + Date.now()) / 2;
    // Drop ops the server confirmed before this snapshot was taken.
    const queue = state.queue.filter((q) => q.state === "pending" || (q.sentAt ?? 0) > startedAt);
    set({ base: snap, queue, online: true, lastSyncAt: Date.now() });
    // Remember each open bill's menu and prices, for ordering offline later.
    prefetchBillMenus(snap.bills);
    void refreshMenuBook();
  } catch (e) {
    if (isNetworkError(e)) set({ online: false }, false);
    else if (errorCode(e) === "not_staff" && (await hasSession())) throw e;
    else if (isAuthError(e)) set({ needsAuth: true }, false);
  } finally {
    refreshing = false;
  }
}

// staff_snapshot3 adds shift tills and the team's names; before its migration, fall back to staff_snapshot2.
let snapFn = "staff_snapshot3";
async function loadSnapshot() {
  try {
    return await rpc<Snapshot>(snapFn);
  } catch (e) {
    if (snapFn === "staff_snapshot3" && (e as { code?: string })?.code === "PGRST202") {
      snapFn = "staff_snapshot2";
      return rpc<Snapshot>(snapFn);
    }
    throw e;
  }
}

async function hasSession() {
  try {
    const { data } = await supabase().auth.getSession();
    return !!data.session;
  } catch {
    return false;
  }
}

async function flush() {
  if (state.syncing) return;
  if (state.queue.some((q) => q.state === "pending") && !(await hasSession())) {
    set({ needsAuth: true }, false);
    return;
  }
  set({ syncing: true }, false);
  try {
    for (;;) {
      const next = state.queue.find((q) => q.state === "pending");
      if (!next) break;
      const { state: _s, sentAt: _a, ...op } = next;
      try {
        await sendOp(op);
        set({ queue: state.queue.map((q) => (q.id === next.id ? { ...q, state: "sent" as const, sentAt: Date.now() } : q)), online: true });
      } catch (e) {
        if (isAuthError(e) && errorCode(e) !== "bad_owner_credentials") {
          set({ needsAuth: true }, false);
          return;
        }
        if (isNetworkError(e)) {
          set({ online: false }, false);
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => void flush().then(refresh), 5000);
          return;
        }
        // The server refused it: drop it, tell the counter, and resync.
        set({ queue: state.queue.filter((q) => q.id !== next.id), failed: [...state.failed, { op, code: errorCode(e), at: Date.now() }] });
        reportError("sync", `Counter change rejected: ${op.type} (${errorCode(e)})`, JSON.stringify(op.payload).slice(0, 2000), state.base?.me.user_id);
      }
    }
  } finally {
    set({ syncing: false }, false);
  }
  scheduleRefresh(250);
}

export function dismissFailed(i: number) {
  set({ failed: state.failed.filter((_, idx) => idx !== i) });
}

/** Changes refused only because of a shift lock or a waiting handoff: they can be sent again once that's cleared. */
export const RETRYABLE = ["shift_locked", "till_handoff_pending"];

/** Send a refused change again, now (the server checks the lock at the change's time), if nothing blocks it now. */
export function retryFailed(i: number): boolean {
  const f = state.failed[i];
  if (!f || !RETRYABLE.includes(f.code) || lockedOut(f.op.type)) return false;
  const again: QueuedOp = { ...f.op, at: serverNow().toISOString(), by: state.base?.me.user_id, state: "pending" };
  set({ failed: state.failed.filter((_, idx) => idx !== i), queue: [...state.queue, again] });
  void flush();
  return true;
}

// Entry point is staff_op10 (shift lock, shift tills, then staff_op9's security checks). Until its migration is
// applied, fall back to staff_op9, then staff_op8. The older ones are closed once a newer one is in (42501), so a
// page that fell back switches forward again.
let opFn = "staff_op10";
async function sendOp(op: unknown) {
  try {
    return await rpc(opFn, { op });
  } catch (e) {
    const code = (e as { code?: string })?.code;
    if (opFn === "staff_op10" && code === "PGRST202") {
      opFn = "staff_op9";
      return sendOp(op);
    }
    if (opFn === "staff_op9" && code === "PGRST202") {
      opFn = "staff_op8";
      return rpc(opFn, { op });
    }
    // An older entry point that's been closed (staff_op9 since the shift lock): go back to the newest.
    if ((opFn === "staff_op8" || opFn === "staff_op9") && code === "42501") {
      opFn = "staff_op10";
      return rpc(opFn, { op });
    }
    throw e;
  }
}

// ---------------------------------------------------------------- actions
let clockOffset = 0;
/** Now, on the server's clock (falls back to the device clock until the first snapshot). */
export const serverNow = () => new Date(Date.now() + clockOffset);

export const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) => (+c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (+c / 4)))).toString(16)));

/** Someone else's shift is open: only they (or an owner) change things. Mirrors the server's lock. */
export function lockedOut(type: OpType, at: Date = serverNow()): "shift_locked" | "till_handoff_pending" | null {
  if (!state.view) return null;
  if (!SHIFT_FREE_OPS.includes(type) && shiftLockOwner(state.view, at)) return "shift_locked";
  // A handoff waits: selling stops until it's taken over. Mirrors staff_op10.
  if (HANDOFF_PAUSED_OPS.includes(type) && handoffPending(state.view, at)) return "till_handoff_pending";
  return null;
}

/** Queue an op (works offline). Returns the op id. */
export function dispatch(type: OpType, payload: Record<string, unknown>): string {
  const op: QueuedOp = { id: uuid(), type, at: serverNow().toISOString(), payload, state: "pending", by: state.base?.me.user_id };
  const locked = lockedOut(type);
  if (locked) {
    // Not queued: it would only be refused. Kept with the reason, and can be sent again once the block is gone.
    const { state: _s, ...plain } = op;
    set({ failed: [...state.failed, { op: plain, code: locked, at: Date.now() }] });
    return op.id;
  }
  set({ queue: [...state.queue, op] });
  void flush();
  return op.id;
}

/** Send an op that must reach the server now (owner override). Throws on failure. */
export async function dispatchOnline(type: OpType, payload: Record<string, unknown>, override?: { phone: string; password: string }) {
  const locked = lockedOut(type);
  if (locked) throw new Error(locked);
  if (state.queue.some((q) => q.state === "pending")) await flush();
  const op = { id: uuid(), type, at: serverNow().toISOString(), payload, override, by: state.base?.me.user_id };
  await sendOp(op);
  await refresh();
}
