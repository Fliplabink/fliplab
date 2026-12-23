import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const JSON_PATH = "packages/config/params.json";
const TS_PATH = "packages/config/src/params.ts";
const flat = (v, path = "") => (v !== null && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => flat(x, path ? `${path}.${k}` : k)) : [[path, JSON.stringify(v)]]);

function compare(root, file, params) {
  const want = new Map(flat(JSON.parse(JSON.stringify(params, (_k, v) => (typeof v === "bigint" ? v.toString() : v)))));
  if (!existsSync(join(root, file))) return [{ file, line: 1, message: "file is missing" }];
  const text = readFileSync(join(root, file), "utf8");
  const have = new Map(flat(JSON.parse(text)));
  const lineOf = (path) => {
    let line = 0;
    const lines = text.split("\n");
    for (const key of path.split(".")) {
      const i = lines.findIndex((l, n) => n >= line && l.includes(`"${key}":`));
      if (i >= 0) line = i;
    }
    return line + 1;
  };
  const out = [];
  for (const [k, v] of want) if (have.get(k) !== v) out.push({ file, line: lineOf(k), message: `${k} is ${have.get(k) ?? "missing"}, params.ts has ${v}` });
  for (const k of have.keys()) if (!want.has(k)) out.push({ file, line: lineOf(k), message: `${k} is not in params.ts` });
  return out;
}

/** The deploy script reads params.json; services read params.ts. They must hold the same values. */
export const paramsSync = {
  name: "params-sync",
  what: "params.json and params.own.json equal params.ts (run: pnpm --filter @infer/config build)",
  async run(_files, root) {
    if (!existsSync(join(root, TS_PATH))) return [];
    // Node 22 runs this file directly: it has no imports and only erasable type syntax.
    const { params, ownParams } = await import(pathToFileURL(join(root, TS_PATH)).href);
    return [...compare(root, JSON_PATH, params), ...(ownParams ? compare(root, "packages/config/params.own.json", ownParams) : [])];
  },
  plants: [
    { [TS_PATH]: "export const params = { a: { b: 2n } } as const;\nexport type P = typeof params;\n", [JSON_PATH]: '{\n  "a": {\n    "b": "3"\n  }\n}\n' },
    { [TS_PATH]: "export const params = { a: 1 };\n", [JSON_PATH]: '{\n  "a": 1,\n  "c": 1\n}\n' }, { [TS_PATH]: "export const params = { a: 1 };\n" },
  ],
  clean: { [TS_PATH]: "export const params = { a: { b: 2n }, c: [1] };\n", [JSON_PATH]: '{ "a": { "b": "2" }, "c": [1] }\n' },
};
