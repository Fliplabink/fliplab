// Makes public/fliplab-whitepaper.pdf from src/content/whitepaper.md, the text the /whitepaper page shows.
// Run it after changing the text: pnpm --filter @infer/web whitepaper
// The last line of the file holds a hash of the text. test/docs.test.tsx fails when the two no longer match.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { chromium } from "@playwright/test";
import { brand } from "../src/config/brand.ts";
import { fillDoc } from "../src/lib/doc-values.ts";
import { blocks, headings, spans } from "../src/lib/markdown.ts";

const web = new URL("../", import.meta.url);
const base64 = (file) => readFileSync(new URL(file, web)).toString("base64");
const text = fillDoc(readFileSync(new URL("src/content/whitepaper.md", web), "utf8"));
const [, title, version, body] = /^# (.+)\n+([^\n]+)\n([\s\S]*)$/.exec(text);

const esc = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const inline = (t) => (typeof t === "string" ? spans(t) : t).map((s) =>
  s.kind === "text" ? esc(s.text) : s.kind === "code" ? `<code>${esc(s.text)}</code>` : s.kind === "bold" ? `<strong>${inline(s.spans)}</strong>` : `<a href="${esc(s.href.startsWith("/") ? brand.domain + s.href : s.href)}">${esc(s.text)}</a>`).join("");
const html = (b) => {
  if (b.kind === "heading") return `<h${b.level} id="${b.id}">${inline(b.text)}</h${b.level}>`;
  if (b.kind === "quote") return `<p class="note">${inline(b.text)}</p>`;
  if (b.kind === "code") return `<pre><code>${esc(b.text)}</code></pre>`;
  if (b.kind === "list") return `<${b.ordered ? "ol" : "ul"}>${b.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${b.ordered ? "ol" : "ul"}>`;
  if (b.kind === "table") return `<table><thead><tr>${b.head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${b.rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  return `<p>${inline(b.text)}</p>`;
};

const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(`${brand.name} Whitepaper`)}</title><style>
@font-face { font-family: UI; font-weight: 100 900; src: url(data:font/woff2;base64,${base64("src/fonts/hanken-grotesk-latin-wght-normal.woff2")}) }
@font-face { font-family: Code; font-weight: 100 900; src: url(data:font/woff2;base64,${base64("src/fonts/geist-mono-latin-wght-normal.woff2")}) }
@page { size: A4; margin: 24mm 25mm 25mm;
  @bottom-right { content: counter(page) " / " counter(pages); font: 8pt UI; color: #6b7168 } }
body { margin: 0; font: 10pt/1.6 UI; color: #1b1e1a }
header { padding-bottom: 7mm; margin-bottom: 7mm; border-bottom: .5pt solid #cfd4cb }
.brand { display: flex; align-items: center; gap: 3mm; margin: 0 0 11mm; font-size: 13pt; font-weight: 500 } .brand img { width: 10mm; border-radius: 2mm } .brand em { font-style: normal; color: #2f7d1c }
h1 { max-width: 145mm; margin: 0 0 5mm; font-size: 27pt; line-height: 1.12; font-weight: 500; letter-spacing: -.015em; text-wrap: balance }
.version { margin: 0; color: #5a6057 }
.contents { columns: 2; column-gap: 12mm; margin: 0 0 7mm; padding: 0; list-style: none; font-size: 9.5pt } .contents li { margin: 0 0 1mm; padding: 0 }
h2, h3 { break-after: avoid; line-height: 1.2; font-weight: 500 } h2 { margin: 11mm 0 3mm; font-size: 16pt; letter-spacing: -.01em } h3 { margin: 6.5mm 0 2mm; font-size: 11.5pt }
p { margin: 0 0 3mm; orphans: 3; widows: 3; text-wrap: pretty } strong { font-weight: 600; color: #10120f }
.note { margin: 0 0 7mm; padding: 4mm 5mm; border-radius: 1.6mm; background: #f1f4ee; break-inside: avoid }
ol, ul { margin: 0 0 4mm; padding-left: 6mm } li { margin: 0 0 1.6mm; padding-left: 1mm; break-inside: avoid } li::marker { color: #2f7d1c }
table { width: 100%; margin: 3mm 0 6mm; border-collapse: collapse; font-size: 9pt; line-height: 1.45; break-inside: avoid }
th, td { padding: 2.1mm 5mm 2.1mm 0; text-align: left; vertical-align: top; border-bottom: .4pt solid #d9ddd5 } th { font-weight: 500; color: #5a6057; border-bottom-color: #8d9489 }
code { font: .9em Code } a { color: inherit; text-decoration: underline; text-decoration-color: #7fb872; text-underline-offset: .15em } .contents a { text-decoration: none }
</style></head><body>
<header><p class="brand"><img alt="" src="data:image/svg+xml;base64,${base64(`public${brand.logo.icon}`)}"><span>${esc(brand.name)} <em>Whitepaper</em></span></p><h1>${esc(title)}</h1><p class="version">${esc(version)}</p></header>
${blocks(body).map((b, i) => html(b) + (i === 0 ? `<ul class="contents">${headings(body).map((h) => `<li><a href="#${h.id}">${esc(h.text)}</a></li>`).join("")}</ul>` : "")).join("\n")}
</body></html>`;

const out = new URL(`public${brand.links.paperPdf}`, web).pathname;
const browser = await chromium.launch();
try {
  const tab = await browser.newPage();
  await tab.setContent(page);
  await tab.evaluate(() => document.fonts.ready);
  await tab.pdf({ path: out, preferCSSPageSize: true, printBackground: true, tagged: true, outline: true });
} finally {
  await browser.close();
}
appendFileSync(out, `\n%text-sha256 ${createHash("sha256").update(text).digest("hex")}\n`);
console.log(out);
