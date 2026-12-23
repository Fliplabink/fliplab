import { createChainClient, silentLogger } from "@infer/indexer";
import { canonicalHash, marketMessageTypedData, ZERO_HASH, type Hex, type Job, type SignedMessage } from "@infer/protocol";
import { sha256 } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ampleStake, canDeploy, deployLocal, devAccount, type LocalChain } from "../../indexer/test/anvil.js";
import { id } from "../../indexer/test/fake-chain.js";
import { createMarketChain, createMarketService, loadMarketEnv, type MarketService } from "../src/index.js";

const [DEPLOYER, ANN, BOB] = [0, 1, 2];
const at = (i: number) => devAccount(i).address.toLowerCase() as Hex;

describe.skipIf(!canDeploy)("marketplace against real contracts", () => {
  let c: LocalChain;
  let s: MarketService;
  let nonce = 0n;
  beforeAll(async () => {
    c = await deployLocal();
    s = await createMarketService(loadMarketEnv({ DATABASE_URL: process.env.E2E_DATABASE_URL ?? "pglite://memory", CHAIN_ID: "31337", RPC_URL: c.url, DEPLOYMENTS_JSON: JSON.stringify(c.deployment) }), { log: silentLogger });
  }, 180_000);
  afterAll(async () => { await s?.stop(); c?.stop(); });
  const post = async (who: number, kind: string, body: Record<string, unknown>) => {
    const m = { roomId: ZERO_HASH, author: at(who), kind, body, nonce: (++nonce).toString(), sentAt: Math.floor(Date.now() / 1000) };
    const signature = await devAccount(who).signTypedData(marketMessageTypedData({ chainId: 31337, contract: c.deployment.contracts.HashlockEscrow }, { ...m, bodyHash: canonicalHash(body), nonce, sentAt: BigInt(m.sentAt) }));
    const r = await s.app.inject({ method: "POST", url: "/v1/messages", payload: { ...m, signature } });
    return { status: r.statusCode, body: r.json() as SignedMessage };
  };

  it("closes a job with a real hash-locked deal", async () => {
    const token = c.deployment.contracts.InferenceToken;
    await c.send(DEPLOYER, "InferenceToken", "transfer", [at(ANN), 1000n]);
    await c.send(ANN, "InferenceToken", "approve", [c.deployment.contracts.HashlockEscrow, 1000n]);
    const job = await post(ANN, "job", { title: "t", description: "d", budget: "100", token });
    expect(job.status).toBe(201);
    const bid = await post(BOB, "bid", { jobId: job.body.id, amount: "90", note: "" });
    expect((await post(ANN, "bid_accept", { jobId: job.body.id, bidId: bid.body.id })).status).toBe(201);
    const secret = id("secret");
    const timeout = (await c.client.getBlock()).timestamp + 3600n;
    const short = await c.send(ANN, "HashlockEscrow", "lock", [token, 89n, at(BOB), sha256(id("other")), timeout]);
    const ref = await c.send(ANN, "HashlockEscrow", "lock", [token, 90n, at(BOB), sha256(secret), timeout]);
    expect((await post(ANN, "job_done", { jobId: job.body.id, payment: { kind: "deal", ref: short } })).status).toBe(400);
    expect((await post(ANN, "job_done", { jobId: job.body.id, payment: { kind: "deal", ref: id("nothing") } })).status).toBe(400);
    expect((await post(ANN, "job_done", { jobId: job.body.id, payment: { kind: "deal", ref } })).status).toBe(201);
    expect((await s.app.inject(`/v1/jobs/${job.body.id}`)).json<Job>()).toMatchObject({ status: "done", payment: { kind: "deal", ref } });
  }, 30_000);

  it("reads sessions and channels, and tells unknown ids apart", async () => {
    const chain = createMarketChain(createChainClient({ CHAIN_ID: 31337, RPC_URL: c.url }), c.deployment);
    const model = id("weights");
    const token = c.deployment.contracts.InferenceToken;
    const E18 = 10n ** 18n;
    const stake = await ampleStake(c);
    for (const i of [ANN, BOB]) await c.send(DEPLOYER, "InferenceToken", "transfer", [at(i), stake + 1_000n * E18]);
    for (const spender of ["MinerRegistry", "SessionEscrow", "ComputeChannel"] as const)
      for (const i of [ANN, BOB]) await c.send(i, "InferenceToken", "approve", [c.deployment.contracts[spender], 2n ** 200n]);
    await c.send(BOB, "MinerRegistry", "register", ["https://miner.invalid", [{ modelHash: model, modelId: "org/model", priceInPerM: E18, priceOutPerM: E18 }], 0, 0n, stake]);
    const now = (await c.client.getBlock()).timestamp;
    const channel = await c.send(ANN, "ComputeChannel", "openChannel", [at(BOB), model, 100n * E18, now + 3n * 86400n]);
    expect(await chain.channel(channel)).toEqual({ payer: at(ANN), miner: at(BOB), amount: 100n * E18, active: true });
    const session = await c.send(ANN, "SessionEscrow", "postRequest", [{ modelHash: model, maxLatencyMs: 1000, flops: 1n, confidential: false, fee: 10n * E18, agent: at(ANN), preferredMiner: `0x${"0".repeat(40)}`, acceptDeadline: now + 300n, requestCommitment: id("r") }]);
    expect(await chain.session(session)).toMatchObject({ payer: at(ANN), active: false });
    await c.send(BOB, "SessionEscrow", "accept", [session]);
    expect(await chain.session(session)).toEqual({ payer: at(ANN), miner: at(BOB), amount: 10n * E18, active: true });
    expect([await chain.session(id("x")), await chain.channel(id("x")), await chain.deal(id("x"))]).toEqual([null, null, null]);
    expect([await chain.tokenAllowed(token), await chain.tokenAllowed(at(ANN))]).toEqual([true, false]);
    const m = { roomId: ZERO_HASH, author: at(ANN), kind: "chat", bodyHash: id("b"), nonce: 1n, sentAt: 1n };
    expect(await chain.verifyContractSignature(m, `0x${"11".repeat(65)}`)).toBe(false);
  }, 30_000);
});
