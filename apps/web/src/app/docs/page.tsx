import type { Metadata } from "next";
import Link from "next/link";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { docGroups, readDoc } from "@/lib/docs";

export const metadata: Metadata = { title: "Docs", description: `How ${brand.name} works, what it checks and what it does not.`, alternates: { canonical: "/docs" } };
const link = "text-fg underline underline-offset-4 hover:text-accent";
export default function DocsIndex() {
  return (
    <div className="max-w-3xl">
      <h1 className="text-4xl font-bold">Docs</h1>
      <p className="mt-4 text-muted">New here? Read <Link href="/docs/how-it-works" className={link}>How it works</Link>, then the <Link href="/docs/trust" className={link}>trust model</Link>. Our own network is described in the <Link href={brand.links.paper} className={link}>{copy.whitepaper.title.toLowerCase()}</Link>.</p>
      {docGroups.map((g) => (
        <section key={g.title} className="mt-12">
          <h2 className="mb-2 font-bold">{g.title}</h2>
          <ul>
            {g.pages.map(([slug, title]) => (
              <li key={slug} className="border-t border-line">
                <Link href={`/docs/${slug}`} className="group grid gap-1 py-4 sm:grid-cols-[12rem_1fr] sm:gap-6">
                  <span className="text-accent underline underline-offset-4 group-hover:text-fg">{title}</span>
                  <span className="text-sm text-muted">{readDoc(slug).summary}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
