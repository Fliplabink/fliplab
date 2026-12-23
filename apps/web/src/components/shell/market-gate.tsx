"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import type { Solid } from "@/components/landing/shapes";
import { LinkButton, NotOpen, PageHeader, AuditReport } from "@/components/ui";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { getDeployment } from "@/lib/deployment";
import { isAt, navGroups } from "./nav";

const c = copy.notOpen;
const pages = navGroups.flatMap((g) => g.items).filter((i) => i.href in c.pages);
const reading: Record<string, [string, string]> = {
  "/miners": ["For miners", "/docs/miners"], "/miner": ["Guide for miners", "/docs/miners"], "/rewards": ["About rewards", "/docs/rewards"], "/stake": ["About rewards", "/docs/rewards"], "/disputes": ["About disputes", "/docs/disputes"],
};
const solids: Record<string, Solid> = { "/miners": "chip", "/miner": "chip", "/inference": "chip", "/units": "chip", "/rewards": "coin", "/stake": "tiers", "/disputes": "tiers" };

/** Before the contracts exist, every page that needs them shows the same calm state in place of empty panels. */
export function MarketGate({ children }: { children: ReactNode }) {
  const path = usePathname();
  const page = getDeployment() ? undefined : pages.find((i) => isAt(path, i.href));
  if (!page) return children;
  const [label, href] = reading[page.href] ?? [copy.landing.how.title, "/docs/how-it-works"];
  return (
    <>
      <PageHeader title={page.label} badges={<AuditReport />} />
      <NotOpen title={c.title} solid={solids[page.href]} actions={<><LinkButton href={href}>{label}</LinkButton><LinkButton href={brand.links.paper} variant="secondary">{copy.whitepaper.title}</LinkButton></>}>
        <p>{c.body}</p>
        <p>{c.pages[page.href]}</p>
      </NotOpen>
      <section aria-labelledby="meanwhile" className="mt-10">
        <h2 id="meanwhile" className="text-lg font-bold">{c.meanwhile.title}</h2>
        <ul className="mt-4 grid gap-x-5 border-t border-line lg:grid-cols-3 lg:gap-5 lg:border-t-0">
          {c.meanwhile.links.filter((l) => l.href !== href).slice(0, 3).map((l) => (
            <li key={l.href} className="group relative border-line py-4 max-lg:border-b lg:rounded-card lg:border lg:p-6 lg:transition-colors lg:hover:border-line-strong">
              <Link href={l.href} prefetch={false} className="font-bold after:absolute after:inset-0 group-hover:text-accent">{l.name}</Link>
              <p className="mt-1 text-sm text-muted">{l.body}</p>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
