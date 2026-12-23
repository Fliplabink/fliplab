import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { FaucetPanel } from "@/components/faucet/faucet-panel";
import { PageHeader, AuditReport } from "@/components/ui";
import { copy } from "@/config/copy";
import { isTestnet } from "@/lib/chain";

export const metadata: Metadata = { title: copy.faucet.title, robots: { index: false } };
/** Test networks only. Other builds answer 404 and do not contain the form. */
export default function Page() {
  if (!isTestnet) notFound();
  return <><PageHeader title={copy.faucet.title} badges={<AuditReport />} description={copy.faucet.body} /><FaucetPanel /></>;
}
