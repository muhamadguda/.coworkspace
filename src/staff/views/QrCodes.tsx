"use client";

// Printing QR codes. Print only: nothing here edits places or settings, so staff can use it too.
import { placeCard, printQrCards, wifiCard, type QrCard } from "@/lib/qrPrint";
import { useI18n } from "@/lib/i18n";
import { Button, Card, Pill, SectionTitle } from "@/components/ui";
import { useSnap } from "../hooks";

/** One-off QR prints: the general menu, booking, events, Wi-Fi and InstaPay. Each prints on its own page. */
export function PrintQrs({ staff = false }: { staff?: boolean }) {
  const { t, lang } = useI18n();
  const snap = useSnap();
  const st = snap.settings;
  const o = typeof location === "undefined" ? "https://dotcowork.space" : location.origin;
  const notSet = staff ? t("qr.setFirstOwner") : t("qr.setFirst");
  const items: { key: string; label: string; hint: string; card: QrCard | null }[] = [
    { key: "menu", label: t("qr.menu"), hint: "/menu", card: { value: `${o}/menu`, titleAr: "المنيو", titleEn: "Menu", ctaAr: "امسح واطلب", ctaEn: "Scan to order" } },
    { key: "book", label: t("qr.book"), hint: "/menu?tab=book", card: { value: `${o}/menu?tab=book`, titleAr: "احجز ورك سبيس", titleEn: "Book a workspace", ctaAr: "امسح واحجز", ctaEn: "Scan to book" } },
    { key: "events", label: t("qr.events"), hint: "/events", card: { value: `${o}/events`, titleAr: "الإيفنتات", titleEn: "Events", ctaAr: "امسح واحجز مكانك", ctaEn: "Scan to save your seat" } },
    { key: "wifi", label: t("wifi.title"), hint: st.wifi_ssid || notSet, card: st.wifi_ssid ? wifiCard(st.wifi_ssid, st.wifi_password ?? "") : null },
    { key: "instapay", label: t("pay.title"), hint: st.instapay_link || notSet, card: st.instapay_link ? { value: st.instapay_link, titleAr: "ادفع بإنستاباي", titleEn: "Pay with InstaPay", ctaAr: "امسح وحوّل", ctaEn: "Scan to pay" } : null },
  ];
  return (
    <Card className="p-4 grid gap-3">
      <SectionTitle>{t("qr.title")}</SectionTitle>
      <p className="text-sm text-muted">{staff ? t("qr.hintStaff") : t("qr.hint")}</p>
      <div className="divide-y-2 divide-line">
        {items.map((x) => (
          <div key={x.key} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="grid min-w-0">
              <span className="font-semibold">{x.label}</span>
              <span className="text-xs text-muted truncate" dir="ltr">{x.hint}</span>
            </span>
            <Button size="sm" disabled={!x.card} onClick={() => x.card && printQrCards([x.card], lang)}>{t("qr.print")}</Button>
          </div>
        ))}
      </div>
    </Card>
  );
}

/** A code for each active room, table and shared area: print one, or all of them two per A4 page. */
function StationQrs() {
  const { t, n, lang } = useI18n();
  const snap = useSnap();
  const places = snap.places.filter((p) => p.active && p.qr_token).sort((a, b) => a.kind.localeCompare(b.kind) || a.sort - b.sort);
  const card = (p: (typeof places)[number]) => placeCard({ ...p, qr_token: p.qr_token! }, location.origin);
  return (
    <Card className="p-4 grid gap-3">
      <SectionTitle action={<Button size="sm" disabled={!places.length} onClick={() => printQrCards(places.map(card), lang)}>{t("st.printQr")}</Button>}>{t("qr.stations")}</SectionTitle>
      <div className="divide-y-2 divide-line">
        {places.map((p) => (
          <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <span className="flex items-center gap-2">
              <Pill>{p.kind === "room" ? t("common.room") : p.kind === "area" ? t("ar.one") : t("common.table")}</Pill>
              <span className="font-semibold">{n(p)}</span>
            </span>
            <Button size="sm" onClick={() => printQrCards([card(p)], lang)}>{t("qr.print")}</Button>
          </div>
        ))}
      </div>
    </Card>
  );
}

/** The staff-side "QR codes" tab. */
export function QrCodesView() {
  return (
    <div className="grid gap-6">
      <StationQrs />
      <PrintQrs staff />
    </div>
  );
}
