import type { Metadata } from "next";
import { MinerPage } from "@/features/miners/detail";

export const metadata: Metadata = { title: "Miner" };
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <MinerPage address={id} />;
}
