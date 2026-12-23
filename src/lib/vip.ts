// VIP customers: the owner marks a customer VIP. Their name shows a crown, and their bill gets an automatic
// discount at checkout: one % off time (the room fee share) and another % off food and drinks (menu lines;
// hour packs are not menu lines). Rates are shop-wide in settings; a customer can have their own.
// Mirrors public.bill_vip_off() and the checkout rule in staff_op9 exactly.
//
// No stacking: VIP and a typed discount or voucher never add up. The bigger one wins, VIP on a tie.
import { round2 } from "./billing.ts";

export type VipRates = { time_pct: number; fnb_pct: number };
export type VipOff = VipRates & { time: number; fnb: number; total: number };

type VipCustomer = { vip?: boolean | null; vip_time_pct?: number | null; vip_fnb_pct?: number | null; phone?: string | null };
type VipSettings = { vip_time_pct?: number | null; vip_fnb_pct?: number | null };

const isAccountPhone = (phone?: string | null) => !!phone && /^(station|takeaway)-/.test(phone);

/** The rates this customer gets, or null when they are not VIP (station and takeaway accounts never are). */
export function vipRates(c: VipCustomer | null | undefined, s: VipSettings | null | undefined): VipRates | null {
  if (!c?.vip || isAccountPhone(c.phone)) return null;
  return {
    time_pct: Number(c.vip_time_pct ?? s?.vip_time_pct ?? 0) || 0,
    fnb_pct: Number(c.vip_fnb_pct ?? s?.vip_fnb_pct ?? 0) || 0,
  };
}

/** What VIP takes off: time from the room fee share, food & drinks from the menu lines. */
export function vipOff(rates: VipRates | null, roomFee: number, fnbTotal: number): VipOff | null {
  if (!rates) return null;
  const time = round2((round2(roomFee) * rates.time_pct) / 100);
  const fnb = round2((round2(fnbTotal) * rates.fnb_pct) / 100);
  return { ...rates, time, fnb, total: round2(time + fnb) };
}

/** True when VIP is the discount that applies: it is worth something and at least the other one. */
export function vipWins(vip: VipOff | null, otherAmount: number) {
  return !!vip && vip.total > 0 && vip.total >= otherAmount;
}

/** Food & drinks so far: accepted or served menu lines that are not cancelled. */
export function fnbTotal(lines: { menu_item_id: string | null; qty: number; unit_price: number; voided_at?: string | null }[]) {
  return round2(lines.filter((i) => i.menu_item_id && !i.voided_at).reduce((a, i) => a + i.qty * i.unit_price, 0));
}

/** "10% time · 15% food" style summary pieces, for labels. */
export const pct = (n: number) => `${Math.round(n * 100) / 100}%`;
