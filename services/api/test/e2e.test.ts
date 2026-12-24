import { params } from "@infer/config";
import type { ClaimItem, EpochDetail, Hex, MinerDetail, NetworkStats, Page, RewardsOverview, ServiceStatus, StakeView, WorkDetail, WorkSummary } from "@infer/protocol";
import { channelCloseTypedData, channelStateTypedData, type ChannelState, type WorkResult } from "@infer/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ampleStake, canDeploy, deployLocal, devAccount, devKey, type LocalChain } from "../../indexer/test/anvil.js";
import { id } from "../../indexer/test/fake-chain.js";
import { startCombined, type Combined } from "../src/combined.js";

const E18 = 10n ** 18n;
const HOUR = 3600;
const DAY = 24 * HOUR;
const [DEPLOYER, MINER, AGENT, CHEAT, KEEPER, BUYER2] = [0, 1, 2, 3, 4, 5];
const at = (i: number) => devAccount(i).address.toLowerCase() as Hex;
const MODEL = id("weights");

/** Real contracts on a private anvil, with indexer, api and keeper running as one process. */
describe.skipIf(!canDeploy)("indexer, api and keeper against real contracts", () => {
  let c: LocalChain;
  let s: Combined;
  let base: string;
  const get = async <T>(path: string): Promise<T> => {
    const r = await fetch(base + path);
    if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
    return (await r.json()) as T;
  };
  const until = async <T>(what: string, read: () => Promise<T>, ok: (v: T) => boolean, ms = 20_000): Promise<T> => {
    const end = Date.now() + ms;
    let last: unknown;
    while (Date.now() < end) {
      try { const v = await read(); last = v; if (ok(v)) return v; } catch (e) { last = String(e); }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for ${what}; last: ${JSON.stringify(last)?.slice(0, 600)}`);
  };
  const now = async () => Number((await c.client.getBlock()).timestamp);
  const work = (wid: Hex) => get<WorkDetail>(`/v1/sessions/${wid}`);

  beforeAll(async () => {
    c = await deployLocal({ RESERVE_FUNDING: (100n * params.reward.dailyRelease0).toString() });
    const stake = await ampleStake(c);
    for (const i of [MINER, AGENT, CHEAT, BUYER2]) {
      await c.send(DEPLOYER, "InferenceToken", "transfer", [at(i), stake + 1_000n * E18]);
      for (const spender of ["MinerRegistry", "SessionEscrow", "ComputeChannel", "StakingPool"] as const)
        await c.send(i, "InferenceToken", "approve", [c.deployment.contracts[spender], 2n ** 255n]);
    }
    const listing = [{ modelHash: MODEL, modelId: "org/model", priceInPerM: E18, priceOutPerM: 2n * E18 }];
    for (const i of [MINER, CHEAT]) await c.send(i, "MinerRegistry", "register", ["https://miner.invalid", listing, 0, 0n, stake]);
    s = await startCombined({
      DATABASE_URL: process.env.E2E_DATABASE_URL ?? "pglite://memory", CHAIN_ID: "31337", RPC_URL: c.url, DEPLOYMENTS_JSON: JSON.stringify(c.deployment),
      INDEXER_PORT: "0", API_PORT: "0", KEEPER_PORT: "0", POLL_INTERVAL_MS: "150", EPOCH_INTERVAL_MS: "400", CORS_ORIGIN: "*", RATE_LIMIT_PER_MIN: "100000",
      KEEPER_PRIVATE_KEY: devKey(KEEPER), REWARD_SIGNER_KEY: devKey(DEPLOYER), KEEPER_PUBLIC_URL: "http://127.0.0.1:1", NEUTRAL_FUNDERS: at(DEPLOYER),
    });
    const address = s.api.app.server.address();
    base = `http://127.0.0.1:${typeof address === "object" ? address!.port : 0}`;
  }, 180_000);
  afterAll(async () => { await s?.stop(); c?.stop(); });

  const request = async (over: object = {}) => c.send(AGENT, "SessionEscrow", "postRequest", [{
    modelHash: MODEL, maxLatencyMs: 1000, flops: 1n, confidential: false, fee: 10n * E18, agent: at(AGENT), preferredMiner: `0x${"0".repeat(40)}`,
    acceptDeadline: BigInt((await now()) + 300), requestCommitment: id("request"), ...over,
  }]);
  const paidChannel = async (buyer: number, miner: number, paid: bigint, flopsUsed: bigint, cooperative = true) => {
    const channelId = await c.send(buyer, "ComputeChannel", "openChannel", [at(miner), MODEL, 100n * E18, BigInt((await now()) + 3 * DAY)]);
    const state: ChannelState = { channelId, nonce: 1n, cumulativeAmount: paid, transcriptRoot: id("root"), turnCount: 2 };
    const result: WorkResult = { transcriptRoot: id("root"), fingerprintCommitment: id("fp"), evidenceHash: id("ev"), turns: 2, inputTokens: 30n, outputTokens: 20n, flopsUsed };
    const ctx = { chainId: 31337, contract: c.deployment.contracts.ComputeChannel };
    const agentSig = await devAccount(buyer).signTypedData(channelStateTypedData(ctx, state));
    const minerSig = await devAccount(miner).signTypedData(channelCloseTypedData(ctx, channelId, 1n, state.cumulativeAmount, result));
    if (cooperative) await c.send(miner, "ComputeChannel", "closeCooperative", [state, result, agentSig, minerSig]);
    else await c.send(miner, "ComputeChannel", "closeByMiner", [state, result, agentSig]);
    return channelId;
  };

  it("refunds unaccepted and undelivered sessions through the keeper", async () => {
    const ignored = await request();
    const failed = await request();
    await c.send(MINER, "SessionEscrow", "accept", [failed]);
    await until("acceptance", () => work(failed), (w) => w.status === "Accepted");
    expect(await get<MinerDetail>(`/v1/miners/${at(MINER)}`)).toMatchObject({ activeWork: 1, lockedExposure: (10n * E18).toString(), demo: true });
    await c.warp(15 * 60);
    await until("refund", () => Promise.all([work(ignored), work(failed)]), ([a, b]) => a!.status === "Refunded" && b!.status === "Refunded");
    const m = await until("liveness slash", () => get<MinerDetail>(`/v1/miners/${at(MINER)}`), (x) => x.slashes.length === 1 && x.activeWork === 0);
    expect(m).toMatchObject({ activeWork: 0, state: "Active", slashes: [{ liveness: true, workId: failed }] });
  }, 60_000);

  let good: Hex;
  let good2: Hex;
  let bad: Hex;
  it("shows settled channels with their split", async () => {
    good2 = await paidChannel(BUYER2, MINER, 50n * E18, 1000n, false);
    await until("close by the miner alone", () => work(good2), (x) => x.status === "Closing");
    await c.warp(params.channel.challengePeriod + 60);
    await until("finalised by the keeper", () => work(good2), (x) => x.status === "Settled");
    // After the wait, so that both works become final in the same reward epoch.
    good = await paidChannel(AGENT, MINER, 50n * E18, 1000n);
    bad = await paidChannel(AGENT, CHEAT, 10n * E18, 5000n);
    const w = await until("settlement", () => work(bad), (x) => x.status === "Settled");
    expect(w).toMatchObject({
      kind: "channel", proofStatus: "InWindow", amount: (10n * E18).toString(), modelId: "org/model", proof: { turns: 2, flopsUsed: "5000", coSigned: true },
      payment: { minerShare: (85n * E18 / 10n).toString(), auditShare: (E18 / 10n).toString(), networkShare: (14n * E18 / 10n).toString() },
    });
    expect(w.timeline.map((e) => e.name)).toEqual(expect.arrayContaining(["ChannelOpened", "ProofRecorded", "EvidenceCommitted", "PaymentSplit", "ChannelSettled"]));
  }, 60_000);

  it("drives an unanswered dispute to slash and refund", async () => {
    const dispute = await c.send(AGENT, "DisputeManager", "openDispute", [bad, 0, 0, 0n]);
    await until("dispute", () => work(bad), (w) => w.proofStatus === "Disputed");
    await c.warp(2 * HOUR + 60);
    await until("verdict", () => work(bad), (w) => w.disputes[0]?.status === "VerdictPending");
    expect((await get<MinerDetail>(`/v1/miners/${at(CHEAT)}`))).toMatchObject({ frozen: true, suspended: true });
    await c.warp(2 * DAY + 60);
    const w = await until("execution", () => work(bad), (x) => x.proofStatus === "Slashed");
    expect(w).toMatchObject({ disputes: [{ id: dispute, verdict: "Fraud", refunded: (10n * E18).toString() }], payment: { refunded: (10n * E18).toString(), frozen: false } });
    // Stakes are read live through a 3 s cache, so they can trail the index briefly.
    expect((await until("empty stake", () => get<MinerDetail>(`/v1/miners/${at(CHEAT)}`), (x) => x.stake === "0")).state).toBe("Ejected");
    expect(await get<NetworkStats>("/v1/stats")).toMatchObject({ minersActive: 1, minersSlashed: 1, disputesOpen: 0, operatorAdjudicated: true, channelsSettled: 3 });
  }, 60_000);

  it("releases exposure, posts the epoch root and serves claims the contract accepts", async () => {
    await c.send(AGENT, "StakingPool", "stake", [5n * E18]);
    expect(await until("stake", () => get<StakeView>(`/v1/stakes/${at(AGENT)}`), (x) => x.staked !== "0")).toMatchObject({ staked: (5n * E18).toString() });
    await c.warp(params.dispute.challengeWindow + DAY);
    const w = await until("exposure release", () => work(good), (x) => x.timeline.some((e) => e.name === "ExposureReleased"));
    expect(w.proofStatus).toBe("Final");
    const m = await get<MinerDetail>(`/v1/miners/${at(MINER)}`);
    expect(m).toMatchObject({ activeWork: 0, verifiedFlops: "2000", earnings: { held: "0", withdrawable: (85n * E18).toString() } });

    const overview = await until("epoch root", () => get<RewardsOverview>("/v1/rewards"), (r) => r.epochs.length > 0, 40_000);
    expect(overview.funded).toBe(true);
    const epoch = await get<EpochDetail>(`/v1/rewards/${overview.epochs[0]!.epoch}`);
    expect(epoch.allocations.map((a) => a.account).sort()).toEqual([at(MINER), at(AGENT), at(BUYER2)].sort());
    await until("released total", () => get<RewardsOverview>("/v1/rewards"), (r) => BigInt(epoch.total) <= BigInt(r.totalReleased));
    const works = epoch.allocations.find((a) => a.account === at(MINER))!;
    expect(works.roles).toMatchObject({ miner: works.amount, agent: "0" });

    const { items } = await get<Page<ClaimItem>>(`/v1/rewards/claims/${at(MINER)}`);
    expect(items).toMatchObject([{ epoch: epoch.epoch, claimed: false, amount: works.amount }]);
    await c.warp(2 * DAY + 60);
    const before = await c.read<bigint>("InferenceToken", "balanceOf", [at(MINER)]);
    await c.send(KEEPER, "RewardReserve", "claim", [BigInt(items[0]!.epoch), at(MINER), BigInt(items[0]!.amount), items[0]!.proof]);
    expect((await c.read<bigint>("InferenceToken", "balanceOf", [at(MINER)])) - before).toBe(BigInt(items[0]!.amount));
    await until("claimed flag", () => get<Page<ClaimItem>>(`/v1/rewards/claims/${at(MINER)}`), (p) => p.items[0]?.claimed === true);
    expect(good2).toMatch(/^0x/);
  }, 90_000);

  it("drops what a real chain rollback removed and follows the new chain", async () => {
    const count = async () => (await get<Page<WorkSummary>>("/v1/sessions?limit=100")).items.length;
    const before = await count();
    const snapshot = await c.client.snapshot();
    await request();
    await until("new session", count, (n) => n === before + 1);
    await c.client.revert({ id: snapshot });
    await c.warp(500);
    await c.client.mine({ blocks: 5 });
    await until("rollback", count, (n) => n === before);
    const status = await until("caught up", () => get<ServiceStatus>("/v1/status"), (x) => x.lagBlocks === 0);
    expect(status.reserveFunded).toBe(true);
  }, 60_000);
});
