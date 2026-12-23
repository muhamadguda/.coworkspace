"use client";

import { useEffect, useState } from "react";
import { serverNow, useStaff } from "./store";
import type { Snapshot } from "@/lib/types";
import { useI18n } from "@/lib/i18n";
import { nameOf } from "@/lib/till";

export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    const id = setInterval(() => setNow(serverNow()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** The live snapshot (server state + queued offline ops). Only call under <StaffApp>, which guarantees it exists. */
export function useSnap(): Snapshot {
  return useStaff((s) => s.view)!;
}

export const useIsOwner = () => useStaff((s) => s.view?.me.role === "owner");
export const useOnline = () => useStaff((s) => s.online);

/** A staff member's name for a "done by" stamp; "unknown" where nothing was recorded (older records). */
export function useWho() {
  const { t } = useI18n();
  const snap = useSnap();
  return (uid: string | null | undefined) => nameOf(snap, uid) || t("who.unknown");
}
