import type { Metadata } from "next";
import { Explorer } from "@/components/explorer/explorer";
import { PageHeader } from "@/components/ui";

export const metadata: Metadata = { title: "Explorer", description: "Sessions, proofs, audits, slashes and rewards, read from contract events." };
export default function Page() {
  return <><PageHeader title="Explorer" description="Everything here is read from contract events. Prompts and answers are never on-chain." /><Explorer /></>;
}
