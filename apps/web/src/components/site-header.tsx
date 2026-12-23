import Link from "next/link";
import { Mark } from "@/components/brand/mark";
import { SocialLinks } from "@/components/brand/social-links";
import { LinkButton } from "@/components/ui/button";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";

const a = copy.landing.actions;
const links: [string, string][] = [[a.docs, brand.links.docs], [a.paper, brand.links.paper], [`Buy ${brand.token.ticker}`, "/swap"]];

/** Header for pages outside the dashboard. No wallet code. */
export function SiteHeader() {
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-bg/85 backdrop-blur-md">
      <div className="mx-auto grid min-h-16 max-w-[90rem] grid-cols-[1fr_auto] items-center gap-2 px-5 sm:gap-4 sm:px-16 lg:grid-cols-[1fr_auto_1fr]">
        <Link href="/" className="flex items-center gap-2 justify-self-start text-lg font-bold sm:gap-2.5 sm:text-xl"><Mark className="size-7 shrink-0" /><span className="whitespace-nowrap max-[23.4rem]:sr-only">{brand.shortName}</span></Link>
        <nav aria-label="Site" className="hidden items-center gap-3 text-[0.9375rem] lg:flex">
          {links.map(([name, href]) => <Link key={href} href={href} prefetch={false} className="rounded-full px-3 py-1.5 text-muted transition-colors hover:bg-raised hover:text-fg">{name}</Link>)}
        </nav>
        <div className="flex items-center gap-1 justify-self-end sm:gap-2">
          <SocialLinks className="max-[21.5rem]:hidden" />
          <LinkButton href="/app" prefetch={false} size="sm">{a.app}</LinkButton>
          <details className="group relative lg:hidden">
            <summary className="flex min-h-9 list-none items-center rounded-full border border-line bg-raised px-4 text-sm [&::-webkit-details-marker]:hidden">Menu</summary>
            <nav aria-label="Site menu" className="absolute top-12 right-0 w-60 rounded-xl border border-line bg-panel p-2">
              {[...links, [a.miner, "/miner"] as [string, string]].map(([name, href]) => <Link key={href} href={href} prefetch={false} className="block rounded-lg px-4 py-3 hover:bg-raised">{name}</Link>)}
            </nav>
          </details>
        </div>
      </div>
    </header>
  );
}
