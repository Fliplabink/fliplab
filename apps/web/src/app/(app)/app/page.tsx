import type { Metadata } from "next";
import { Overview } from "@/components/overview/overview";
import { LinkButton, PageHeader, AuditReport } from "@/components/ui";

export const metadata: Metadata = { title: "Overview" };
export default function Page() {
  return (
    <>
      <PageHeader title="Overview" badges={<AuditReport />} description="Your balance and work, and what the network has done." actions={<LinkButton href="/inference">Run a model</LinkButton>} />
      <Overview />
    </>
  );
}
