// Cairo wall-clock helpers. The shop and its bookings live on Cairo time, wherever the device is.

const parts = (ms: number) => {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "Africa/Cairo", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(new Date(ms));
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return { y: Number(g("year")), m: Number(g("month")), d: Number(g("day")), hh: Number(g("hour")), mm: Number(g("minute")), wd: g("weekday") };
};

/** ISO time for a Cairo date ("YYYY-MM-DD") and clock ("HH:MM"). */
export function cairoToIso(date: string, time: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const off = (ms: number) => {
    const q = parts(ms);
    return (Date.UTC(q.y, q.m - 1, q.d, q.hh, q.mm) - ms) / 60000;
  };
  return new Date(guess - off(guess) * 60000).toISOString();
}

/** Cairo's date, some days from now ("YYYY-MM-DD"). */
export function cairoDay(offsetDays = 0, now = new Date()): string {
  const q = parts(now.getTime() + offsetDays * 86400000);
  return `${q.y}-${String(q.m).padStart(2, "0")}-${String(q.d).padStart(2, "0")}`;
}

/** Day of the week in Cairo now: 0 Sunday … 6 Saturday. */
export function cairoWeekday(now = new Date()): number {
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts(now.getTime()).wd);
}

/** Is a booking inside the shop's hours? Same rule as booking_in_hours() in the database. */
export function inShopHours(startIso: string, minutes: number, open?: string | null, close?: string | null): boolean {
  if (!open || !close || open.slice(0, 5) === close.slice(0, 5)) return true;
  const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  const o = toMin(open);
  let c = toMin(close);
  if (c <= o) c += 1440;
  const q = parts(new Date(startIso).getTime());
  const st = q.hh * 60 + q.mm;
  const en = st + Math.max(0, minutes);
  // Today's opening, or last night's that runs past midnight.
  return (st >= o && en <= c) || (st + 1440 >= o && en + 1440 <= c);
}
