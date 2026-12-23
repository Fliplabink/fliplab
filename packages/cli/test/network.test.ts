import { createServer, request as httpRequest, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { params } from "@infer/config";
import { buildRewardTree } from "@infer/protocol";
import { InferClient } from "@infer/sdk";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ampleStake, anvilKeys, startChain, type TestChain } from "../../sdk/test/support/chain.js";
import { startMiner, type StandInMiner } from "../../sdk/test/support/miner.js";
import { openKeystore } from "../src/keystore.js";
import { runCli } from "../src/program.js";

const T = 10n ** 18n;
const modelId = "test/model", modelHash = `0x${"5a".repeat(32)}` as Hex;
const dir = mkdtempSync(path.join(tmpdir(), "cli-net-"));
const child = path.join(path.dirname(fileURLToPath(import.meta.url)), "support-child.mjs");
const minerAccount = privateKeyToAccount(anvilKeys[1]);
let chain: TestChain, miner: StandInMiner, owner: InferClient, rich: InferClient, web: Server, base = "", me: Hex;
let api: Record<string, unknown> = {}, posted: unknown[] = [];
const clientFor = (key: Hex) => new InferClient({ chain: chain.chain, deployment: chain.deployment, rpcUrls: [chain.rpcUrl], walletClient: chain.wallet(key) as never });

let out: string[] = [], err: string[] = [];
const cli = (...argv: string[]) => runCli(argv, {
  env: {
    PATH: process.env.PATH, HOME: dir, CHAIN_ID: "31337", RPC_URL: chain.rpcUrl, DEPLOYMENTS_JSON: JSON.stringify(chain.deployment), GATEWAY_URL: base, API_URL: base, FAUCET_URL: base, EVIDENCE_URL: miner.url,
    INFER_HOME: path.join(dir, "home"), INFER_KEYSTORE_PASSWORD: "correct horse", ANTHROPIC_API_KEY: "real-key",
  },
  out: (l) => void out.push(l), err: (l) => void err.push(l), ask: async () => null, askHidden: async () => null,
});
const all = () => [...out, ...err].join("\n");
const limits = ["--budget", "3", "--max-channel", "2", "--top-up", "1"];

beforeAll(async () => {
  chain = await startChain();
  owner = clientFor(anvilKeys[0]);
  rich = clientFor(anvilKeys[2]);
  const minerClient = clientFor(anvilKeys[1]);
  miner = await startMiner({ account: minerAccount, client: minerClient, modelId, modelHash, priceInPerM: 2n * T, priceOutPerM: 6n * T });
  // Plays gateway, API and faucet: fixed JSON answers, everything about channels goes on to the miner.
  web = createServer((req, res) => {
    const key = req.url!.split("?")[0]!;
    if (key.startsWith("/channels/")) {
      return void req.pipe(httpRequest(miner.url + req.url, { method: req.method!, headers: req.headers }, (up) => { res.writeHead(up.statusCode!, up.headers); up.pipe(res); }));
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
      if (chunks.length) posted.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(api[key] ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(api[key] ?? { error: { code: "not_found", message: "none" } }));
    });
  });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(web.address() as { port: number }).port}`;
  const stake = await ampleStake(owner, 10n);
  await owner.token.transfer(minerAccount.address, stake + 1_000n * T);
  await owner.token.transfer(rich.contracts.account().address, (await owner.disputes.bond()) + 1_000n * T);
  await minerClient.registry.register({ endpoint: miner.url, models: [{ modelHash, modelId, priceInPerM: 2n * T, priceOutPerM: 6n * T }], tier: "SOFT", capacityGn: 10n, stake });

  expect(await cli("keys", "generate"), err.join()).toBe(0);
  me = (await openKeystore(path.join(dir, "home/wallet.json"), "correct horse")).address;
  await owner.token.transfer(me, 100n * T);
  const w = chain.wallet(anvilKeys[0]);
  await owner.contracts.public.waitForTransactionReceipt({ hash: await w.sendTransaction({ to: me, value: parseEther("1"), account: w.account!, chain: chain.chain }) });
}, 180_000);
afterAll(async () => {
  web?.close();
  await miner?.close();
  await chain?.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  out = []; err = []; posted = [];
  api = {};
  miner.tamper = null; miner.settles = true;
  miner.answer = (r) => (r.tools ? { content: "Let me look", tool_calls: [{ id: "c1", type: "function", function: { name: "ls", arguments: '{"path":"src"}' } }] } : { content: "Hello from the test miner" });
});
const events = (text: string) => text.split("\n\n").filter((b) => b.includes("data: ")).map((b) => JSON.parse(b.slice(b.indexOf("data: ") + 6)));

it("launch claude: finds a miner, pays each turn, keeps the environment apart and settles on exit", async () => {
  api["/v1/match"] = { miner: { miner: minerAccount.address, endpoint: miner.url } };
  const file = path.join(dir, "claude.json");
  const before = { ...process.env };
  const start = await rich.token.balanceOf(me);
  expect(await cli("launch", "claude", "--model", modelId, ...limits, "--exec", process.execPath, "--", child, file, "claude", "--model", "kept"), all()).toBe(7);
  expect(process.env).toEqual(before);
  const r = JSON.parse(readFileSync(file, "utf8"));
  expect(r.rest).toEqual(["--model", "kept"]);
  expect(r.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(r.env).not.toHaveProperty("ANTHROPIC_API_KEY");
  expect(r.env).not.toHaveProperty("INFER_KEYSTORE_PASSWORD");
  expect(r.env).not.toHaveProperty("CODEX_HOME");
  expect(r.noToken.status).toBe(401);
  expect(r.first.status, r.first.text).toBe(200);
  expect(JSON.parse(r.first.text)).toMatchObject({ type: "message", stop_reason: "end_turn", content: [{ type: "text", text: "Hello from the test miner" }], usage: { output_tokens: 5 } });
  expect(events(r.second.text).at(-1)).toEqual({ type: "message_stop" });
  expect(r.second.text).toContain('"type":"tool_use","id":"c1","name":"ls"');
  expect(all()).toContain("is settled. Paid");
  expect(all()).toContain("Open-weight models are smaller");
  const paid = start - (await rich.token.balanceOf(me));
  expect(paid > 0n && paid < T / 1000n).toBe(true);
  expect(existsSync(path.join(dir, ".claude"))).toBe(false);
  expect(readdirSync(path.join(dir, "home/channels/31337")).some((n) => n.endsWith(".lock"))).toBe(false);
});

it("launch codex: straight to the miner, from a SpendVault session key, with its own config folder", async () => {
  const from = rich.contracts.account().address;
  const args = ["launch", "codex", "--model", modelId, ...limits, "--miner", minerAccount.address, "--endpoint", miner.url, "--owner", from, "--exec", process.execPath, "--", child, path.join(dir, "codex.json"), "codex"];
  expect(await cli(...args)).toBe(1);
  expect(all()).toContain("as a session key");
  await rich.spendVault.deposit(50n * T);
  const now = (await rich.contracts.public.getBlock()).timestamp;
  await rich.spendVault.setDelegate(me, { totalBudget: 10n * T, perChannelCap: 2n * T, perDayCap: 10n * T, expiry: now + 86_400n });
  const start = await rich.token.balanceOf(me);
  expect(await cli(...args), all()).toBe(7);
  const r = JSON.parse(readFileSync(path.join(dir, "codex.json"), "utf8"));
  expect(r.config).toContain(r.env.OPENAI_BASE_URL);
  expect(existsSync(r.env.CODEX_HOME)).toBe(false);
  expect(existsSync(path.join(dir, ".codex"))).toBe(false);
  const e = events(r.first.text);
  expect(e.map((x) => x.sequence_number)).toEqual(e.map((_, i) => i));
  expect(e.at(-1)).toMatchObject({ type: "response.completed", response: { status: "completed", output: [{ content: [{ text: "Hello from the test miner" }] }] } });
  expect(await rich.token.balanceOf(me)).toBe(start); // the owner's vault paid
  expect(all()).toContain("is settled. Paid");
});

it("channel open, topup, list, close and recover", async () => {
  expect(await cli("channel", "open", "--miner", minerAccount.address, "--model", modelId, "--deposit", "2"), all()).toBe(0);
  const id = /0x[0-9a-f]{64}/.exec(out[0]!)![0] as Hex;
  expect(await cli("channel", "topup", id, "1.5"), all()).toBe(0);
  out = [];
  expect(await cli("channel", "list", "--json")).toBe(0);
  expect(JSON.parse(out[0]!)).toMatchObject([{ channelId: id, status: "Open", deposit: (35n * T / 10n).toString(), inUse: false }]);
  expect(await cli("channel", "close", id), all()).toBe(0);
  expect((await rich.channels.get(id)).status).toBe("Refunded");

  // The miner is gone: the first recover starts a close, a later one finishes it.
  out = [];
  await cli("channel", "open", "--miner", minerAccount.address, "--model", modelId, "--deposit", "2");
  const id2 = /0x[0-9a-f]{64}/.exec(out[0]!)![0] as Hex;
  miner.offline = true;
  expect(await cli("channel", "recover"), all()).toBe(0);
  expect((await rich.channels.get(id2)).status).toBe("Closing");
  await chain.warp(params.channel.challengePeriod + 100);
  expect(await cli("channel", "recover"), all()).toBe(0);
  miner.offline = false;
  expect(["Refunded", "Settled"]).toContain((await rich.channels.get(id2)).status);
  out = [];
  await cli("channel", "list");
  expect(out[0]).toContain("No channels recorded");
});

it("counts durations from the time of the chain, not of this machine", async () => {
  await chain.warp(3 * 86_400);
  const chainNow = Number((await rich.contracts.public.getBlock()).timestamp);
  expect(chainNow).toBeGreaterThan(Date.now() / 1000 + 2 * 86_400);
  expect(await cli("channel", "open", "--miner", minerAccount.address, "--model", modelId, "--deposit", "2", "--duration", "1d"), all()).toBe(0);
  const id = /0x[0-9a-f]{64}/.exec(out[0]!)![0] as Hex;
  expect(Math.abs(Number((await rich.channels.get(id)).expiry) - chainNow - 86_400)).toBeLessThan(120);
  expect(await cli("channel", "close", id), all()).toBe(0);
  const file = path.join(dir, "late.json");
  expect(await cli("launch", "claude", "--model", modelId, ...limits, "--duration", "1d", "--miner", minerAccount.address, "--endpoint", miner.url, "--exec", process.execPath, "--", child, file, "claude"), all()).toBe(7);
  expect(JSON.parse(readFileSync(file, "utf8")).first.status).toBe(200);
});

it("session dispute asks before a bond and opens the dispute", async () => {
  const from = JSON.parse(readFileSync(path.join(dir, "home/channels/31337", readdirSync(path.join(dir, "home/channels/31337")).find((n) => {
    const r = JSON.parse(readFileSync(path.join(dir, "home/channels/31337", n), "utf8"));
    return r.closed && !r.viaVault && r.leaves.length > 0;
  })!), "utf8"));
  expect(await cli("session", "dispute", from.channelId, "--turn", "0", "--claim", "WrongModel")).toBe(1);
  expect(all()).toContain("Add --yes");
  expect(await cli("session", "dispute", from.channelId, "--turn", "9", "--claim", "WrongModel", "--yes")).toBe(1);
  expect(all()).toContain("2 turns");
  await owner.token.transfer(me, (await owner.disputes.bond()) + T);
  expect(await cli("session", "dispute", from.channelId, "--turn", "0", "--claim", "WrongModel", "--yes"), all()).toBe(0);
  const id = /Dispute (0x[0-9a-f]{64})/.exec(all())![1] as Hex;
  expect((await rich.disputes.get(id)).claim).toBe("WrongModel");
});

it("rewards claim checks the proof against the chain", async () => {
  await owner.rewards.fund(10n * params.reward.dailyRelease0);
  const share = params.reward.dailyRelease0 / 100n;
  const epoch = (await owner.rewards.overview()).currentEpoch;
  await chain.warp(86_400);
  await owner.rewards.release();
  const tree = buildRewardTree(epoch, [{ account: me, amount: 7n * share }, { account: minerAccount.address, amount: 3n * share }]);
  await owner.contracts.write("RewardReserve", "postRoot", [epoch, tree.root, tree.total, "ipfs://epoch"]);
  const mine = tree.claims.find((c) => c.account === me)!;
  const item = (amount: bigint) => ({ epoch: Number(epoch), account: me, amount: amount.toString(), proof: mine.proof, claimableAt: 0, claimed: false });
  api[`/v1/rewards/claims/${me}`] = { items: [item(7n * share)], nextCursor: null };
  expect(await cli("rewards", "claim"), all()).toBe(0);
  expect(all()).toContain("can be claimed after");
  await chain.warp(Number((await owner.rewards.rootOf(epoch)).claimableAt - (await owner.contracts.public.getBlock()).timestamp) + 10);
  api[`/v1/rewards/claims/${me}`] = { items: [item(8n * share)], nextCursor: null };
  expect(await cli("rewards", "claim")).toBe(1);
  expect(all()).toContain("does not match the root");
  api[`/v1/rewards/claims/${me}`] = { items: [item(7n * share)], nextCursor: null };
  const before = await rich.token.balanceOf(me);
  expect(await cli("rewards", "claim"), all()).toBe(0);
  expect((await rich.token.balanceOf(me)) - before).toBe(7n * share);
});

it("faucet, models and miners", async () => {
  api["/v1/faucet"] = { amount: (5n * T).toString(), txHash: `0x${"1".repeat(64)}`, status: "confirmed" };
  api["/v1/models"] = { data: [{ id: modelId, infer: { miners: 1, minPriceInPerM: "2", minPriceOutPerM: (6n * T).toString(), contextLength: 4096, toolCalls: false, demo: true } }] };
  api["/v1/miners"] = { items: [{ address: minerAccount.address, tier: "SOFT", active: true, demo: false, latencyMs: 3.4, endpoint: "https://x\u001b[2J", models: [{ modelId, priceInPerM: "0", priceOutPerM: "0" }] }] };
  expect(await cli("faucet", "request", me)).toBe(0);
  expect(posted).toEqual([{ address: me }]);
  expect(await cli("models")).toBe(0);
  expect(await cli("miners")).toBe(0);
  expect(all()).toMatch(/Sent 5 test tokens[\s\S]*test\/model +1[\s\S]*demo model[\s\S]*SOFT +active/);
  expect(all()).not.toContain("\u001b");
});
