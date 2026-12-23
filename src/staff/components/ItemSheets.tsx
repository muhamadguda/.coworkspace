"use client";

import { useState } from "react";
import { useI18n } from "@/lib/i18n";
import { Button, Field, Input, Sheet } from "@/components/ui";
import { ChoicePicker, selList, selOf } from "@/components/ChoicePicker";
import { bundleOfItem } from "../derive";
import { dispatch, uuid } from "../store";
import { useSnap } from "../hooks";

/** Edit one bill line: its choices (until served, no reason needed) and its count (reason needed). */
export function ItemEditSheet({ itemId, onClose }: { itemId: string; onClose: () => void }) {
  const { t, n, lang } = useI18n();
  const snap = useSnap();
  const it = snap.order_items.find((x) => x.id === itemId);
  const order = it ? snap.orders.find((o) => o.id === it.order_id) : undefined;
  const menu = it ? snap.items.find((m) => m.id === it.menu_item_id) : undefined;
  const bundle = !!bundleOfItem(snap, itemId);
  const [qty, setQty] = useState(String(it?.qty ?? 1));
  const [reason, setReason] = useState("");
  const [sel, setSel] = useState<Record<string, string>>(() => selOf(it?.options ?? []));
  if (!it || !order) return null;
  const canChoose = !!menu?.options.length && (order.status === "new" || order.status === "accepted");
  const choicesChanged = canChoose && JSON.stringify(selList(menu!.options, sel)) !== JSON.stringify(selList(menu!.options, selOf(it.options)));
  const q = Number(qty);
  const qtyChanged = !bundle && q !== it.qty;
  const qtyOk = q >= 1 && q <= 50;
  const ok = (choicesChanged || qtyChanged) && (!qtyChanged || (qtyOk && !!reason.trim()));

  function save() {
    const cur = snap.order_items.find((x) => x.id === itemId);
    if (!cur || cur.voided_at) return onClose();
    if (choicesChanged) dispatch("edit_options", { item_id: itemId, options: selList(menu!.options, sel) });
    if (qtyChanged) dispatch("edit_item", { item_id: itemId, qty: q, reason: reason.trim() });
    onClose();
  }

  return (
    <Sheet open onClose={onClose} title={t("bl.editItem")} footer={<Button variant="primary" disabled={!ok} onClick={save}>{t("common.save")}</Button>}>
      <p className="font-semibold">{lang === "ar" ? it.name_ar : it.name_en}</p>
      {canChoose ? <ChoicePicker groups={menu!.options} sel={sel} onChange={setSel} n={n} /> : it.options.length ? <p className="text-sm text-muted">{t("bl.choicesLocked")}</p> : null}
      {bundle ? <p className="text-sm text-muted">{t("bu.fixedQty")}</p> : (
        <Field label={t("common.qty")}>
          <Input id="edit-qty" numeric inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value.replace(/\D/g, "").slice(0, 2))} />
        </Field>
      )}
      {qtyChanged ? (
        <Field label={t("d.reason")}>
          <Input id="edit-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
        </Field>
      ) : null}
    </Sheet>
  );
}

/** Cancel all or part of a bill line (1 of 3 teas), always with a reason. */
export function ItemCancelSheet({ itemId, onClose }: { itemId: string; onClose: () => void }) {
  const { t, lang } = useI18n();
  const snap = useSnap();
  const it = snap.order_items.find((x) => x.id === itemId);
  const bundle = !!bundleOfItem(snap, itemId);
  const [cut, setCut] = useState(1);
  const [reason, setReason] = useState("");
  if (!it) return null;
  const all = bundle || it.qty <= 1;
  const n = all ? it.qty : cut;
  const label = all ? t("bl.cancelItemTitle") : t("bl.cancelSome", { n, of: it.qty });

  function go() {
    const cur = snap.order_items.find((x) => x.id === itemId);
    // One cancel per press: a second tap, or a line already gone, sends nothing.
    if (cur && !cur.voided_at) {
      if (n >= cur.qty) dispatch("edit_item", { item_id: cur.id, qty: 0, reason: reason.trim() });
      else dispatch("cancel_part", { item_id: cur.id, qty: n, reason: reason.trim(), void_id: uuid() });
    }
    onClose();
  }

  return (
    <Sheet open onClose={onClose} title={t("bl.cancelItemTitle")} footer={<Button variant="danger" disabled={!reason.trim()} onClick={go}>{label}</Button>}>
      <p className="font-semibold"><span className="num">{it.qty}×</span> {lang === "ar" ? it.name_ar : it.name_en}</p>
      {!all ? (
        <Field label={t("bl.howMany")}>
          <div className="flex items-center gap-2" dir="ltr">
            <Button size="sm" onClick={() => setCut((c) => Math.max(1, c - 1))}>−</Button>
            <span id="cancel-qty" className="num w-8 text-center font-bold">{cut}</span>
            <Button size="sm" onClick={() => setCut((c) => Math.min(it.qty, c + 1))}>+</Button>
            <Button size="sm" variant="ghost" onClick={() => setCut(it.qty)}>{t("bl.all")}</Button>
          </div>
        </Field>
      ) : null}
      <Field label={t("o.cancelReason")}>
        <Input id="void-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
      </Field>
    </Sheet>
  );
}
