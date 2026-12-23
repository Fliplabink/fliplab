import { at, isTest } from "./lib.mjs";

const MAINNET = String.raw`(?:\bmainnetIds\b|\bMAINNETS\b)`;
const TEST_CHAINS = ["31337", "46630", "35471", "35472"];
const REFUSE = String.raw`(?:\bthrow\b|\braise\b|process\.exit\()`;
/** First two path segments: the package a file belongs to. */
const pkg = (path) => path.split("/").slice(0, 2).join("/");
const source = (f) => /\.(ts|tsx|mjs|js|py)$/.test(f.path) && !isTest(f.path) && !f.path.startsWith("demo/");

/** A package that reads a demo switch must also refuse it on mainnet, in one statement that names both. */
function guarded(files, name) {
  const users = files.filter((f) => source(f) && new RegExp(`\\b${name}\\b`).test(f.text));
  const guard = new RegExp(`${MAINNET}[^;{}]{0,200}\\b${name}\\b[^;{}]{0,200}${REFUSE}|\\b${name}\\b[^;{}]{0,200}${MAINNET}[^;{}]{0,200}${REFUSE}`);
  const bad = [];
  for (const p of new Set(users.map((f) => pkg(f.path)))) {
    const own = users.filter((f) => pkg(f.path) === p);
    if (!own.some((f) => guard.test(f.text))) bad.push({ file: own[0].path, line: at(own[0], own[0].text.search(new RegExp(`\\b${name}\\b`))), message: `${name} is read, but ${p} never refuses it on mainnet` });
  }
  return bad;
}

function faucetGuard(files) {
  const own = files.filter((f) => f.path.startsWith("services/faucet/src/"));
  if (!own.length) return [];
  const list = own.map((f) => ({ f, m: /FAUCET_CHAINS\b[^=\n]*=\s*\[([^\]]*)\]/.exec(f.text) })).find((x) => x.m);
  if (!list) return [{ file: own[0].path, line: 1, message: "FAUCET_CHAINS is missing" }];
  const out = [];
  const ids = list.m[1].split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.length || ids.some((i) => !TEST_CHAINS.includes(i))) out.push({ file: list.f.path, line: at(list.f, list.m.index), message: "the faucet may only run on test chains" });
  // Both the configured chain and the chain the RPC reports have to be checked.
  for (const [re, message] of [[/assertFaucetChain\(\s*(?:env\.chain\.id|Number\(raw\.CHAIN_ID\))/, "configured chain is not checked"], [/assertFaucetChain\(\s*await [\w.]*chainId\(\)/, "chain reported by the RPC is not checked"]])
    if (!own.some((f) => re.test(f.text))) out.push({ file: list.f.path, line: at(list.f, list.m.index), message });
  return out;
}

const demoImports = (files) =>
  files.filter((f) => source(f)).flatMap((f) => f.lines.flatMap((l, i) => (/(?:from|import\(?|require\()\s*["'](?:(?:\.\.\/)+demo\/|@infer\/demo)/.test(l) ? [{ file: f.path, line: i + 1, message: "production code imports from demo/" }] : [])));

/** Hosted configuration must never switch demo code on for mainnet. */
const demoDeploy = (files) =>
  files
    .filter((f) => /(^|\/)(Dockerfile[^/]*|vercel\.json|railway\.(json|toml))$/.test(f.path))
    .flatMap((f) => f.lines.flatMap((l, i) => (/\b(DEMO_CHEAT|NEXT_PUBLIC_DEMO)\b/.test(l) ? [{ file: f.path, line: i + 1, message: "deploy config sets a demo switch" }] : [])));

const faucet = (chains, body) => ({ "services/faucet/src/env.ts": `x\nexport const FAUCET_CHAINS: readonly number[] = [${chains}];\n${body}` });
const both = "assertFaucetChain(env.chain.id);\nassertFaucetChain(await sender.chainId());\n";
const pyGuard = 'if self.CHAIN_ID in MAINNETS and self.DEMO_CHEAT:\n    raise ValueError("no")\n';
export const demoExclusion = {
  name: "demo-exclusion",
  what: "Demo paths cannot run on a mainnet (4663, 35470)",
  run: (files) => [...guarded(files, "DEMO_CHEAT"), ...guarded(files, "NEXT_PUBLIC_DEMO"), ...faucetGuard(files), ...demoImports(files), ...demoDeploy(files)],
  plants: [
    { "miner/node/src/c.py": "x = 1\nDEMO_CHEAT = True\n" }, { "apps/web/src/env.ts": "\nconst d = process.env.NEXT_PUBLIC_DEMO;\n" },
    faucet("31337, 4663", both), faucet("35470", both), faucet("31337", "assertFaucetChain(env.chain.id);\n"), faucet("31337", "assertFaucetChain(await sender.chainId());\n"), { "services/faucet/src/app.ts": "\n" },
    { "services/a/src/a.ts": '\nimport { x } from "../../../demo/start.mjs";\n' }, { "services/a/Dockerfile": "FROM x\nENV DEMO_CHEAT=1\n" },
  ],
  clean: { ...faucet("31337, 46630", both), "miner/node/src/c.py": `DEMO_CHEAT = False\n${pyGuard}`, "apps/web/next.config.ts": 'if (mainnetIds.includes(chainId) && env.NEXT_PUBLIC_DEMO === "1") throw new Error("no");\n', "apps/web/src/env.ts": "const d = process.env.NEXT_PUBLIC_DEMO;\n" },
};
