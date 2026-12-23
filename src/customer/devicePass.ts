"use client";

// Phone-only sign-in. Each browser keeps a random device id, and we add a soft fingerprint of the phone it
// runs on (screen, model, graphics, fonts, time zone). The server hands this browser a customer's code only
// when nothing points to someone else (see customer_device_pass). The code then rides along exactly as before,
// so every customer action keeps its own check on the server.

import { rpc, errorCode } from "@/lib/supabase";
import { isValidPhone, normalizePhone } from "@/lib/phone";
import { getIdentity, setIdentity } from "./local";

const DEVICE_KEY = "dot.device";

export function deviceId(): string {
  try {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id || !/^[A-Za-z0-9-]{16,64}$/.test(id)) {
      id = crypto.randomUUID();
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

let fpMemo: Promise<string | null> | null = null;

/** A hash of what stays the same on one phone across browser resets. Never sent anywhere but our own server. */
export function fingerprint(): Promise<string | null> {
  if (fpMemo) return fpMemo;
  fpMemo = (async () => {
    try {
      const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { platform?: string; mobile?: boolean } };
      let gpu = "";
      try {
        const gl = document.createElement("canvas").getContext("webgl") as WebGLRenderingContext | null;
        const ext = gl?.getExtension("WEBGL_debug_renderer_info");
        if (gl && ext) gpu = `${gl.getParameter(ext.UNMASKED_VENDOR_WEBGL)}|${gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)}`;
      } catch {}
      let ink = "";
      try {
        const c = document.createElement("canvas");
        c.width = 220;
        c.height = 30;
        const x = c.getContext("2d");
        if (x) {
          x.textBaseline = "top";
          x.font = "16px 'Arial'";
          x.fillStyle = "#173a39";
          x.fillText("dots ورك سبيس 0123", 2, 4);
          ink = c.toDataURL().slice(-64);
        }
      } catch {}
      const parts = [
        // The browser's name and platform, without version numbers, so an update doesn't change it.
        (nav.userAgent || "").replace(/[\d._]+/g, ""),
        nav.userAgentData?.platform ?? nav.platform ?? "",
        `${screen.width}x${screen.height}x${screen.colorDepth}@${window.devicePixelRatio}`,
        Intl.DateTimeFormat().resolvedOptions().timeZone,
        nav.hardwareConcurrency ?? "",
        nav.deviceMemory ?? "",
        nav.maxTouchPoints ?? "",
        gpu,
        ink,
      ].join("~");
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts));
      return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
    } catch {
      return null;
    }
  })();
  return fpMemo;
}

export type Pass = { known: false } | { known: true; code: string; name: string | null };

/** Ask the server for this number's code on this browser. Throws "code_required" when the customer must type it. */
export async function devicePass(phone: string, code?: string | null): Promise<Pass> {
  const res = await rpc<{ known: boolean; code?: string; name?: string | null }>("customer_device_pass", {
    p_phone: normalizePhone(phone),
    p_code: code && /^\d{6}$/.test(code) ? code : null,
    p_device: deviceId(),
    p_fp: await fingerprint(),
  });
  if (!res.known || !res.code) return { known: false };
  const prev = getIdentity();
  const p = normalizePhone(phone);
  setIdentity({ phone: p, code: res.code, name: prev.phone === p ? prev.name || res.name || "" : res.name || "" });
  return { known: true, code: res.code, name: res.name ?? null };
}

/**
 * The code to send with a customer action: the one typed or saved, or else one this browser may have.
 * Returns "" for a new number (no account yet). Throws code_required when a code has to be typed.
 */
export async function codeFor(phone: string, typed?: string | null): Promise<string> {
  const p = normalizePhone(phone);
  if (!isValidPhone(p)) return (typed ?? "").trim();
  const t = (typed ?? "").trim();
  if (/^\d{6}$/.test(t)) return t;
  const me = getIdentity();
  if (me.phone === p && /^\d{6}$/.test(me.code)) return me.code;
  try {
    const r = await devicePass(p);
    return r.known ? r.code : "";
  } catch (e) {
    // The database before this change: no pass, so carry on as before.
    if ((e as { code?: string } | null)?.code === "PGRST202") return t;
    throw e;
  }
}

/** After an action with a code worked, tie this browser to that customer (quietly; it's only a convenience). */
export function bindDevice(phone: string, code: string | null | undefined) {
  if (!code || !/^\d{6}$/.test(code) || !isValidPhone(phone)) return;
  void devicePass(phone, code).catch(() => {});
}

export const isCodeRequired = (e: unknown) => errorCode(e) === "code_required";
