// Places a customer order. Used by the review sheet and by the assistant's confirm card, so both
// send exactly the same thing. Only ever called from a customer's own tap.
import { rpc } from "@/lib/supabase";
import { normalizePhone } from "@/lib/phone";
import type { CartLine } from "@/lib/types";
import { addMyOrder, getIdentity, setIdentity, setLastOrder, type QrPlace } from "./local";

export type PlaceOrderInput = {
  orderId: string;
  cart: CartLine[];
  place: QrPlace | null;
  phone: string;
  /** The customer's 6-digit code, or null when none is needed. */
  code: string | null;
  name: string;
  note: string;
  toStation: boolean;
};

export async function placeOrder(p: PlaceOrderInput): Promise<{ orderId: string; customerCode: string | null }> {
  const res = await rpc<{ order_id: string; customer_code: string | null; name: string | null }>("customer_place_order2", {
    p_order_id: p.orderId,
    p_token: p.place?.token ?? null,
    p_phone: normalizePhone(p.phone),
    p_code: p.code,
    p_name: p.name.trim(),
    p_items: p.cart.map((l) => ({ menu_item_id: l.menu_item_id, qty: l.qty, options: l.options.map((o) => ({ group_id: o.group_id, choice_id: o.choice_id })), note: l.note })),
    p_note: p.note.trim(),
    p_to_station: p.toStation,
  });
  const prev = getIdentity();
  setIdentity({
    phone: normalizePhone(p.phone),
    code: res.customer_code ?? (p.code ? p.code : prev.phone === normalizePhone(p.phone) ? prev.code : ""),
    name: p.name.trim() || res.name || prev.name,
  });
  addMyOrder(res.order_id);
  setLastOrder(p.cart);
  return { orderId: res.order_id, customerCode: res.customer_code };
}
