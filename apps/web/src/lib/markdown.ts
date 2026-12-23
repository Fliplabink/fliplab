/**
 * Reads the small Markdown subset of the docs and the whitepaper into plain data: headings, paragraphs, lists, tables,
 * code, quotes, bold, inline code, links. components/docs/markdown.tsx shows it as a page, scripts/whitepaper-pdf.mjs as a PDF.
 */
export type Span = { kind: "text"; text: string } | { kind: "code"; text: string } | { kind: "bold"; spans: Span[] } | { kind: "link"; href: string; text: string };
export type Block =
  | { kind: "code" | "quote" | "text"; text: string }
  | { kind: "heading"; level: 2 | 3; id: string; text: string }
  | { kind: "table"; head: string[]; rows: string[][] }
  | { kind: "list"; ordered: boolean; items: string[] };

export const headingId = (text: string) => text.toLowerCase().replace(/[`*]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const plain = (t: string) => t.replace(/[`*]/g, "");

/** Links go to this site or to https addresses. Any other target is dropped and only its text is kept. */
export function spans(text: string): Span[] {
  const out: Span[] = [];
  let last = 0;
  for (const m of text.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g)) {
    if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
    const label = m[3] ?? "", href = m[4] ?? "";
    if (m[1] !== undefined) out.push({ kind: "code", text: m[1] });
    else if (m[2] !== undefined) out.push({ kind: "bold", spans: spans(m[2]) });
    else if (/^(\/(?!\/)|#|https:\/\/)/.test(href)) out.push({ kind: "link", href, text: label });
    else out.push({ kind: "text", text: label });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
const starts = /^(#{2,3} |```|> |\||- |\d+\. )/;

export function blocks(source: string): Block[] {
  const lines = source.split("\n");
  const out: Block[] = [];
  let i = 0;
  const take = (test: (l: string) => boolean) => {
    const got: string[] = [];
    while (i < lines.length && test(lines[i] ?? "")) got.push(lines[i++] ?? "");
    return got;
  };
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const heading = /^(#{2,3}) (.+)$/.exec(line);
    if (!line.trim()) i++;
    else if (line.startsWith("```")) {
      i++;
      out.push({ kind: "code", text: take((l) => !l.startsWith("```")).join("\n") });
      i++;
    } else if (heading) {
      i++;
      out.push({ kind: "heading", level: heading[1] === "##" ? 2 : 3, id: headingId(heading[2]!), text: heading[2]! });
    } else if (line.startsWith("> ")) out.push({ kind: "quote", text: take((l) => l.startsWith("> ")).map((l) => l.slice(2)).join(" ") });
    else if (line.startsWith("|")) {
      const [head = "", , ...rows] = take((l) => l.startsWith("|"));
      out.push({ kind: "table", head: cells(head), rows: rows.map(cells) });
    } else if (/^(- |\d+\. )/.test(line)) {
      const items: string[] = [];
      for (const l of take((x) => /^(- |\d+\. | {2,}\S)/.test(x))) {
        if (/^ {2,}/.test(l)) items.push(`${items.pop() ?? ""} ${l.trim()}`);
        else items.push(l.replace(/^(- |\d+\. )/, ""));
      }
      out.push({ kind: "list", ordered: /^\d/.test(line), items });
    } else {
      const text = take((l) => l.trim() !== "" && !starts.test(l)).join(" ");
      if (text) out.push({ kind: "text", text });
      else i++;
    }
  }
  return out;
}

export const headings = (source: string) => blocks(source).flatMap((b) => (b.kind === "heading" && b.level === 2 ? [{ id: b.id, text: plain(b.text) }] : []));
