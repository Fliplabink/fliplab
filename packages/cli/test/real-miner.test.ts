import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { InferClient } from "@infer/sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseEther } from "viem";
import { ampleStake, anvilKeys, freePort, startChain, type TestChain } from "../../sdk/test/support/chain.js";
import { createKeystore } from "../src/keystore.js";
import { runCli } from "../src/program.js";

// Needs a Python with the miner node's packages: set INFER_TEST_PYTHON, or have them in python3.
const python = process.env.INFER_TEST_PYTHON ?? "python3";
const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, "../../..");
const minerSrc = path.join(root, "miner/miner-node/src");
const ready = spawnSync(python, ["-c", "import fastapi, web3, infer_miner"], { env: { ...process.env, PYTHONPATH: minerSrc } }).status === 0;
const T = 10n ** 18n;

describe.skipIf(!ready)("launch with the real miner node and gateway", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cli-real-"));
  const files = new Map<string, Buffer>(), procs: ChildProcess[] = [];
  let logs = "", chain: TestChain, evidence: Server, env: NodeJS.ProcessEnv, client: InferClient, me: `0x${string}`, minerUrl = "";
  const start = async (command: string, args: string[], e: NodeJS.ProcessEnv, health: string) => {
    const p = spawn(command, args, { env: { ...process.env, ...e }, stdio: ["ignore", "pipe", "pipe"] });
    procs.push(p);
    for (const s of [p.stdout!, p.stderr!]) s.on("data", (d) => (logs += d));
    for (let i = 0; i < 300; i++) {
      if (p.exitCode !== null) break;
      if (await fetch(health).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`${args.join(" ")} did not start\n${logs.slice(-3000)}`);
  };
  beforeAll(async () => {
    chain = await startChain();
    evidence = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c)).on("end", () => {
        if (req.method === "PUT") return void (files.set(req.url!, Buffer.concat(parts)), res.writeHead(204).end());
        const f = files.get(req.url!);
        res.writeHead(f ? 200 : 404).end(f);
      });
    });
    await new Promise<void>((r) => evidence.listen(0, "127.0.0.1", r));
    const evidenceUrl = `http://127.0.0.1:${(evidence.address() as { port: number }).port}`;
    client = new InferClient({ chain: chain.chain, deployment: chain.deployment, rpcUrls: [chain.rpcUrl], walletClient: chain.wallet(anvilKeys[0]) as never });
    const file = path.join(dir, "wallet.json");
    me = (await createKeystore(file, "correct horse")) as `0x${string}`;
    const w = chain.wallet(anvilKeys[0]);
    const stake = await ampleStake(client, 10n);
    for (const to of [me, chain.wallet(anvilKeys[1]).account!.address]) {
      await client.token.transfer(to, stake + 1_000n * T);
      await client.contracts.public.waitForTransactionReceipt({ hash: await w.sendTransaction({ to, value: parseEther("1"), account: w.account!, chain: chain.chain }) });
    }
    const [mport, gport] = [await freePort(), await freePort()];
    minerUrl = `http://127.0.0.1:${mport}`;
    const common = { CHAIN_ID: "31337", RPC_URL: chain.rpcUrl, DEPLOYMENTS_JSON: JSON.stringify(chain.deployment), HOST: "127.0.0.1" };
    await start(python, ["-m", "infer_miner", "run"], {
      ...common, PYTHONPATH: minerSrc, MINER_PRIVATE_KEY: anvilKeys[1], MODELS: "infer-ref-a", PUBLIC_ENDPOINT: minerUrl, PORT: String(mport), EVIDENCE_URL: evidenceUrl, PRICE_INPUT_PER_M: String(2n * T),
      PRICE_OUTPUT_PER_M: String(6n * T), MINER_MODE: "demo", MINER_STAKE: String(stake), CAPACITY_GN: "10", DATA_DIR: path.join(dir, "miner"), POLL_SECONDS: "0.5",
    }, `${minerUrl}/health`);
    await start(path.join(root, "node_modules/.bin/tsx"), [path.join(root, "services/gateway/src/index.ts")], { ...common, PORT: String(gport), REFRESH_SECONDS: "1" }, `http://127.0.0.1:${gport}/health`);
    env = { ...common, PATH: process.env.PATH, HOME: dir, INFER_HOME: path.join(dir, "home"), INFER_KEYSTORE: file, INFER_KEYSTORE_PASSWORD: "correct horse", EVIDENCE_URL: evidenceUrl, GATEWAY_URL: `http://127.0.0.1:${gport}` };
  }, 180_000);
  afterAll(async () => {
    for (const p of procs) p.kill();
    evidence?.close();
    await chain?.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const cli = async (...argv: string[]) => {
    const lines: string[] = [];
    const add = (l: string) => void lines.push(l);
    const code = await runCli(argv, { env, out: add, err: add, ask: async () => null, askHidden: async () => null });
    return { code, text: lines.join("\n") };
  };
  for (const [via, agent, flags] of [["the gateway", "claude", ["--allow-demo"]], ["the miner directly", "codex", null]] as const)
    it(`pays turns through ${via}`, async () => {
      const file = path.join(dir, `${agent}.json`);
      // The miner registers and the gateway sees it a moment after both have started.
      let r = { code: 1, text: "" };
      for (let i = 0; i < 20 && r.code !== 7; i++) {
        r = await cli("launch", agent, "--model", "infer-ref-a", "--budget", "3", "--max-channel", "2", "--top-up", "1", ...(flags ?? ["--endpoint", minerUrl]), "--exec", process.execPath, "--", path.join(here, "support-child.mjs"), file, agent);
        if (r.code !== 7) await new Promise((x) => setTimeout(x, 500));
      }
      expect(r.code, `${r.text}\n${logs.slice(-3000)}`).toBe(7);
      const got = JSON.parse(readFileSync(file, "utf8"));
      expect(got.first.status, got.first.text).toBe(200);
      expect(r.text).toContain("cannot call tools on this miner");
      expect(r.text).toMatch(/is settled\. Paid (0\.\d+|<0\.000001)/);
      expect(r.text).not.toContain("Reason:");
      if (agent === "codex") expect(got.first.text).toMatch(/response\.(completed|incomplete)/);
      else expect(got.second.text).toContain("message_stop");
    });
});
