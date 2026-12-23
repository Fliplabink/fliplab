import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export type DocSection = { path: string; title: string; heading: string; anchor: string; text: string };
export type DocHit = DocSection & { score: number };

const slug = (s: string) => s.toLowerCase().replace(/[`*_]/g, "").replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-");
const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Readable text of a markdown or MDX page: front matter, imports, component tags and comments are removed outside code. */
export function parseDoc(path: string, source: string): DocSection[] {
  let body = source.replace(/\r\n/g, "\n");
  let title = "";
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(body);
  if (front) {
    title = /^title:\s*(.+)$/m.exec(front[1]!)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2") ?? "";
    body = body.slice(front[0].length);
  }
  const sections: DocSection[] = [];
  let heading = "";
  let lines: string[] = [];
  let fence = false;
  const flush = () => {
    const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    if (text) sections.push({ path, title, heading: heading || title, anchor: heading ? slug(heading) : "", text });
    lines = [];
  };
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence) {
      const h = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
      if (h) {
        flush();
        if (h[1] === "#" && !title) title = h[2]!;
        heading = h[1] === "#" ? "" : h[2]!;
        continue;
      }
      if (/^(import|export)\s/.test(line)) continue;
      lines.push(line.replace(/\{\/\*.*?\*\/\}/g, "").replace(/<\/?[A-Z][^>]*>/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"));
      continue;
    }
    lines.push(line);
  }
  flush();
  return sections.map((s) => ({ ...s, title: title || path, heading: s.heading || title || path }));
}

/** BM25 over page sections. Small enough to build in memory at boot. */
export class DocIndex {
  private readonly terms: Map<string, number>[];
  private readonly lengths: number[];
  private readonly df = new Map<string, number>();
  private readonly average: number;
  constructor(readonly sections: DocSection[]) {
    this.terms = sections.map((s) => {
      const t = new Map<string, number>();
      // A heading match says more about a section than a match in its text.
      for (const w of [...words(s.text), ...Array(3).fill(words(s.heading)).flat(), ...words(s.title)] as string[]) t.set(w, (t.get(w) ?? 0) + 1);
      for (const w of t.keys()) this.df.set(w, (this.df.get(w) ?? 0) + 1);
      return t;
    });
    this.lengths = this.terms.map((t) => [...t.values()].reduce((a, b) => a + b, 0));
    this.average = this.lengths.reduce((a, b) => a + b, 0) / Math.max(1, this.lengths.length);
  }

  static async load(dir: string): Promise<DocIndex> {
    const files = await readdir(dir, { recursive: true, withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const sections: DocSection[] = [];
    for (const f of files.filter((x) => x.isFile() && /\.mdx?$/.test(x.name)).sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))) {
      const full = join(f.parentPath, f.name);
      const path = relative(dir, full).split(sep).join("/").replace(/\.mdx?$/, "").replace(/(^|\/)index$/, "");
      sections.push(...parseDoc(path, await readFile(full, "utf8")));
    }
    return new DocIndex(sections);
  }

  search(query: string, limit: number): DocHit[] {
    const q = [...new Set(words(query))];
    const n = this.sections.length;
    return this.sections
      .map((s, i) => {
        let score = 0;
        for (const w of q) {
          const tf = this.terms[i]!.get(w) ?? 0;
          const df = this.df.get(w) ?? 0;
          if (tf) score += Math.log(1 + (n - df + 0.5) / (df + 0.5)) * ((tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * this.lengths[i]!) / this.average)));
        }
        return { ...s, score };
      })
      .filter((h) => h.score > 0)
      .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
      .slice(0, limit);
  }
}

/** Part of the text around the first matching word. */
export function excerpt(text: string, query: string, max = 600): string {
  if (text.length <= max) return text;
  const lower = text.toLowerCase();
  const at = Math.min(...words(query).map((w) => lower.indexOf(w)).filter((i) => i >= 0), text.length);
  const start = at === text.length ? 0 : Math.max(0, at - 150);
  return `${start ? "... " : ""}${text.slice(start, start + max).trim()} ...`;
}
