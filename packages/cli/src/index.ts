#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { runCli } from "./program.js";

export { runCli, buildProgram } from "./program.js";
export { buildProxy, startProxy, type ProxyOptions } from "./proxy.js";
export type { Io } from "./context.js";

async function question(text: string, hidden: boolean): Promise<string | null> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return null;
  process.stderr.write(text);
  const output = hidden ? new Writable({ write: (_c, _e, done) => done() }) : process.stderr;
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  const gone = new AbortController();
  rl.once("SIGINT", () => gone.abort());
  try {
    return await rl.question("", { signal: gone.signal });
  } catch {
    process.stderr.write("\n");
    return process.exit(130);
  } finally {
    rl.close();
    if (hidden) process.stderr.write("\n");
  }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const called = path.basename(process.argv[1], ".js");
  process.exitCode = await runCli(process.argv.slice(2), {
    env: process.env, out: (l) => void process.stdout.write(`${l}\n`), err: (l) => void process.stderr.write(`${l}\n`), ask: (q) => question(q, false), askHidden: (q) => question(q, true),
  }, called === "index" ? undefined : called);
}
