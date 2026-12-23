import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "@/components/docs/markdown";
import { brand } from "@/config/brand";
import { copy } from "@/config/copy";
import { fillDoc } from "@/lib/doc-values";
import { docPages, readDoc, readWhitepaper } from "@/lib/docs";
import { headings } from "@/lib/markdown";

const t = brand.token.ticker;
const html = (s: string) => renderToStaticMarkup(<Markdown source={s} />);
describe("markdown", () => {
  it("shows raw tags as text and drops unsafe links", () => {
    expect(html("<script>alert(1)</script>")).not.toContain("<script>");
    expect(html("[x](javascript:alert(1))")).not.toContain("href");
    expect(html("[x](//evil.example)")).not.toMatch(/href="\/\/evil/);
  });
  it("renders the pieces the docs use", () => {
    const out = html("## Two words\n\nA **b** `c`\n\n- one\n- two\n\n| h |\n|---|\n| x |\n\n```\n{{x}} | y\n```");
    for (const part of ['id="two-words"', "<strong>b</strong>", "<li", "<td", "{{x}} | y"]) expect(out).toContain(part);
  });
});
describe("docs content", () => {
  const files = readdirSync("src/content/docs");
  it("has one file per menu entry", () => expect(files.map((f) => f.replace(".md", "")).sort()).toEqual(docPages.map((p) => p.slug).sort()));
  it.each(docPages.map((p) => p.slug))("%s fills in, renders and links to real pages", (slug) => {
    const d = readDoc(slug);
    expect(d.summary).not.toBe("");
    expect(d.body).not.toContain("{{");
    expect(headings(d.body).length).toBeGreaterThan(0);
    for (const [, to] of html(d.body).matchAll(/href="\/docs\/([^"#]+)/g)) expect(docPages.some((p) => p.slug === to)).toBe(true);
  });
  it.each([true, false])("fills in every page for both networks (own chain: %s)", (own) => {
    for (const f of files) expect(fillDoc(readFileSync(`src/content/docs/${f}`, "utf8"), own)).not.toMatch(/\{\{|\n{3}/);
  });
  it("says where rewards start, with the amounts of each network", () => {
    const page = (own: boolean, slug: string) => fillDoc(readFileSync(`src/content/docs/${slug}.md`, "utf8"), own);
    expect(page(false, "rewards")).toContain("No daily rewards on Robinhood Chain");
    expect(page(true, "rewards")).toContain(`creates 10,000 ${t} a day`);
    expect(page(false, "miners")).toContain(`| 10,000 ${t} |`);
    expect(page(true, "miners")).toContain(`| 1,000 ${t} |`);
  });
  it("rejects unknown values", () => expect(() => fillDoc("{{time:nope}}")).toThrow());
  it("states the required limits", () => {
    const trust = readDoc("trust").body;
    for (const s of ["starts with a few validators", "empty the bridge", "do not prove every answer", "demo miners", "New coins are created as rewards", "does not guarantee"]) expect(trust).toContain(s);
  });
  it("avoids banned claims", () => {
    const text = [...files.map((f) => readFileSync(`src/content/docs/${f}`, "utf8")), readFileSync("src/content/whitepaper.md", "utf8"), JSON.stringify(copy)].join("\n").toLowerCase();
    for (const w of ["unhackable", "military-grade", "guaranteed", "risk-free", "trustless", "fully verified", "passive income", "profit"]) expect(text).not.toContain(w);
  });
});

describe("whitepaper", () => {
  const source = readFileSync("src/content/whitepaper.md", "utf8");
  it("is the same for both networks and keeps its warnings", () => {
    expect(fillDoc(source, true)).toBe(fillDoc(source, false));
    const { summary, body } = readWhitepaper();
    expect(summary).toMatch(/^Version \d/);
    for (const s of ["has not started", "No outside audit", "What exists and what is missing", "We give no date"]) expect(body).toContain(s);
  });
  it("has a PDF made from the same text (run: pnpm --filter @infer/web whitepaper)", () => {
    const made = /%text-sha256 (\w+)\s*$/.exec(readFileSync(`public${brand.links.paperPdf}`, "latin1"))?.[1];
    expect(made).toBe(createHash("sha256").update(fillDoc(source)).digest("hex"));
  });
});
