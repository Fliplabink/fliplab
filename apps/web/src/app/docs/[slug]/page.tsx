import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Contents } from "@/components/docs/contents";
import { Markdown } from "@/components/docs/markdown";
import { docPages, readDoc } from "@/lib/docs";
import { headings } from "@/lib/markdown";

type Props = { params: Promise<{ slug: string }> };
export const dynamicParams = false;
export const generateStaticParams = () => docPages.map(({ slug }) => ({ slug }));
export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const { title, summary } = readDoc(slug);
  return { title, description: summary, alternates: { canonical: `/docs/${slug}` } };
}
export default async function DocPage({ params }: Props) {
  const { slug } = await params;
  const at = docPages.findIndex((p) => p.slug === slug);
  if (at < 0) notFound();
  const doc = readDoc(slug);
  const toc = headings(doc.body);
  const around = [docPages[at - 1], docPages[at + 1]];
  return (
    <div className="xl:grid xl:grid-cols-[minmax(0,46rem)_1fr] xl:gap-14">
      <article className="max-w-[46rem] min-w-0">
        <h1 className="text-4xl font-bold">{doc.title}</h1>
        <p className="mt-4 text-lg text-muted">{doc.summary}</p>
        <Markdown source={doc.body} />
        <nav aria-label="Previous and next page" className="mt-16 flex flex-wrap justify-between gap-4 border-t border-line pt-6 text-sm">
          {around.map((p, i) => p ? <Link key={p.slug} href={`/docs/${p.slug}`} className="py-1 underline underline-offset-4 hover:text-accent">{i === 0 ? "Previous: " : "Next: "}{p.title}</Link> : <span key={i} />)}
        </nav>
      </article>
      {toc.length > 1 && <Contents items={toc} className="hidden xl:block" />}
    </div>
  );
}
