import type { Metadata } from "next";
import { Contracts } from "@/components/contracts/contracts";
import { LinkButton, PageHeader, AuditReport } from "@/components/ui";

export const metadata: Metadata = { title: "Contracts", description: "Contract addresses and what each contract holds or decides." };
export default function Page() {
  return <><PageHeader title="Contracts" badges={<AuditReport />} description="Compare these addresses with what your wallet shows before you approve anything." actions={<LinkButton href="/docs/contracts" variant="secondary">How they fit together</LinkButton>} /><Contracts /></>;
}
