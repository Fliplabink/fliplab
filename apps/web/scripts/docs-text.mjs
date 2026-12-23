// Writes the docs with names and settings filled in, for readers outside the web app (e.g. the MCP server's DOCS_DIR).
// Usage: pnpm --filter @infer/web docs:text <output folder>
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fillDoc } from "../src/lib/doc-values.ts";

const out = process.argv[2];
if (!out) throw new Error("Pass an output folder");
const from = new URL("../src/content/docs/", import.meta.url);
mkdirSync(out, { recursive: true });
for (const f of readdirSync(from).filter((n) => n.endsWith(".md"))) writeFileSync(path.join(out, f), fillDoc(readFileSync(new URL(f, from), "utf8")));
