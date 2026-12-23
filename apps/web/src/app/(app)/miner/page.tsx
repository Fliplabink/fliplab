import type { Metadata } from "next";
import { MinerConsolePage } from "@/features/miner/console";

export const metadata: Metadata = { title: "Miner console" };
export default function Page() {
  return <MinerConsolePage />;
}
