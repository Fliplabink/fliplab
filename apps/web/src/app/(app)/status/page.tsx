import type { Metadata } from "next";
import { Status } from "@/components/status/status";
import { PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "Status", description: "Which services answer, how far the indexer is behind, and whether the reward reserve is funded." };
export default function Page() {
  return <><PageHeader title="Status" description="Checked now, not a history. If services are down, funds stay in the contracts and can still be moved on-chain." /><Status /></>;
}
