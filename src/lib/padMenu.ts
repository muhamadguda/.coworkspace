import type { MenuItem } from "./types";

/** What the database says this bill's customer gets (staff_menus_for). */
export type BillMenu = { exclusive: boolean; items: { id: string; price: number }[] };

/**
 * The items staff can add to one bill, at the price that customer pays.
 * - No custom menu loaded yet (offline, or a plain customer): every active item, regular prices.
 * - A custom menu that only adds (place, event): every active item, custom prices where set.
 * - The customer's own custom menu (exclusive): only its items, unless staff ask for the full menu.
 */
export function padItems(all: MenuItem[], menu: BillMenu | null, full = false): MenuItem[] {
  const active = all.filter((i) => i.active);
  if (!menu) return active;
  const price = new Map(menu.items.map((x) => [x.id, Number(x.price)]));
  const priced = (i: MenuItem) => (price.has(i.id) ? { ...i, price: price.get(i.id)! } : i);
  if (menu.exclusive && !full) return active.filter((i) => price.has(i.id)).map(priced);
  return active.map(priced);
}
