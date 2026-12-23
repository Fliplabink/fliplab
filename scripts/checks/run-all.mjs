#!/usr/bin/env node
/**
 * Repository checks. Usage: node scripts/checks/run-all.mjs [check-name ...] [--self-test]
 * Every run first proves that each check still catches a planted violation, then scans the repository.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { demoExclusion } from "./demo.mjs";
import { loadFiles } from "./lib.mjs";
import { paramsSync } from "./params.mjs";
import { bannedWords, brandGrep, envExamples, placeholders } from "./words.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const all = [bannedWords, brandGrep, placeholders, envExamples, demoExclusion, paramsSync];
const args = process.argv.slice(2);
const names = args.filter((a) => !a.startsWith("--"));
const unknown = names.filter((n) => !all.some((c) => c.name === n));
if (unknown.length) {
  console.error(`Unknown check: ${unknown.join(", ")}. Known: ${all.map((c) => c.name).join(", ")}`);
  process.exit(2);
}
const checks = names.length ? all.filter((c) => names.includes(c.name)) : all;

async function onTree(check, tree) {
  const dir = mkdtempSync(join(tmpdir(), "checks-"));
  try {
    for (const [path, text] of Object.entries(tree)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return await check.run(loadFiles(dir), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let failed = false;
for (const c of checks) {
  for (const [i, plant] of c.plants.entries()) {
    const found = await onTree(c, plant);
    if (!found.length || found.some((f) => !f.file || !(f.line > 0))) {
      console.error(`${c.name}: self-test ${i + 1} failed, a planted violation was not reported`);
      failed = true;
    }
  }
  const wrong = await onTree(c, c.clean);
  if (wrong.length) {
    console.error(`${c.name}: self-test failed, a clean tree was reported: ${JSON.stringify(wrong)}`);
    failed = true;
  }
}
if (failed) process.exit(2);
console.log(`self-test: ${checks.length} checks catch their planted violations`);
if (args.includes("--self-test")) process.exit(0);

const files = loadFiles(root);
for (const c of checks) {
  const found = await c.run(files, root);
  console.log(`${found.length ? "FAIL" : "ok  "} ${c.name}: ${c.what}`);
  for (const f of found) console.log(`${f.file}:${f.line}: ${f.message}`);
  if (found.length) failed = true;
}
console.log(`${files.length} files scanned`);
process.exit(failed ? 1 : 0);
