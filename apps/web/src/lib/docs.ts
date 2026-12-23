import { readFileSync } from "node:fs";
import path from "node:path";
import { fillDoc } from "./doc-values";

/** Order of the docs menu. Each slug is a file in src/content/docs. */
export const docGroups = [
  { title: "Understand", pages: [["how-it-works", "How it works"], ["verification", "Verification"], ["disputes", "Disputes"], ["rewards", "Rewards"], ["trust", "Trust model"], ["scope", "Scope and limits"]] },
  { title: "Use", pages: [["agents", "For agents"], ["miners", "For miners"], ["validators", "Validators"], ["cli", "Command line"], ["sdk", "SDKs"], ["mcp", "MCP server"], ["contracts", "Contracts"]] },
] as const;
export const docPages = docGroups.flatMap((g) => g.pages.map(([slug, title]) => ({ slug: slug as string, title: title as string })));

/** A title line, a line under it, then the text. */
function read(file: string): { title: string; summary: string; body: string } {
  const text = fillDoc(readFileSync(path.join(process.cwd(), "src/content", file), "utf8"));
  const [, title = "", summary = "", body = ""] = /^# (.+)\n+([^\n]+)\n([\s\S]*)$/.exec(text) ?? [];
  if (!title) throw new Error(`${file} needs a title line and a summary line`);
  return { title, summary, body };
}
export const readDoc = (slug: string) => read(`docs/${slug}.md`);
/** The line under its title is the version and the date. scripts/whitepaper-pdf.mjs makes the PDF from the same file. */
export const readWhitepaper = () => read("whitepaper.md");
