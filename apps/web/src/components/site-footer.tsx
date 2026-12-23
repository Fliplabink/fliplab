import Link from "next/link";
import { Mark } from "@/components/brand/mark";
import { XLink } from "@/components/brand/x-link";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";

const outside = [["GitHub", brand.links.github]].filter(([, href]) => href) as [string, string][];
const a = copy.landing.actions;
/** The app's own menu lists every page. Here are the ones a visitor looks for. */
const groups: { title: string; items: [string, string][] }[] = [
  { title: "Use", items: [["/app", a.app], ["/miner", a.miner], ["/swap", `Buy ${brand.token.ticker}`], ["/bridge", copy.bridge.title]] },
  { title: "Read", items: [["/docs/how-it-works", copy.landing.how.title], ["/docs/trust", "Trust model"], [brand.links.paper, a.paper], [brand.links.docs, "All docs"]] },
  { title: "Check", items: [["/contracts", "Contracts"], ["/explorer", "Explorer"], ["/status", "Status"]] },
];

export function SiteFooter() {
  return (
    <footer className="border-t border-line bg-linear-to-b from-bg to-panel">
      <div className="mx-auto max-w-[90rem] px-5 py-16 sm:px-16">
        <div className="grid gap-12 lg:grid-cols-[1fr_auto]">
          <Link href="/" className="flex items-center gap-2.5 self-start justify-self-start text-xl font-bold"><Mark className="size-7" /><span>{brand.shortName}</span></Link>
          <nav aria-label="Footer" className="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-3 lg:grid-cols-[repeat(3,10rem)]">
            {groups.map((g) => (
              <div key={g.title}>
                <p className="text-[0.9375rem]">{g.title}</p>
                <ul className="mt-3 grid gap-1">{g.items.map(([href, label]) => <li key={href}><Link href={href} prefetch={false} className="inline-block py-1.5 text-[0.9375rem] text-muted hover:text-fg">{label}</Link></li>)}</ul>
              </div>
            ))}
          </nav>
        </div>
        <div className="mt-16 flex flex-wrap justify-between gap-x-10 gap-y-3 border-t border-line pt-6 text-sm text-muted">
          <p>{copy.landing.footer}</p>
          <div className="flex items-center gap-6">{outside.map(([n, h]) => <a key={h} href={h} rel="noreferrer" className="hover:text-fg">{n}</a>)}<XLink className="-my-2 max-sm:-ml-2.5 sm:-mr-2.5" /></div>
        </div>
      </div>
    </footer>
  );
}
