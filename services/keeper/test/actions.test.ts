import { params } from "@infer/config";
import { contractAbis, Indexer, openIndexDb, schema as t, silentLogger, type ChainClient, type DbHandle } from "@infer/indexer";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acct, DAY, deployment, FakeChain, id, MODEL, openChannel, registerMiner, settleChannel } from "../../indexer/test/fake-chain.js";
import { collectActions } from "../src/actions.js";
import { loadKeeperEnv } from "../src/env.js";
import { Executor } from "../src/executor.js";
import { loadEpochInput } from "../src/epoch-input.js";

const [miner, agent, keeper] = [acct(0xa1), acct(0xb1), acct(0xee)];
let h: DbHandle;
let c: FakeChain;
beforeEach(async () => { h = await openIndexDb("pglite://memory"); c = new FakeChain(); registerMiner(c, miner); });
afterEach(() => h.close());
const index = async () => { const ix = new Indexer({ db: h.db, client: c.client, deployment, abis: contractAbis, confirmDepth: 0 }); await ix.init(); await ix.tick(); };
const due = async (at: number, withdraw = false) => (await collectActions(h.db, at, { keeper, withdraw })).map((a) => a.key);
const request = (sessionId: string) => c.emit("SessionEscrow", "SessionRequested", {
  sessionId, agent, preferredMiner: acct(0), modelHash: MODEL, maxLatencyMs: 1500, flops: 1n, confidential: false, fee: 5n, acceptDeadline: BigInt(c.time + 100), requestCommitment: id("c"),
});

describe("collectActions", () => {
  it("times out and finalises sessions only after their deadlines", async () => {
    request(id(1));
    const accept1 = c.time + 100 - 12;
    request(id(2));
    c.emit("SessionEscrow", "SessionAccepted", { sessionId: id(2), miner, acceptedAt: BigInt(c.time) });
    const accepted = c.time - 12;
    request(id(3));
    c.emit("SessionEscrow", "SessionAccepted", { sessionId: id(3), miner, acceptedAt: BigInt(c.time) });
    c.emit("SessionEscrow", "SessionSubmitted", { sessionId: id(3), miner, transcriptRoot: id("r"), coSigned: false });
    const submitted = c.time;
    await index();
    expect(await due(accept1)).toEqual([]);
    expect(await due(accept1 + 1)).toEqual([`SessionEscrow.timeout:${id(1)}`]);
    expect(await due(accepted + 602)).toEqual([`SessionEscrow.timeout:${id(1)}`]);
    expect(await due(accepted + 603)).toEqual([1, 2].map((n) => `SessionEscrow.timeout:${id(n)}`));
    expect(await due(submitted + DAY)).not.toContain(`SessionEscrow.finalize:${id(3)}`);
    expect(await due(submitted + DAY + 1)).toContain(`SessionEscrow.finalize:${id(3)}`);
  });

  it("covers channels, exposure and payouts", async () => {
    openChannel(c, id(1), agent, miner);
    const expiry = c.time - 12 + 5 * DAY;
    openChannel(c, id(2), agent, miner);
    c.emit("ComputeChannel", "ChannelClosing", { channelId: id(2), by: agent, nonce: 1n, cumulativeAmount: 1n, challengeEndsAt: BigInt(c.time + 3600) });
    const ends = c.time - 12 + 3600;
    openChannel(c, id(3), agent, miner);
    settleChannel(c, id(3), agent, miner);
    const window = c.time + params.dispute.challengeWindow;
    await index();
    expect(await due(ends)).toEqual([]);
    expect(await due(ends + 1)).toEqual([`ComputeChannel.finalizeClose:${id(2)}`]);
    expect((await due(expiry + params.channel.challengePeriod + 1)).filter((k) => k.startsWith("ComputeChannel"))).toEqual([`ComputeChannel.expire:${id(1)}`, `ComputeChannel.finalizeClose:${id(2)}`]);
    expect((await due(window)).filter((k) => k.startsWith("Earnings"))).toEqual([]);
    expect((await due(window + 1)).filter((k) => k.startsWith("Earnings"))).toEqual([`EarningsVault.releaseExposure:${id(3)}`]);
    expect((await due(window + 1, true)).filter((k) => k.startsWith("Earnings"))).toEqual([`EarningsVault.withdraw:${id(3)}`]);
    c.emit("EarningsVault", "EarningsFrozen", { workId: id(3), frozen: true });
    await index();
    expect((await due(window + 1, true)).filter((k) => k.startsWith("Earnings"))).toEqual([]);
  });

  it("refunds a missed redemption and pays out a proven one after its window", async () => {
    openChannel(c, id(1), agent, miner);
    settleChannel(c, id(1), agent, miner);
    c.emit("ComputeUnits", "ReservationCreated", { id: 1n, miner, modelHash: MODEL, flopsPerHour: 1n, start: 1n, end: 9_999_999_999n, pricePerUnit: 3n, bondPerUnit: 1n, units: 100n });
    const deliverBy = c.time + 1000;
    for (const n of [1, 2]) c.emit("ComputeUnits", "UnitsRedeemed", { id: 1n, redemptionId: id(`r${n}`), holder: agent, units: 1n, requestCommitment: id("c"), deliverBy: BigInt(deliverBy) });
    const [p] = await (await index(), h.db.select().from(t.proofs));
    c.emit("ComputeUnits", "DeliveryProven", { redemptionId: id("r2"), workId: id(1), challengeDeadline: BigInt(p!.challengeDeadline) });
    await index();
    const units = async (at: number) => (await due(at)).filter((k) => k.startsWith("ComputeUnits"));
    expect(await units(deliverBy)).toEqual([]);
    expect(await units(deliverBy + 1)).toEqual([`ComputeUnits.claimRefund:${id("r1")}`]);
    expect(await units(p!.challengeDeadline + 1)).toEqual([`ComputeUnits.claimRefund:${id("r1")}`, `ComputeUnits.settleDelivery:${id("r2")}`]);
  });

  it("moves disputes along: timeout, unavailable evidence, execution", async () => {
    openChannel(c, id(1), agent, miner);
    settleChannel(c, id(1), agent, miner);
    const d = id("d");
    c.emit("DisputeManager", "DisputeOpened", { disputeId: d, workId: id(1), challenger: agent, miner, turnIndex: 0, claim: 0, bond: 0n, deadline: BigInt(c.time + 1000) });
    const deadline = c.time - 12 + 1000;
    await index();
    expect(await due(deadline)).toEqual([]);
    expect(await due(deadline + 1)).toEqual([`DisputeManager.resolveTimeout:${d}`]);
    c.emit("EvidenceStore", "EvidenceUnavailable", { workId: id(1) });
    await index();
    expect(await due(c.time)).toEqual([`DisputeManager.resolveUnavailable:${d}`]);
    c.emit("DisputeManager", "VerdictPosted", { disputeId: d, verdict: 1, evidenceHash: id("e"), reason: "x", executableAt: 5_000_000_000n, operatorAdjudicated: true });
    await index();
    expect((await due(4_999_999_999)).filter((k) => k.startsWith("Dispute"))).toEqual([]);
    expect((await due(5_000_000_000)).filter((k) => k.startsWith("Dispute"))).toEqual([`DisputeManager.execute:${d}`]);
  });
});

describe("loadEpochInput", () => {
  it("collects works, pairs, funders and seats of the epoch", async () => {
    c.emit("InferenceToken", "Transfer", { from: acct(7), to: agent, value: 10n ** 18n });
    c.emit("VerifierRegistry", "VerifierApproved", { verifier: acct(5), approved: true });
    c.emit("VerifierRegistry", "VerifierRegistered", { verifier: acct(5), signingKey: acct(6), stake: 9n });
    openChannel(c, id(1), agent, miner);
    settleChannel(c, id(1), agent, miner);
    const deadline = c.time + params.dispute.challengeWindow;
    await index();
    const startTime = deadline - 7 * DAY - 100;
    const o = { deployment, startTime, neutralFunders: [], log: silentLogger };
    const i = await loadEpochInput(h.db, 7, o);
    expect(i.works).toMatchObject([{ id: id(1), miner, agent, paid: 10n ** 19n, flopsUsed: 1_000_000n, tokens: 150n, challengeDeadline: deadline }]);
    expect(i.pairs).toEqual([{ agent, miner }]);
    expect(i.verifiers).toEqual([acct(5)]);
    expect(i.tokenFunders.get(agent)).toBe(acct(7));
    expect(i.gasFunders).toBeNull();
    expect((await loadEpochInput(h.db, 6, o)).works).toEqual([]);
  });
});

describe("Executor", () => {
  const act = (key: string) => ({ key, contract: "SessionEscrow" as const, functionName: "timeout", args: [id(1)] });
  it("backs off from a failing action and still tries the others", async () => {
    let now = 0;
    const tried: string[] = [];
    const client = { simulateContract: async () => { tried.push("x"); throw new Error("node exploded"); } } as unknown as ChainClient;
    const ex = new Executor({ client, deployment, log: silentLogger, now: () => now });
    const account = {} as never;
    expect(await ex.runAll([act("a"), act("b")], account)).toMatchObject({ failed: 2 });
    expect(await ex.runAll([act("a"), act("c")], account)).toMatchObject({ skipped: 1, failed: 1 });
    now = 30_001;
    expect(await ex.runAll([act("a")], account)).toMatchObject({ failed: 1 });
    now += 30_001;
    expect(await ex.runAll([act("a")], account)).toMatchObject({ skipped: 1 });
    expect(tried).toHaveLength(4);
  });
});

it("environment: a signer key needs a public URL, and keys are never echoed", () => {
  const key = `0x${"ab".repeat(32)}`;
  const env = { DATABASE_URL: "pglite://memory", CHAIN_ID: "31337", RPC_URL: "http://127.0.0.1:1", DEPLOYMENTS_JSON: "{}", KEEPER_PRIVATE_KEY: key };
  expect(loadKeeperEnv({ ...env, REWARD_SIGNER_KEY: "", NEUTRAL_FUNDERS: `${acct(1)}, ${acct(2)}` })).toMatchObject({ NEUTRAL_FUNDERS: [acct(1), acct(2)], KEEPER_WITHDRAW: false });
  expect(() => loadKeeperEnv({ ...env, REWARD_SIGNER_KEY: key })).toThrow("KEEPER_PUBLIC_URL");
  expect(() => loadKeeperEnv({ ...env, KEEPER_PRIVATE_KEY: "0xabab" })).toThrow(/^(?!.*0xabab)/s);
});
