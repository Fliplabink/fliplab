import type { Metadata } from "next";
import { Contents } from "@/components/docs/contents";
import { Markdown } from "@/components/docs/markdown";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { buttonClass } from "@/components/ui/button";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { readWhitepaper } from "@/lib/docs";
import { headings } from "@/lib/markdown";

export const metadata: Metadata = { title: copy.whitepaper.title, description: copy.whitepaper.description, alternates: { canonical: "/whitepaper" } };

export default function WhitepaperPage() {
  const paper = readWhitepaper();
  const toc = headings(paper.body);
  return (
    <>
      <SiteHeader />
      <main id="main" className="mx-auto w-full max-w-[90rem] px-5 py-14 sm:px-16 sm:py-20 lg:grid lg:grid-cols-[14rem_minmax(0,1fr)] lg:gap-20">
        <Contents items={toc} className="hidden lg:block" />
        <article className="max-w-[46rem] min-w-0">
          <p className="text-accent">{copy.whitepaper.title}</p>
          <h1 className="mt-4 text-4xl leading-tight font-bold sm:text-5xl">{paper.title}</h1>
          <p className="mt-5 text-muted">{paper.summary}</p>
          <a href={brand.links.paperPdf} download className={buttonClass("primary", "md", "mt-8")}>{copy.whitepaper.download}</a>
          <details className="mt-10 border border-line-strong lg:hidden">
            <summary className="px-4 py-3 text-sm font-bold">Contents</summary>
            <nav aria-label="Contents" className="px-4 pb-4"><ul>{toc.map((h) => <li key={h.id}><a href={`#${h.id}`} className="block py-2 text-sm text-muted hover:text-fg">{h.text}</a></li>)}</ul></nav>
          </details>
          <div className="mt-10"><Markdown source={paper.body} /></div>
        </article>
      </main>
      <SiteFooter />
    </>
  );
}
