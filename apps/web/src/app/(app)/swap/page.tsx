import type { Metadata } from "next";
import { brand } from "@/config/brand";
import { SwapPage } from "@/features/swap/page";

export const metadata: Metadata = { title: `Buy or sell ${brand.token.ticker}` };
export default function Page() {
  return <SwapPage />;
}
