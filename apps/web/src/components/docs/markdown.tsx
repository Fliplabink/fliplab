import Link from "next/link";
import type { ReactNode } from "react";
import { blocks, plain, spans, type Block, type Span } from "@/lib/markdown";

/** Shows a page from src/content. Nothing is injected as HTML, so raw tags in the source show up as text. */
const inline = (text: string | Span[]): ReactNode[] =>
  (typeof text === "string" ? spans(text) : text).map((s, i) => {
    if (s.kind === "text") return s.text;
    if (s.kind === "code") return <code key={i} className="rounded border border-line bg-panel px-1.5 py-0.5 text-[0.88em]">{s.text}</code>;
    if (s.kind === "bold") return <strong key={i}>{inline(s.spans)}</strong>;
    const cls = "text-accent underline decoration-accent/40 underline-offset-4 hover:text-fg";
    if (s.href.startsWith("/files/")) return <a key={i} href={s.href} download className={cls}>{s.text}</a>;
    return s.href.startsWith("https:") ? <a key={i} href={s.href} rel="noreferrer" className={cls}>{s.text}</a> : <Link key={i} href={s.href} className={cls}>{s.text}</Link>;
  });

function show(b: Block, key: number): ReactNode {
  switch (b.kind) {
    case "code":
      return <pre key={key} tabIndex={0} className="my-6 overflow-x-auto border border-line bg-panel p-4 text-sm leading-relaxed"><code>{b.text}</code></pre>;
    case "heading":
      return b.level === 3
        ? <h3 key={key} id={b.id} className="mt-8 mb-2 text-lg font-bold">{inline(b.text)}</h3>
        : <h2 key={key} id={b.id} className="mt-14 mb-4 text-2xl font-bold">{inline(b.text)}</h2>;
    case "quote":
      return <p key={key} className="my-6 border border-line-strong bg-panel p-4 text-sm">{inline(b.text)}</p>;
    case "table":
      return (
        <div key={key} className="scroll-hint my-6 overflow-x-auto" tabIndex={0} role="region" aria-label={`Table: ${b.head.filter(Boolean).map(plain).join(", ")}`}>
          <table className={`w-full border-collapse text-left text-sm ${b.head.length > 2 ? "min-w-xl" : ""}`}>
            <thead><tr>{b.head.map((c, n) => (c ? <th key={n} scope="col" className="border-b border-line-strong py-2 pr-6 font-normal text-muted">{inline(c)}</th> : <td key={n} className="border-b border-line-strong" />))}</tr></thead>
            <tbody>{b.rows.map((r, n) => <tr key={n} className="border-b border-line">{r.map((c, k) => <td key={k} className="py-3 pr-6 align-top [overflow-wrap:normal]">{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>
      );
    case "list": {
      const List = b.ordered ? "ol" : "ul";
      return <List key={key} className={`my-4 grid gap-2 pl-6 text-fg/85 ${b.ordered ? "list-decimal" : "list-disc"} marker:text-accent`}>{b.items.map((t, n) => <li key={n} className="pl-1">{inline(t)}</li>)}</List>;
    }
    case "text":
      return <p key={key} className="my-4 text-fg/85">{inline(b.text)}</p>;
  }
}

export function Markdown({ source }: { source: string }) {
  return <>{blocks(source).map(show)}</>;
}
