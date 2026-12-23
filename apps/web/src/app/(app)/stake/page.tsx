import type { Metadata } from "next";
import { StakePage } from "@/features/stake/page";

export const metadata: Metadata = { title: "Stake" };
export default function Page() {
  return <StakePage />;
}
