import type { Metadata } from "next";
import { SiteHeader } from "@/components/site-header";
import { SiteFooter } from "@/components/site-footer";
import { LinkButton } from "@/components/ui/button";
import { copy } from "@/config/copy";

export const metadata: Metadata = { title: "Not found", robots: { index: false } };
export default function NotFound() {
  return (
    <>
      <SiteHeader />
      <main id="main" className="mx-auto grid min-h-[70svh] max-w-2xl content-center justify-items-center gap-6 px-5 text-center">
        <div aria-hidden className="grid grid-cols-10 gap-1.5">{Array.from({ length: 40 }, (_, i) => <i key={i} className={`size-3 rounded-full ${i === 27 ? "bg-accent" : "bg-fg/12"}`} />)}</div>
        <h1 className="text-2xl font-bold">{copy.notFound.title}</h1>
        <p className="text-muted">{copy.notFound.body}</p>
        <div className="flex flex-wrap justify-center gap-3"><LinkButton href="/">Home</LinkButton><LinkButton href="/docs" variant="secondary">Docs</LinkButton></div>
      </main>
      <SiteFooter />
    </>
  );
}
