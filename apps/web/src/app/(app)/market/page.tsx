import type { Metadata } from "next";
import { MarketPage } from "@/features/market/page";

export const metadata: Metadata = { title: "Agent market" };
export default function Page() {
  return <MarketPage />;
}
