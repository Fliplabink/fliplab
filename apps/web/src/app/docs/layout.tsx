import type { ReactNode } from "react";
import { DocsNav } from "@/components/docs/docs-nav";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { docGroups } from "@/lib/docs";

export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SiteHeader />
      <div className="mx-auto w-full max-w-[90rem] px-5 py-10 sm:px-16 lg:grid lg:grid-cols-[13rem_minmax(0,1fr)] lg:gap-16">
        <DocsNav groups={docGroups} />
        <main id="main" className="min-w-0">{children}</main>
      </div>
      <SiteFooter />
    </>
  );
}
