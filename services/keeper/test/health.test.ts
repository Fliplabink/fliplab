import { params } from "@infer/config";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Indexer, contractAbis, openIndexDb, schema as t, silentLogger, type ChainClient, type DbHandle } from "@infer/indexer";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acct, DAY, deployment, FakeChain, id, openChannel, registerMiner, settleChannel } from "../../indexer/test/fake-chain.js";
import { computeEpoch, funderToReview } from "../src/epoch.js";
import { loadEpochInput } from "../src/epoch-input.js";
import { loadKeeperEnv } from "../src/env.js";
import { EpochRunner } from "../src/epochs.js";
import type { Executor } from "../src/executor.js";
import { createKeeperService } from "../src/service.js";

const KEY = `0x${"11".repeat(32)}` as const;
const E18 = 10n ** 18n;
let h: DbHandle;
beforeEach(async () => { h = await openIndexDb("pglite://memory"); });
afterEach(() => h.close());

/** Work counts in the epoch in which its challenge window ends. */
const EPOCH = params.dispute.challengeWindow / DAY;
/** Three works between accounts that all got their first tokens from one address. */
async function shopEpoch() {
  const c = new FakeChain();
  const [shop, agents, miners] = [acct(7), [acct(0xb1), acct(0xb2)], [acct(0xa1), acct(0xa2)]];
  for (const m of miners) registerMiner(c, m);
  for (const to of [...agents, ...miners]) c.emit("InferenceToken", "Transfer", { from: shop, to, value: E18 });
  const startTime = c.time;
  for (const [i, [a, m]] of ([[0, 0], [0, 1], [1, 0]] as const).entries()) {
    openChannel(c, id(i), agents[a]!, miners[m]!);
    settleChannel(c, id(i), agents[a]!, miners[m]!);
  }
  c.mine([], (EPOCH + 1) * DAY);
  const ix = new Indexer({ db: h.db, client: c.client, deployment, abis: contractAbis, confirmDepth: 0 });
  await ix.init();
  await ix.tick();
  return { shop, startTime };
}
const runner = (chainId: number, startTime: number, neutralFunders: `0x${string}`[], o: { reserve?: bigint; releaseWhenEmpty?: boolean; sent?: string[] } = {}) => {
  const client = {
    readContract: async ({ functionName }: { functionName: string }) => ({ startTime: BigInt(startTime), currentEpoch: BigInt(EPOCH + 1), epochBudget: 1000n * E18, reserveBalance: o.reserve ?? 0n })[functionName],
  } as unknown as ChainClient;
  const executor = { execute: async (a: { functionName: string }) => (o.sent?.push(a.functionName), "skipped") } as unknown as Executor;
  return new EpochRunner({
    db: h.db, client, deployment: { ...deployment, chainId }, executor, log: silentLogger, keeper: privateKeyToAccount(KEY), rewardSigner: null,
    publicUrl: undefined, neutralFunders, explorerApi: undefined, releaseWhenEmpty: o.releaseWhenEmpty,
  });
};

describe("daily release", () => {
  it("costs nothing while the reserve is empty, when so configured", async () => {
    const { startTime } = await shopEpoch();
    const calls = async (o: { reserve?: bigint; releaseWhenEmpty?: boolean }) => { const sent: string[] = []; await runner(4663, startTime, [], { ...o, sent }).run(); return sent; };
    expect(await calls({})).toEqual(["release"]);
    expect(await calls({ releaseWhenEmpty: false })).toEqual([]);
    expect(await calls({ releaseWhenEmpty: false, reserve: 1n })).toEqual(["release"]);
  });
});

describe("neutral funders", () => {
  it("prepares no epoch on mainnet while the list is empty, and says so", async () => {
    const { shop, startTime } = await shopEpoch();
    const without = runner(4663, startTime, []);
    await without.run();
    expect(without.alerts).toEqual(["neutral_funders_missing"]);
    expect(await h.db.select().from(t.epochDocuments)).toHaveLength(0);
    const withList = runner(4663, startTime, [shop]);
    await withList.run();
    expect(withList.alerts).toEqual([]);
    expect((await h.db.select().from(t.epochDocuments)).map((d) => (d.document as { excluded: unknown[] }).excluded)).toEqual([[]]);
  });

  it("names a funder that excludes much of an epoch", async () => {
    const { shop, startTime } = await shopEpoch();
    const r = runner(4663, startTime, [acct(0x99)]);
    await r.run();
    expect(r.alerts).toEqual([`neutral_funder_candidate:${shop}`]);
    const input = { ...(await loadEpochInput(h.db, EPOCH, { deployment, startTime, neutralFunders: [], log: silentLogger })), budget: 1n };
    const { excluded } = computeEpoch(input);
    expect(excluded).toHaveLength(3);
    expect(funderToReview(input, { excluded: excluded.slice(1) })).toBeNull();
    const many = { ...input, works: Array.from({ length: 13 }, (_, i) => ({ ...input.works[i % 3]!, id: i < 3 ? input.works[i]!.id : id(`w${i}`) })) };
    expect(funderToReview(many, { excluded })).toBeNull();
  });
});

it("an empty wallet is an alert and does not make the keeper unhealthy", async () => {
  const block = { number: "0x1", timestamp: "0x1", hash: id("b"), transactions: [] };
  const rpc = http.createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    const answer = ({ id: n, method }: { id: number; method: string }) => ({ jsonrpc: "2.0", id: n, result: { eth_chainId: "0x7a69", eth_getBalance: "0x0", eth_getBlockByNumber: block }[method] });
    const q = JSON.parse(text);
    res.setHeader("content-type", "application/json").end(JSON.stringify(Array.isArray(q) ? q.map(answer) : answer(q)));
  });
  await new Promise<void>((ok) => rpc.listen(0, "127.0.0.1", ok));
  const env = loadKeeperEnv({
    DATABASE_URL: "pglite://memory", CHAIN_ID: "31337", RPC_URL: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`,
    DEPLOYMENTS_JSON: JSON.stringify(deployment), KEEPER_PRIVATE_KEY: KEY,
  });
  const s = await createKeeperService(env, { handle: h, log: silentLogger });
  try {
    expect((await s.app.inject("/health")).json()).toMatchObject({ ok: true, alerts: [] });
    await s.tick();
    const r = await s.app.inject("/health");
    expect([r.statusCode, r.json()]).toMatchObject([200, { ok: true, alerts: ["low_balance:keeper"] }]);
  } finally {
    await s.stop();
    rpc.closeAllConnections();
    rpc.close();
  }
});
