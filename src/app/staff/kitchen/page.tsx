import type { Metadata } from "next";
import { StaffApp } from "@/staff/StaffApp";

// Kitchen / bar screen. Same staff sign-in as the counter; open it on a screen in the kitchen.
export const metadata: Metadata = { title: "Kitchen", robots: { index: false, follow: false }, manifest: "/staff.webmanifest" };

export default function KitchenPage() {
  return <StaffApp kitchen />;
}
