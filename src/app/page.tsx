import type { Metadata } from "next";
import { Cairo } from "next/font/google";
import { Landing } from "@/landing/Landing";
import { VENUE } from "@/landing/config";
import { dotQrSvg } from "@/lib/dotqr";

// Structured data so search engines and Maps can show the place, phone and map link.
const jsonLd = {
  "@context": "https://schema.org",
  "@type": "LocalBusiness",
  additionalType: ["https://schema.org/CafeOrCoffeeShop"],
  name: "dots",
  alternateName: "dots co-working space",
  description: "Co-working space and café: quiet tables to study, spaces by the hour for work, lectures and meetings, movie nights, and a corner to draw and paint.",
  url: "https://www.dotswork.space",
  image: "https://www.dotswork.space/opengraph-image",
  logo: "https://www.dotswork.space/icons/icon-512.png",
  telephone: VENUE.phone,
  hasMap: VENUE.mapUrl,
  priceRange: "EGP",
  currenciesAccepted: "EGP",
  address: { "@type": "PostalAddress", addressCountry: "EG", ...(VENUE.street ? { streetAddress: VENUE.street } : {}), ...(VENUE.city ? { addressLocality: VENUE.city } : {}) },
  ...(VENUE.lat != null && VENUE.lng != null ? { geo: { "@type": "GeoCoordinates", latitude: VENUE.lat, longitude: VENUE.lng } } : {}),
  ...(VENUE.links.length ? { sameAs: VENUE.links } : {}),
  amenityFeature: ["Wi-Fi", "Spaces for work, lectures and meetings", "Shared work tables"].map((name) => ({ "@type": "LocationFeatureSpecification", name, value: true })),
  potentialAction: { "@type": "OrderAction", target: "https://www.dotswork.space/menu" },
};

export const metadata: Metadata = {
  title: { absolute: "dots · Focus. Work. Play." },
  description: "Co-working space and café: quiet tables to study, spaces by the hour for work, lectures and meetings, movie nights, and a corner to draw and paint.",
  openGraph: { title: "dots · Focus. Work. Play.", description: "Co-working space and café. Study, meet, work, teach, watch, paint.", url: "https://www.dotswork.space", siteName: "dots", type: "website" },
  alternates: { canonical: "https://www.dotswork.space" },
};

const poster = Cairo({ subsets: ["arabic", "latin"], weight: ["700", "900"], variable: "--font-poster", display: "swap" });

export default function Home() {
  return (
    <div className={poster.variable}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }} />
      <Landing menuQr={dotQrSvg("https://www.dotswork.space/menu", { fg: "#1c120c", bg: "#f3ece3", label: "Menu: dotswork.space/menu" })} />
    </div>
  );
}
