import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { syncHealth } from "../src/service.js";
import { contractAbis, Indexer, openIndexDb, schema as t, type DbHandle } from "../src/index.js";
import { acct, DAY, deployment, E18, FakeChain, id, MODEL, openChannel, registerMiner, settleChannel } from "./fake-chain.js";

const miner = acct(0xa1);
const agent = acct(0xb1);
let h: DbHandle;
let chain: FakeChain;
const make = (o: Partial<ConstructorParameters<typeof Indexer>[0]> = {}) =>
  new Indexer({ db: h.db, client: chain.client, deployment, abis: contractAbis, confirmDepth: 2, ...o });
const dump = async () => {
  const out: Record<string, unknown> = {};
  for (const table of t.projectionTables) {
    const rows = await h.db.select().from(table as typeof t.works);
    out[String((table as unknown as Record<symbol, string>)[Symbol.for("drizzle:Name")])] = rows.map((r) => JSON.stringify(r)).sort();
  }
  return out;
};

beforeEach(async () => { h = await openIndexDb("pglite://memory"); chain = new FakeChain(); });
afterEach(() => h.close());

describe("indexer", () => {
  it("projects a channel from open to paid out and is idempotent", async () => {
    registerMiner(chain, miner);
    openChannel(chain, id(1), agent, miner);
    settleChannel(chain, id(1), agent, miner);
    const ix = make();
    await ix.init();
    const r = await ix.tick();
    expect(r).toMatchObject({ indexed: 3, head: 3, confirmed: 1, newEvents: 7, reorgTo: null });
    const [w] = await h.db.select().from(t.works);
    expect(w).toMatchObject({ kind: "channel", status: "Settled", amount: (10n * E18).toString(), agent, miner, modelHash: MODEL });
    const [p] = await h.db.select().from(t.payments);
    expect(BigInt(p!.minerShare) + BigInt(p!.auditShare) + BigInt(p!.networkShare)).toBe(10n * E18);
    const before = await dump();
    expect(await ix.tick()).toMatchObject({ newEvents: 0 });
    const again = make();
    await again.init();
    expect(await again.tick()).toMatchObject({ newEvents: 0, indexed: 3 });
    expect(await dump()).toEqual(before);
    expect((await h.db.select().from(t.events)).every((e) => e.contract === "MinerRegistry" || e.workId === id(1))).toBe(true);
  });

  it("follows a reorg: orphaned events disappear and projections match a fresh index", async () => {
    registerMiner(chain, miner);
    openChannel(chain, id(1), agent, miner);
    const fork = chain.mine();
    const ix = make();
    await ix.init();
    await ix.tick();
    settleChannel(chain, id(1), agent, miner);
    chain.emit("MinerRegistry", "MinerSlashed", { miner, workId: id(1), amount: 5n * E18, liveness: true });
    await ix.tick();
    expect(await h.db.select().from(t.slashes)).toHaveLength(1);

    chain.reorg(fork);
    openChannel(chain, id(2), agent, miner);
    for (let i = 0; i < 3; i++) chain.mine();
    const r = await ix.tick();
    expect(r).toMatchObject({ reorgTo: fork, indexed: 7 });
    expect(await h.db.select().from(t.slashes)).toHaveLength(0);
    expect(await h.db.select().from(t.proofs)).toHaveLength(0);
    const works = await h.db.select().from(t.works).orderBy(asc(t.works.seq));
    expect(works.map((w) => [w.id, w.status])).toEqual([[id(1), "Open"], [id(2), "Open"]]);
    const [m] = await h.db.select().from(t.miners);
    expect(m!.stake).toBe((10_000n * E18).toString());
    const [s] = await h.db.select().from(t.syncState);
    expect(s).toMatchObject({ reorgs: 1, indexedBlock: 7, confirmedBlock: 5 });

    const afterReorg = await dump();
    const h2 = await openIndexDb("pglite://memory");
    try {
      const fresh = new Indexer({ db: h2.db, client: chain.client, deployment, abis: contractAbis, confirmDepth: 2 });
      await fresh.init();
      await fresh.tick();
      const keep = h;
      h = h2;
      expect(await dump()).toEqual(afterReorg);
      h = keep;
    } finally { await h2.close(); }
  });

  it("survives a reorg that is deeper than the confirmation depth", async () => {
    registerMiner(chain, miner);
    const ix = make();
    await ix.init();
    for (let i = 0; i < 8; i++) { openChannel(chain, id(i), agent, miner); await ix.tick(); }
    chain.reorg(2);
    for (let i = 0; i < 12; i++) chain.mine();
    expect(await ix.tick()).toMatchObject({ reorgTo: 2, indexed: 14, confirmed: 12 });
    expect(await h.db.select().from(t.works)).toHaveLength(1);
    chain.reorg(0);
    chain.mine();
    chain.mine();
    // The head is lower than the cursor but stored hashes already differ.
    expect(await ix.tick()).toMatchObject({ reorgTo: 0, indexed: 2 });
    expect(await h.db.select().from(t.miners)).toHaveLength(0);
  });

  it("waits when the RPC node is merely behind", async () => {
    registerMiner(chain, miner);
    openChannel(chain, id(1), agent, miner);
    chain.mine();
    const ix = make();
    await ix.init();
    await ix.tick();
    const all = chain.blocks;
    chain.blocks = all.slice(0, 2);
    // Block 1 was never a range end, but it holds events, so its hash is stored and still matches.
    expect(await ix.tick()).toMatchObject({ reorgTo: null, indexed: 3, head: 1 });
    chain.blocks = all;
    expect(await ix.tick()).toMatchObject({ reorgTo: null, indexed: 3, head: 3 });
  });

  it("refetches when the chain changes while logs are being read", async () => {
    registerMiner(chain, miner);
    openChannel(chain, id(1), agent, miner);
    const ix = make();
    await ix.init();
    chain.onGetLogs = () => { chain.onGetLogs = null; chain.reorg(1); openChannel(chain, id(9), agent, miner); };
    await ix.tick();
    expect((await h.db.select().from(t.works)).map((w) => w.id)).toEqual([id(9)]);
  });

  it("shrinks the block range when the RPC refuses it and still covers every block", async () => {
    for (let i = 0; i < 40; i++) openChannel(chain, id(i), agent, miner);
    chain.maxRange = 7;
    const ix = make({ maxRange: 1000 });
    await ix.init();
    expect(await ix.tick()).toMatchObject({ indexed: 40, newEvents: 40 });
    expect(await h.db.select().from(t.works)).toHaveLength(40);
  }, 20_000);

  it("rebuilds the same projections from raw events", async () => {
    registerMiner(chain, miner);
    openChannel(chain, id(1), agent, miner);
    settleChannel(chain, id(1), agent, miner);
    chain.emit("StakingPool", "Staked", { account: agent, amount: 7n });
    const ix = make();
    await ix.init();
    await ix.tick();
    const before = await dump();
    await h.db.update(t.works).set({ status: "Open" });
    await h.db.delete(t.stakes);
    await ix.rebuild();
    expect(await dump()).toEqual(before);
  });

  it("keeps only the first funder of an account, however many transfers there are", async () => {
    registerMiner(chain, miner);
    const spam = (from: number, n: number) => chain.mine(Array.from({ length: n }, () => ({ contract: "InferenceToken" as const, name: "Transfer", args: { from: acct(from), to: agent, value: E18 } })));
    for (let i = 0; i < 20; i++) spam(7 + i, 50);
    openChannel(chain, id(1), agent, miner);
    const ix = make();
    await ix.init();
    chain.calls.getBlock = 0;
    expect(await ix.tick()).toMatchObject({ newEvents: 3, indexed: 22 });
    expect(chain.calls.getBlock).toBeLessThan(8);
    expect((await h.db.select().from(t.events)).map((e) => e.contract)).toEqual(["MinerRegistry", "MinerRegistry", "ComputeChannel"]);
    expect(await h.db.select().from(t.tokenFunders)).toEqual([{ account: agent, funder: acct(7), seq: 2_000_000 }]);
  });

  it("a reorg of token transfers alone changes the funders and replays nothing", async () => {
    registerMiner(chain, miner);
    chain.emit("InferenceToken", "Transfer", { from: acct(7), to: agent, value: E18 });
    const ix = make();
    await ix.init();
    await ix.tick();
    chain.emit("InferenceToken", "Transfer", { from: acct(8), to: miner, value: E18 });
    chain.emit("InferenceToken", "Transfer", { from: acct(9), to: agent, value: E18 });
    await ix.tick();
    // A mark that a replay would wipe out.
    await h.db.update(t.miners).set({ endpoint: "mark" });
    chain.reorg(2);
    chain.emit("InferenceToken", "Transfer", { from: acct(6), to: miner, value: E18 });
    chain.mine();
    expect(await ix.tick()).toMatchObject({ reorgTo: 2, newEvents: 0 });
    expect(Object.fromEntries((await h.db.select().from(t.tokenFunders)).map((x) => [x.account, x.funder]))).toEqual({ [agent]: acct(7), [miner]: acct(6) });
    expect((await h.db.select().from(t.miners))[0]!.endpoint).toBe("mark");
    await ix.rebuild();
    expect(await h.db.select().from(t.tokenFunders)).toHaveLength(2);
    expect((await h.db.select().from(t.miners))[0]!.endpoint).not.toBe("mark");
  });

  it("starts over when the deployment changes", async () => {
    registerMiner(chain, miner);
    const ix = make();
    await ix.init();
    await ix.tick();
    const moved = make({ deployment: { ...deployment, contracts: { ...deployment.contracts, SpendVault: acct(0xdead) } } });
    await moved.init();
    expect(await h.db.select().from(t.miners)).toHaveLength(0);
    await moved.tick();
    expect(await h.db.select().from(t.miners)).toHaveLength(1);
  });
});

it("is healthy but not ready during a first sync that moves on", () => {
  const h = (progressAt: number | null, lastTickAt: number | null) => syncHealth({ now: 1_000_000, startedAt: 960_000, progressAt, lastTickAt, limit: 60_000 });
  expect(h(null, null)).toEqual({ ok: true, ready: false, syncing: true });
  expect(h(990_000, null)).toEqual({ ok: true, ready: false, syncing: true });
  expect(h(930_000, null)).toEqual({ ok: false, ready: false, syncing: true });
  expect(h(990_000, 990_000)).toEqual({ ok: true, ready: true, syncing: false });
  expect(h(930_000, 930_000)).toEqual({ ok: false, ready: false, syncing: false });
});

describe("projections", () => {
  const run = async () => { const ix = make(); await ix.init(); await ix.tick(); };

  it("tracks a dispute through bisection, verdict, overturn and resolution", async () => {
    registerMiner(chain, miner);
    openChannel(chain, id(1), agent, miner);
    settleChannel(chain, id(1), agent, miner);
    const d = id("dispute");
    chain.emit("DisputeManager", "DisputeOpened", { disputeId: d, workId: id(1), challenger: agent, miner, turnIndex: 1, claim: 0, bond: 0n, deadline: 5n });
    chain.emit("DisputeManager", "BisectionStarted", { disputeId: d, lo: 0, hi: 3, deadline: 6n });
    chain.emit("DisputeManager", "BisectionNarrowed", { disputeId: d, lo: 2, hi: 3, deadline: 7n });
    chain.emit("DisputeManager", "DisputeResponded", { disputeId: d, turnIndex: 2, fingerprintHash: id("f") });
    chain.emit("DisputeManager", "VerdictPosted", { disputeId: d, verdict: 1, evidenceHash: id("e"), reason: "wrong\u0000 model", executableAt: 9n, operatorAdjudicated: true });
    await run();
    let [row] = await h.db.select().from(t.disputes);
    expect(row).toMatchObject({ status: "VerdictPending", verdict: "Fraud", lo: 2, hi: 3, turnIndex: 2, reason: "wrong model", workId: id(1) });
    chain.emit("DisputeManager", "VerdictOverturned", { disputeId: d, verdict: 2, evidenceHash: id("e2"), reason: "public evidence" });
    chain.emit("DisputeManager", "DisputeResolved", { disputeId: d, workId: id(1), verdict: 2, slashed: 0n, refunded: 0n, bounty: 0n });
    await run();
    [row] = await h.db.select().from(t.disputes);
    expect(row).toMatchObject({ status: "Resolved", verdict: "Frivolous", overturned: { reason: "public evidence", verdict: "Frivolous" } });
    const timeline = await h.db.select().from(t.events).where(eq(t.events.disputeId, d));
    expect(timeline).toHaveLength(7);
    expect(timeline.every((e) => e.workId === id(1))).toBe(true);
  });

  it("takes the signer of a vault session from DelegateSpent in either order", async () => {
    const req = (sessionId: string) => ({
      sessionId, agent, preferredMiner: acct(0), modelHash: MODEL, maxLatencyMs: 1000, flops: 1n, confidential: false, fee: 5n,
      acceptDeadline: 2n ** 64n - 1n, requestCommitment: id("c"),
    });
    const spent = (workId: string) => ({ owner: agent, delegate: acct(0xde), workId, amount: 5n });
    chain.emit("SpendVault", "DelegateSpent", spent(id(1)));
    chain.emit("SessionEscrow", "SessionRequested", req(id(1)));
    chain.emit("SessionEscrow", "SessionRequested", req(id(2)));
    chain.emit("SpendVault", "DelegateSpent", spent(id(2)));
    chain.emit("SessionEscrow", "SessionRequested", req(id(3)));
    await run();
    const rows = await h.db.select().from(t.sessions).orderBy(asc(sql`seq`));
    expect(rows.map((r) => r.signer)).toEqual([acct(0xde), acct(0xde), agent]);
    expect(rows[0]!.acceptDeadline).toBe(Number.MAX_SAFE_INTEGER);
    expect(rows[0]!.preferredMiner).toBeNull();
  });

  it("tracks unit transfers, single and batch", async () => {
    const [a, b, zero] = [acct(1), acct(2), acct(0)];
    chain.emit("ComputeUnits", "ReservationCreated", { id: 1n, miner, modelHash: MODEL, flopsPerHour: 1n, start: 1n, end: 2n, pricePerUnit: 3n, bondPerUnit: 1n, units: 100n });
    chain.emit("ComputeUnits", "UnitsBought", { id: 1n, buyer: a, units: 10n, paid: 30n });
    chain.emit("ComputeUnits", "TransferSingle", { operator: a, from: zero, to: a, id: 1n, value: 10n });
    chain.emit("ComputeUnits", "TransferBatch", { operator: a, from: a, to: b, ids: [1n], values: [4n] });
    chain.emit("ComputeUnits", "UnitsRedeemed", { id: 1n, redemptionId: id("r"), holder: b, units: 1n, requestCommitment: id("c"), deliverBy: 99n });
    chain.emit("ComputeUnits", "TransferSingle", { operator: b, from: b, to: zero, id: 1n, value: 1n });
    chain.emit("ComputeUnits", "RedemptionFailed", { redemptionId: id("r"), refund: 3n, bond: 1n });
    await run();
    expect(Object.fromEntries((await h.db.select().from(t.holdings)).map((x) => [x.account, x.units]))).toEqual({ [a]: "6", [b]: "3" });
    expect((await h.db.select().from(t.redemptions))[0]!.state).toBe("failed");
  });

  it("handles rewards, deals, verifiers and first funders", async () => {
    chain.emit("InferenceToken", "Transfer", { from: acct(9), to: agent, value: 1n });
    chain.emit("InferenceToken", "Transfer", { from: acct(8), to: agent, value: E18 });
    chain.emit("InferenceToken", "Transfer", { from: acct(7), to: agent, value: E18 });
    chain.emit("VerifierRegistry", "VerifierApproved", { verifier: acct(5), approved: true });
    chain.emit("VerifierRegistry", "VerifierRegistered", { verifier: acct(5), signingKey: acct(6), stake: 9n });
    chain.emit("RewardReserve", "RootPosted", { epoch: 3n, root: id("r1"), total: 10n, uri: "u", claimableAt: 5n });
    chain.emit("RewardReserve", "RootCancelled", { epoch: 3n, reason: "bad" });
    chain.emit("RewardReserve", "RootPosted", { epoch: 3n, root: id("r2"), total: 11n, uri: "u2", claimableAt: 6n });
    chain.emit("RewardReserve", "RewardPaid", { epoch: 3n, account: agent, amount: 4n });
    chain.emit("HashlockEscrow", "Locked", { id: id("d"), sender: agent, recipient: miner, token: acct(3), amount: 2n, hashlock: id("h"), timeout: BigInt(chain.time + DAY) });
    chain.emit("HashlockEscrow", "Claimed", { id: id("d"), preimage: id("p") });
    await run();
    expect((await h.db.select().from(t.tokenFunders)).map((x) => x.funder)).toEqual([acct(8)]);
    expect((await h.db.select().from(t.verifiers))[0]).toMatchObject({ approved: true, registered: true, stake: "9" });
    expect((await h.db.select().from(t.epochs))[0]).toMatchObject({ root: id("r2"), cancelled: false, cancelReason: null, claimedTotal: "4" });
    expect((await h.db.select().from(t.deals))[0]).toMatchObject({ state: "claimed", preimage: id("p") });
  });
});
