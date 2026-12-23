// Takeaway bill: a bill with no phone number. Its customer is a hidden account row whose "phone" is
// 'takeaway-' + the first 12 hex digits of its id (set the same way by the server), so every bill,
// order, cancel and checkout rule applies to it unchanged. Its name is the optional label staff typed.

export const TAKEAWAY_PREFIX = "takeaway-";

export const takeawayPhone = (customerId: string) => TAKEAWAY_PREFIX + customerId.replace(/-/g, "").slice(0, 12).toLowerCase();

export const isTakeawayPhone = (phone?: string | null) => !!phone && phone.startsWith(TAKEAWAY_PREFIX);

export const isTakeaway = (c?: { phone?: string | null } | null) => isTakeawayPhone(c?.phone);

/**
 * What to call a customer on screen: "Takeaway" (plus its label) for a takeaway bill, otherwise the
 * name, then the phone. `word` is the translated "Takeaway".
 */
export function whoLabel(c: { name?: string | null; phone?: string | null } | null | undefined, word: string, fallback = "—") {
  if (!c) return fallback;
  if (isTakeawayPhone(c.phone)) return c.name ? `${word} · ${c.name}` : word;
  return c.name || c.phone || fallback;
}

/** The phone to show next to a name: none for a takeaway bill. */
export const shownPhone = (c?: { phone?: string | null } | null) => (c?.phone && !isTakeawayPhone(c.phone) ? c.phone : "");
