"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useErrorText, useI18n } from "@/lib/i18n";
import { errorCode, isNetworkError, rpc } from "@/lib/supabase";
import { isValidPhone, normalizePhone } from "@/lib/phone";
import { round2 } from "@/lib/billing";
import type { CartLine, Catalog, ChosenOption, MenuItem, OrderStatus } from "@/lib/types";
import { Button, Card, Empty, Field, Input, Pill, SearchInput, Sheet, Textarea, Toggle, VipCrown, cx, useToast } from "@/components/ui";
import { SEARCH_MIN, matchesSearch } from "@/lib/search";
import { addMyOrder, getFavorites, getIdentity, getLastOrder, getMyOrders, setIdentity, setLastOrder, setQrPlace, toggleFavorite, subscribeSaved, type QrPlace } from "./local";
import { NotifyButton } from "@/components/NotifyButton";
import { Assistant, markVoiceSent } from "./Assistant";

const NO_FAVS: string[] = [];

type Mine = { exclusive?: boolean; vip?: { time_pct: number; fnb_pct: number } | null; station: { id: string; name: string } | null; menus: { id: string; name_ar: string; name_en: string; item_ids: string[] }[]; items: MenuItem[] };

export function MenuView({ catalog: publicCatalog, place, onRefresh }: { catalog: Catalog; place: QrPlace | null; onRefresh: () => void }) {
  const { t, n, money } = useI18n();
  const [mine, setMine] = useState<Mine | null>(null);
  const [rawCart, setCart] = useState<CartLine[]>([]);
  const [picking, setPicking] = useState<MenuItem | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const [activeCat, setActiveCat] = useState<string | null>(null);
  const [sent, setSent] = useState<{ code: string | null; orderId: string } | null>(null);
  const [ordersTick, setOrdersTick] = useState(0);
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});
  const favs = useSyncExternalStore(subscribeSaved, getFavorites, () => NO_FAVS);
  const last = useSyncExternalStore(subscribeSaved, getLastOrder, () => null);

  // Custom menus: for this place (the QR scanned) and, with a known phone + code, this person and their station.
  const token = place?.token ?? null;
  useEffect(() => {
    const me = getIdentity();
    if (!token && (!me.phone || !me.code)) return;
    let alive = true;
    rpc<Mine>("customer_menus2", { p_phone: me.phone || "", p_code: me.code || "", p_token: token })
      .then((r) => alive && setMine(r))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [ordersTick, token]);
  // Custom-menu items carry the price this person pays; someone with their own custom menu sees only that.
  const exclusive = !!mine?.exclusive;
  const catalog = useMemo<Catalog>(() => {
    const own = mine?.items ?? [];
    if (!own.length) return publicCatalog;
    const pub = exclusive ? [] : publicCatalog.items.map((p) => own.find((i) => i.id === p.id) ?? p);
    return { ...publicCatalog, items: [...pub, ...own.filter((i) => !pub.some((p) => p.id === i.id))] };
  }, [publicCatalog, mine, exclusive]);

  const itemsByCat = useMemo(() => {
    const m = new Map<string, MenuItem[]>();
    if (exclusive) return m;
    for (const p of publicCatalog.items) {
      const it = catalog.items.find((i) => i.id === p.id) ?? p;
      m.set(it.category_id, [...(m.get(it.category_id) ?? []), it]);
    }
    return m;
  }, [publicCatalog.items, catalog.items, exclusive]);
  const [q, setQ] = useState("");
  const searching = !!q.trim();
  const hit = (i: MenuItem) => matchesSearch(q, i.name_ar, i.name_en, i.desc_ar, i.desc_en);
  const allCats = catalog.categories.filter((c) => itemsByCat.get(c.id)?.length);
  const catItems = (id: string) => {
    const c = allCats.find((x) => x.id === id);
    const list = itemsByCat.get(id) ?? [];
    return !searching || (c && matchesSearch(q, c.name_ar, c.name_en)) ? list : list.filter(hit);
  };
  const cats = searching ? allCats.filter((c) => catItems(c.id).length) : allCats;
  const showSearch = catalog.items.length > SEARCH_MIN;
  // Items that sold out while sitting in the cart drop out automatically.
  const cart = rawCart.filter((l) => catalog.items.find((i) => i.id === l.menu_item_id)?.available);
  const priceOf = (id: string) => catalog.items.find((i) => i.id === id)?.price ?? 0;
  const cartCount = cart.reduce((a, l) => a + l.qty, 0);
  const cartTotal = round2(cart.reduce((a, l) => a + l.qty * priceOf(l.menu_item_id), 0));


  function add(item: MenuItem, options: ChosenOption[], note: string) {
    const key = `${item.id}|${options.map((o) => o.choice_id).join(",")}|${note}`;
    setCart((c) => {
      const ex = c.find((l) => l.key === key);
      if (ex) return c.map((l) => (l.key === key ? { ...l, qty: Math.min(50, l.qty + 1) } : l));
      return [...c, { key, menu_item_id: item.id, qty: 1, options, note }];
    });
  }

  function onAddClick(item: MenuItem) {
    if (item.options.length) setPicking(item);
    else add(item, [], "");
  }

  // Order again: the last order's lines that are still on this menu and available.
  const againLines = (last?.lines ?? []).filter((l) => catalog.items.find((i) => i.id === l.menu_item_id)?.available);
  function orderAgain() {
    setCart((c) => {
      const next = c.slice();
      for (const l of againLines) {
        const ex = next.find((x) => x.key === l.key);
        if (ex) ex.qty = Math.min(50, ex.qty + l.qty);
        else next.push({ ...l });
      }
      return next;
    });
    setReviewing(true);
  }
  const favItems = favs.map((id) => catalog.items.find((i) => i.id === id)).filter(Boolean) as MenuItem[];
  const card = (it: MenuItem) => (
    <ItemCard key={it.id} item={it} onAdd={() => onAddClick(it)} inCart={cart.filter((l) => l.menu_item_id === it.id).reduce((a, l) => a + l.qty, 0)} fav={favs.includes(it.id)} onFav={() => toggleFavorite(it.id)} />
  );

  return (
    <div className="grid gap-6 pb-44">
      {!place ? <p className="text-sm text-muted border-s-4 border-accent ps-3">{t("c.noPlace")}</p> : <CallStaff place={place} />}

      {mine?.vip ? (
        <p className="text-sm font-semibold border-s-4 border-warn ps-3 flex flex-wrap items-center gap-2" data-vip-note>
          <VipCrown c={{ vip: true }} />
          <span>{t("vip.customerNote", { time: `${mine.vip.time_pct}%`, fnb: `${mine.vip.fnb_pct}%` })}</span>
        </p>
      ) : null}

      <MyOrders key={ordersTick} />

      {againLines.length ? (
        <Card className="p-4 grid gap-3 border-strong">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-display text-xl font-bold">{t("c.again")}</h2>
            <Button id="order-again" variant="accent" onClick={orderAgain}>{t("c.againBtn")}</Button>
          </div>
          <p className="text-sm text-muted">
            {againLines.map((l) => {
              const it = catalog.items.find((i) => i.id === l.menu_item_id)!;
              return `${l.qty}× ${n(it)}${l.options.length ? ` (${l.options.map((o) => n({ name_ar: o.choice_ar, name_en: o.choice_en })).join("، ")})` : ""}`;
            }).join(" · ")}
          </p>
        </Card>
      ) : null}

      {favItems.length && !searching ? (
        <section className="grid gap-3">
          <h2 className="font-display text-2xl font-bold">{t("c.favs")}</h2>
          <div className="grid gap-3 sm:grid-cols-2">{favItems.map(card)}</div>
        </section>
      ) : null}

      {allCats.length > 1 || showSearch ? (
        <div className="sticky top-[104px] z-20 -mx-4 px-4 py-2 bg-bg/95 backdrop-blur grid gap-2">
          {showSearch ? <SearchInput id="menu-search" value={q} onChange={setQ} placeholder={t("c.searchMenu")} /> : null}
          {allCats.length > 1 && !searching ? (
          <div className="flex gap-2 overflow-x-auto">
          {cats.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => {
                setActiveCat(c.id);
                sectionRefs.current[c.id]?.scrollIntoView({ behavior: "smooth", block: "start" });
              }}
              className={cx("h-9 px-3 shrink-0 rounded-[2px] border-2 text-sm font-semibold", activeCat === c.id ? "bg-strong text-bg border-strong" : "bg-surface border-line")}
            >
              {n(c)}
            </button>
          ))}
          </div>
          ) : null}
        </div>
      ) : null}

      {mine?.menus.map((m) => {
        const list = (m.item_ids.map((id) => catalog.items.find((i) => i.id === id)).filter(Boolean) as MenuItem[]).filter((i) => !searching || matchesSearch(q, m.name_ar, m.name_en) || hit(i));
        if (!list.length) return null;
        return (
          <section key={m.id} className="grid gap-3">
            <h2 className="font-display text-2xl font-bold flex items-center gap-2">{n(m)} <Pill tone="accent">{t("stn.forYou")}</Pill></h2>
            <div className="grid gap-3 sm:grid-cols-2">
              {list.map(card)}
            </div>
          </section>
        );
      })}

      {cats.length === 0 && !mine?.menus.length && !searching ? <Empty>{t("common.none")}</Empty> : null}
      {searching && !cats.length && !mine?.menus.some((m) => matchesSearch(q, m.name_ar, m.name_en) || m.item_ids.some((id) => { const i = catalog.items.find((x) => x.id === id); return !!i && hit(i); })) ? <Empty>{t("common.noMatch", { q: q.trim() })}</Empty> : null}

      {cats.map((c) => (
        <section key={c.id} ref={(el) => { sectionRefs.current[c.id] = el; }} className="grid gap-3 scroll-mt-40">
          <h2 className="font-display text-2xl font-bold">{n(c)}</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {catItems(c.id).map(card)}
          </div>
        </section>
      ))}

      <Assistant
        catalog={catalog}
        token={token}
        cartCount={cartCount}
        cartBar={
          cartCount > 0 ? (
            <div className="mx-auto max-w-3xl flex items-center justify-between gap-3 py-3" style={{ paddingInline: "max(16px, env(safe-area-inset-left, 0px))" }}>
              <div className="grid">
                <span className="text-sm text-muted">{t("c.cartCount", { n: cartCount })}</span>
                <span className="num font-bold text-lg">{money(cartTotal)}</span>
              </div>
              <Button variant="accent" size="lg" onClick={() => setReviewing(true)}>
                {t("c.reviewOrder")}
              </Button>
            </div>
          ) : null
        }
        onPick={(it) => setPicking(it)}
        onReview={() => setReviewing(true)}
        onAddLines={(lines) =>
          setCart((c) => {
            const next = c.slice();
            for (const l of lines) {
              const i = next.findIndex((x) => x.key === l.key);
              if (i >= 0) next[i] = { ...next[i], qty: Math.min(50, next[i].qty + l.qty) };
              else next.push(l);
            }
            return next;
          })
        }
        onRemoveLines={(lines) =>
          setCart((c) =>
            c
              .map((x) => {
                const l = lines.find((y) => y.key === x.key);
                return l ? { ...x, qty: x.qty - l.qty } : x;
              })
              .filter((x) => x.qty > 0),
          )
        }
      />

      <OptionSheet item={picking} onClose={() => setPicking(null)} onAdd={(opts, note) => { if (picking) add(picking, opts, note); setPicking(null); }} />

      <CheckoutSheet
        open={reviewing}
        onClose={() => setReviewing(false)}
        cart={cart}
        setCart={setCart}
        catalog={catalog}
        place={place}
        station={mine?.station ?? null}
        total={cartTotal}
        onSent={(code, orderId) => {
          markVoiceSent(orderId);
          setCart([]);
          setReviewing(false);
          setSent({ code, orderId });
          setOrdersTick((x) => x + 1);
          onRefresh();
        }}
      />

      <Sheet open={!!sent} onClose={() => setSent(null)} title={t("c.orderSent")} footer={<Button variant="primary" onClick={() => setSent(null)}>{t("common.close")}</Button>}>
        <p>{t("c.orderSentHint")}</p>
        {sent ? <NotifyButton kind="order" refId={sent.orderId} label={t("n.order")} className="justify-self-start" /> : null}
        {sent?.code ? (
          <Card className="p-4 grid gap-1 text-center border-strong">
            <span className="text-sm text-muted">{t("c.yourCodeIs")}</span>
            <span className="num text-4xl font-bold tracking-[0.3em]">{sent.code}</span>
            <span className="text-sm">{t("c.keepCode")}</span>
          </Card>
        ) : null}
      </Sheet>
    </div>
  );
}

const CALL_REASONS = ["help", "water", "bill"] as const;

/** "Call staff" from the table: rings the counter. Pressing again for the same thing doesn't ring twice. */
function CallStaff({ place }: { place: QrPlace }) {
  const { t, n } = useI18n();
  const toast = useToast();
  const errText = useErrorText();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>([]);
  const [gone, setGone] = useState(false);
  async function call(reason: (typeof CALL_REASONS)[number]) {
    setBusy(reason);
    try {
      await rpc("customer_call_staff2", { p_token: place.token, p_reason: reason, p_phone: getIdentity().phone || null });
      setRecent((m) => [...m, reason]);
      setTimeout(() => setRecent((m) => m.filter((x) => x !== reason)), 60_000);
      toast(t("call.sent"));
      setOpen(false);
    } catch (e) {
      const code = errorCode(e);
      toast(isNetworkError(e) ? t("err.network") : errText(code), "error");
      // Checked out and left: forget this table so the button goes away.
      if (code === "checked_out") {
        setQrPlace(null);
        setOpen(false);
        setGone(true);
      }
    } finally {
      setBusy(null);
    }
  }
  if (gone) return null;
  return (
    <>
      <div className="flex items-center justify-between gap-3 rounded-[2px] border-2 border-line bg-surface px-3 py-2">
        <span className="text-sm">{t("call.at", { place: n(place) })}</span>
        <Button size="sm" variant="accent" onClick={() => setOpen(true)}>
          <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9M10.3 21a1.94 1.94 0 0 0 3.4 0" /></svg>
          {t("call.button")}
        </Button>
      </div>
      <Sheet open={open} onClose={() => setOpen(false)} title={t("call.title")}>
        <p className="text-sm text-muted">{t("call.lead")}</p>
        <div className="grid gap-2">
          {CALL_REASONS.map((r) => {
            const sent = recent.includes(r);
            return (
              <Button key={r} size="lg" variant={r === "help" ? "primary" : "outline"} disabled={!!busy || sent} onClick={() => call(r)}>
                {sent ? t("call.onTheWay") : t(r === "water" ? "call.water" : r === "bill" ? "call.bill" : "call.help")}
              </Button>
            );
          })}
        </div>
      </Sheet>
    </>
  );
}

function ItemCard({ item, onAdd, inCart, fav, onFav }: { item: MenuItem; onAdd: () => void; inCart: number; fav: boolean; onFav: () => void }) {
  const { t, n, money, lang } = useI18n();
  const desc = lang === "ar" ? item.desc_ar || item.desc_en : item.desc_en || item.desc_ar;
  return (
    <Card className={cx("flex gap-3 p-3", !item.available && "opacity-60")}>
      {item.image_url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={item.image_url} alt="" className="size-20 shrink-0 object-cover rounded-[2px] border-2 border-line" loading="lazy" />
      ) : (
        <div aria-hidden className="size-20 shrink-0 rounded-[2px] tile-pattern" />
      )}
      <div className="flex-1 min-w-0 grid gap-1 content-between">
        <div className="min-w-0">
          <div className="flex items-start justify-between gap-2">
            <div className="font-semibold leading-snug">{n(item)}</div>
            <button type="button" onClick={onFav} aria-pressed={fav} aria-label={t(fav ? "c.unfav" : "c.fav")} className={cx("shrink-0 -m-1 p-1 text-lg leading-none", fav ? "text-accent" : "text-muted")}>
              {fav ? "★" : "☆"}
            </button>
          </div>
          {desc ? <div className="text-sm text-muted line-clamp-2">{desc}</div> : null}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="num font-bold">{money(item.price)}</span>
          {item.available ? (
            <Button size="sm" variant={inCart ? "primary" : "accent"} onClick={onAdd} aria-label={`${t("common.add")} ${n(item)}`}>
              {inCart ? <span className="num">{inCart}</span> : null}+
            </Button>
          ) : (
            <Pill tone="busy">{t("c.soldOut")}</Pill>
          )}
        </div>
      </div>
    </Card>
  );
}

function OptionSheet({ item, onClose, onAdd }: { item: MenuItem | null; onClose: () => void; onAdd: (o: ChosenOption[], note: string) => void }) {
  return item ? <OptionSheetBody key={item.id} item={item} onClose={onClose} onAdd={onAdd} /> : null;
}

function OptionSheetBody({ item, onClose, onAdd }: { item: MenuItem; onClose: () => void; onAdd: (o: ChosenOption[], note: string) => void }) {
  const { t, n, money } = useI18n();
  const [sel, setSel] = useState<Record<string, string>>(() => Object.fromEntries(item.options.map((g) => [g.id, g.choices[0]?.id ?? ""])));
  const [note, setNote] = useState("");
  const chosen: ChosenOption[] = item.options.flatMap((g) => {
    const c = g.choices.find((x) => x.id === sel[g.id]);
    return c ? [{ group_id: g.id, choice_id: c.id, group_ar: g.name_ar, group_en: g.name_en, choice_ar: c.name_ar, choice_en: c.name_en }] : [];
  });
  return (
    <Sheet
      open
      onClose={onClose}
      title={n(item)}
      footer={
        <Button variant="accent" size="lg" className="w-full" onClick={() => onAdd(chosen, note.trim())}>
          {t("c.addToOrder")} · <span className="num">{money(item.price)}</span>
        </Button>
      }
    >
      {item.options.map((g) => (
        <fieldset key={g.id} className="grid gap-2">
          <legend className="font-semibold mb-2">{t("c.chooseOption", { group: n(g) })}</legend>
          <div className="flex flex-wrap gap-2">
            {g.choices.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setSel((s) => ({ ...s, [g.id]: c.id }))}
                aria-pressed={sel[g.id] === c.id}
                className={cx("h-11 px-4 rounded-[2px] border-2 font-semibold", sel[g.id] === c.id ? "bg-strong text-bg border-strong" : "bg-surface border-line")}
              >
                {n(c)}
              </button>
            ))}
          </div>
        </fieldset>
      ))}
      <Field label={t("c.itemNote")}>
        <Input id="item-note" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder={t("common.optional")} />
      </Field>
    </Sheet>
  );
}

type CheckoutProps = {
  open: boolean; onClose: () => void; cart: CartLine[]; setCart: (f: (c: CartLine[]) => CartLine[]) => void; catalog: Catalog; place: QrPlace | null; station: { id: string; name: string } | null; total: number; onSent: (code: string | null, orderId: string) => void;
};

function CheckoutSheet(props: CheckoutProps) {
  return props.open ? <CheckoutSheetBody {...props} /> : null;
}

function CheckoutSheetBody({ open, onClose, cart, setCart, catalog, place, station, total, onSent }: CheckoutProps) {
  const { t, n, money, lang } = useI18n();
  const errText = useErrorText();
  const toast = useToast();
  const [me] = useState(getIdentity);
  // A phone that already has an account needs its code too, so nobody can order on someone else's tab.
  const [askCode, setAskCode] = useState(!!me.code);
  const [phone, setPhone] = useState(me.phone);
  const [code, setCode] = useState(me.code);
  const [name, setName] = useState(me.name);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orderId] = useState(() => crypto.randomUUID());
  const [toStation, setToStation] = useState(!!station);

  const withCode = toStation || askCode;
  // The station always needs the code. Otherwise a blank code is fine: a new phone gets one, a known phone is asked for it.
  const codeOk = /^\d{6}$/.test(code.trim()) || (!toStation && code.trim() === "");
  const valid = cart.length > 0 && isValidPhone(phone) && (!withCode || codeOk);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const res = await rpc<{ order_id: string; customer_code: string | null; name: string | null }>("customer_place_order2", {
        p_order_id: orderId,
        p_token: place?.token ?? null,
        p_phone: normalizePhone(phone),
        p_code: withCode && code.trim() ? code.trim() : null,
        p_name: name.trim(),
        p_items: cart.map((l) => ({ menu_item_id: l.menu_item_id, qty: l.qty, options: l.options.map((o) => ({ group_id: o.group_id, choice_id: o.choice_id })), note: l.note })),
        p_note: note.trim(),
        p_to_station: toStation,
      });
      const prev = getIdentity();
      setIdentity({
        phone: normalizePhone(phone),
        code: res.customer_code ?? (withCode && code.trim() ? code.trim() : prev.phone === normalizePhone(phone) ? prev.code : ""),
        name: name.trim() || res.name || prev.name,
      });
      addMyOrder(res.order_id);
      setLastOrder(cart);
      onSent(res.customer_code, res.order_id);
    } catch (e) {
      const c = isNetworkError(e) ? "network" : errorCode(e);
      setError(errText(c));
      if (c === "code_required") setAskCode(true);
      if (c === "item_sold_out") onClose();
      toast(errText(c), "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={t("c.yourOrder")}
      footer={
        <Button variant="accent" size="lg" className="w-full" disabled={!valid} busy={busy} onClick={submit}>
          {busy ? t("c.sending") : t("c.sendOrder")} · <span className="num">{money(total)}</span>
        </Button>
      }
    >
      {cart.length === 0 ? <Empty>{t("c.emptyCart")}</Empty> : null}
      <ul className="grid gap-2">
        {cart.map((l) => {
          const it = catalog.items.find((i) => i.id === l.menu_item_id);
          if (!it) return null;
          return (
            <li key={l.key} className="flex items-center gap-3 border-b-2 border-line pb-2">
              <div className="flex-1 min-w-0">
                <div className="font-semibold">{n(it)}</div>
                {l.options.length || l.note ? (
                  <div className="text-sm text-muted">{[...l.options.map((o) => (lang === "ar" ? o.choice_ar : o.choice_en)), l.note].filter(Boolean).join(" · ")}</div>
                ) : null}
                <div className="num text-sm">{money(it.price * l.qty)}</div>
              </div>
              <div className="flex items-center gap-1" dir="ltr">
                <Button size="sm" aria-label="−" onClick={() => setCart((c) => c.flatMap((x) => (x.key === l.key ? (x.qty > 1 ? [{ ...x, qty: x.qty - 1 }] : []) : [x])))}>
                  −
                </Button>
                <span className="num w-7 text-center font-bold">{l.qty}</span>
                <Button size="sm" aria-label="+" onClick={() => setCart((c) => c.map((x) => (x.key === l.key ? { ...x, qty: Math.min(50, x.qty + 1) } : x)))}>
                  +
                </Button>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="text-sm font-semibold">{place ? t("c.orderingFrom", { place: n(place) }) : t("c.pickupCounter")}</div>

      <fieldset className="grid gap-3">
        <legend className="font-display text-lg font-bold mb-1">{t("c.whoAreYou")}</legend>
        {station ? <Toggle checked={toStation} onChange={setToStation} label={t("stn.chargeStation", { name: station.name })} /> : null}
        {toStation ? <p className="text-sm text-muted">{t("stn.needCode")}</p> : null}
        <Field label={t("common.phone")}>
          <Input id="order-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} autoComplete="tel" placeholder="01xxxxxxxxx" />
        </Field>
        {withCode ? (
          <Field label={t("common.code")}>
            <Input id="order-code" numeric inputMode="numeric" value={code} maxLength={6} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoComplete="off" />
          </Field>
        ) : (
          <button type="button" className="text-sm font-semibold underline justify-self-start" onClick={() => setAskCode(true)}>
            {t("c.useCode")}
          </button>
        )}
        <Field label={t("common.nameOptional")}>
          <Input id="order-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoComplete="name" />
        </Field>
        <Field label={t("common.noteOptional")}>
          <Textarea id="order-note" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} rows={2} />
        </Field>
      </fieldset>
      {error ? <p className="text-busy font-semibold">{error}</p> : null}
    </Sheet>
  );
}

function MyOrders() {
  const { t } = useI18n();
  const [statuses, setStatuses] = useState<{ id: string; status: OrderStatus }[]>([]);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      const mine = getMyOrders();
      if (!mine.length) return setStatuses([]);
      try {
        const res = await rpc<{ id: string; status: OrderStatus }[]>("customer_order_status", { p_ids: mine.map((m) => m.id) });
        if (alive) setStatuses(mine.map((m) => res.find((r) => r.id === m.id)).filter(Boolean) as { id: string; status: OrderStatus }[]);
      } catch {}
    };
    void tick();
    const id = setInterval(tick, 8000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);
  const visible = statuses.filter((s) => s.status === "new" || s.status === "accepted" || s.status === "rejected");
  if (!visible.length) return null;
  const tone = (s: OrderStatus) => (s === "new" ? "warn" : s === "accepted" ? "accent" : s === "served" ? "free" : "busy") as "warn" | "accent" | "free" | "busy";
  return (
    <Card className="p-3 grid gap-2 border-strong">
      <div className="font-semibold">{t("c.myOrders")}</div>
      <ul className="grid gap-1.5">
        {visible.map((s, i) => (
          <li key={s.id} className="flex items-center justify-between gap-2 text-sm">
            <span className="num text-muted">#{visible.length - i}</span>
            <Pill tone={tone(s.status)}>{t(`c.status.${s.status}` as const)}</Pill>
          </li>
        ))}
      </ul>
    </Card>
  );
}
