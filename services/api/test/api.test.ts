import type { ChainReads } from "../src/chain-reads.js";
import { contractAbis, Indexer, openIndexDb, schema as t, type DbHandle } from "@infer/indexer";
import { buildRewardTree, verifyMerkleProof, rewardLeaf, type Hex, type Page, type WorkSummary } from "@infer/protocol";
import type { FastifyInstance } from "fastify";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { BaseError } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acct, DAY, deployment, E18, FakeChain, id, MODEL, openChannel, registerMiner, settleChannel } from "../../indexer/test/fake-chain.js";
import { buildApp } from "../src/app.js";
import { cached } from "../src/chain-reads.js";
import { schemasMatchApiTypes } from "../src/schemas.js";

const [m1, m2, agent, staker] = [acct(0xa1), acct(0xa2), acct(0xb1), acct(0xc1)];
let h: DbHandle;
let app: FastifyInstance;
const chain = new FakeChain();
let chainDown = false;
const reads: ChainReads = {
  head: async () => { if (chainDown) throw new BaseError("down"); return chain.blocks.length + 4; },
  miner: async () => { if (chainDown) throw new BaseError("down"); return { stake: 123n, lockedExposure: 7n, activeWork: 2 }; },
  stake: async (address) => ({ address, staked: "5", pendingUnstake: "0", withdrawableAt: null, earned: "1" }),
  rewards: async () => ({ reserveBalance: 0n, epochBudget: 9n, totalReleased: 10n, currentEra: 0, currentDailyRelease: 3n, currentEpoch: 4 }),
};
const get = async <T = Record<string, never>>(url: string, status = 200): Promise<T> => {
  const r = await app.inject({ url });
  expect(r.statusCode, `${url}: ${r.body}`).toBe(status);
  return r.json() as T;
};

beforeAll(async () => {
  h = await openIndexDb("pglite://memory");
  registerMiner(chain, m1);
  registerMiner(chain, m2);
  for (let i = 0; i < 7; i++) openChannel(chain, id(i), agent, i % 2 ? m1 : m2);
  settleChannel(chain, id(0), agent, m2);
  settleChannel(chain, id(1), agent, m1);
  const d = id("dispute");
  chain.emit("DisputeManager", "AuditReported", { workId: id(1), turnIndex: 0, pass: false, evidenceHash: id("e"), reason: "fingerprints differ", operatorAdjudicated: true });
  chain.emit("DisputeManager", "DisputeOpened", { disputeId: d, workId: id(1), challenger: staker, miner: m1, turnIndex: 0, claim: 4, bond: 5n, deadline: 99n });
  chain.emit("DisputeManager", "VerdictPosted", { disputeId: d, verdict: 1, evidenceHash: id("e"), reason: "wrong model", executableAt: 100n, operatorAdjudicated: true });
  chain.mine([
    { contract: "MinerRegistry", name: "MinerSlashed", args: { miner: m1, workId: id(1), amount: 10_000n * E18, liveness: false } },
    { contract: "MinerRegistry", name: "MinerEjected", args: { miner: m1, workId: id(1) } },
    { contract: "EarningsVault", name: "EarningsRefunded", args: { workId: id(1), agent, amount: 10n * E18 } },
    { contract: "DisputeManager", name: "DisputeResolved", args: { disputeId: d, workId: id(1), verdict: 1, slashed: 10_000n * E18, refunded: 10n * E18, bounty: 0n } },
  ]);
  chain.emit("SessionEscrow", "SessionRequested", {
    sessionId: id("s"), agent, preferredMiner: acct(0), modelHash: MODEL, maxLatencyMs: 1000, flops: 5n, confidential: false, fee: 9n,
    acceptDeadline: 10n, requestCommitment: id("c"),
  });
  const tree = buildRewardTree(1, [{ account: agent, amount: 4n }, { account: m2, amount: 6n }]);
  chain.emit("RewardReserve", "RootPosted", { epoch: 1n, root: tree.root, total: 10n, uri: "https://x.example/epochs/1", claimableAt: 50n });
  chain.emit("RewardReserve", "RewardPaid", { epoch: 1n, account: m2, amount: 6n });
  chain.emit("RewardReserve", "RootPosted", { epoch: 2n, root: id("other"), total: 10n, uri: "https://x.example/epochs/2", claimableAt: 50n });
  chain.emit("ComputeUnits", "ReservationCreated", { id: 3n, miner: m2, modelHash: MODEL, flopsPerHour: 1n, start: 1n, end: 2n, pricePerUnit: 3n, bondPerUnit: 1n, units: 100n });
  chain.emit("ComputeUnits", "TransferSingle", { operator: agent, from: acct(0), to: agent, id: 3n, value: 10n });
  chain.emit("HashlockEscrow", "Locked", { id: id("d"), sender: agent, recipient: m2, token: acct(3), amount: 2n, hashlock: id("h"), timeout: 99n });
  chain.emit("InferenceToken", "Transfer", { from: m2, to: agent, value: 10n ** 18n });
  const ix = new Indexer({ db: h.db, client: chain.client, deployment, abis: contractAbis, confirmDepth: 0 });
  await ix.init();
  await ix.tick();
  const z = "0";
  await h.db.insert(t.epochDocuments).values({
    epoch: 1, root: tree.root, createdAt: 1,
    document: {
      v: "infer/epoch/v1", chainId: 1, rewardReserve: acct(2), epoch: 1, start: 0, end: DAY, asOfBlock: 1, budget: "10", total: "10", unassigned: z, root: tree.root,
      split: { miners: 7500, verifiers: 1000, agents: 1000 }, method: { capMultiplier: 2, medianRate: null, neutralFunders: [], gasFunderCheck: false },
      allocations: [{ account: agent, amount: "4", roles: { miner: z, verifier: z, agent: "4" } }, { account: m2, amount: "6", roles: { miner: "6", verifier: z, agent: z } }],
      excluded: [{ workId: id(5), reason: "same first token funder" }],
    },
  });
  await h.db.insert(t.probes).values({ address: m2, endpoint: "https://x", demo: true, lastSeen: 77, checkedAt: 77, models: [{ modelId: "org/model-a", modelHash: MODEL, contextLength: 4096, toolCalls: true }] });
  app = await buildApp({ db: h.db, chain: reads, chainId: 4663, corsOrigin: ["https://web.example"], rateLimitPerMin: 10_000, validateResponses: true });
});
afterAll(async () => { await app.close(); await h.close(); });

describe("api", () => {
  it("keeps zod schemas and shared types in step", () => expect(schemasMatchApiTypes).toBe(true));

  it("counts requests per address as the last trusted proxy reports it", async () => {
    const statuses = async (trustProxyHops: number, forwarded: (i: number) => string) => {
      const a = await buildApp({ db: h.db, chain: reads, chainId: 4663, corsOrigin: [], rateLimitPerMin: 2, trustProxyHops });
      const out = [];
      for (let i = 1; i <= 4; i++) out.push((await a.inject({ url: "/v1/verifiers", headers: { "x-forwarded-for": forwarded(i) } })).statusCode);
      await a.close();
      return out;
    };
    // A caller can write anything on the left; the proxy adds the real address on the right.
    expect(await statuses(1, (i) => `203.0.113.${i}, 198.51.100.7`)).toEqual([200, 200, 429, 429]);
    expect(await statuses(1, (i) => `198.51.100.${i}`)).toEqual([200, 200, 200, 200]);
    expect(await statuses(0, (i) => `198.51.100.${i}`)).toEqual([200, 200, 429, 429]);
  });

  it("reports stats from events only", async () => {
    expect(await get("/v1/stats")).toMatchObject({
      minersActive: 1, minersDemo: 1, modelsServed: 1, channelsSettled: 2, sessionsSettled: 0, openRequests: 1, auditsFailed: 1, auditsPassed: 0,
      minersSlashed: 1, disputesOpen: 0, verifiedFlops: "0", paidToMiners: "0", operatorAdjudicated: true, inputTokens: "200",
    });
  });

  it("lists miners and shows details", async () => {
    const list = await get<Page<{ address: Hex; demo: boolean; state: string; stake: string }>>("/v1/miners");
    expect(list.items.map((m) => [m.address, m.demo, m.state, m.stake])).toEqual([[m2, true, "Active", (10_000n * E18).toString()], [m1, false, "Ejected", "0"]]);
    expect((await get<Page<unknown>>("/v1/miners?state=Active")).items).toHaveLength(1);
    expect(await get(`/v1/miners/${m2.toUpperCase().replace("0X", "0x")}`)).toMatchObject({
      address: m2, stake: "123", lockedExposure: "7", activeWork: 2, reportedLastSeen: 77, settledWork: 1,
      earnings: { held: (10n * E18 * 85n / 100n).toString(), withdrawable: "0", withdrawn: "0" },
    });
    const slashed = await get<{ earnings: unknown; slashes: unknown[]; disputes: unknown[] }>(`/v1/miners/${m1}`);
    expect(slashed).toMatchObject({ earnings: { held: "0", withdrawable: "0" }, slashes: [{ liveness: false }], disputes: [{ claim: "FailedAudit" }] });
    expect(await get(`/v1/miners/${acct(999)}`, 404)).toMatchObject({ error: { code: "not_found" } });
  });

  it("pages through work without gaps or repeats", async () => {
    const seen: string[] = [];
    let url = "/v1/channels?limit=3";
    for (let i = 0; i < 5; i++) {
      const p = await get<Page<WorkSummary>>(url);
      expect(p.items.length).toBeLessThanOrEqual(3);
      seen.push(...p.items.map((x) => x.id));
      if (!p.nextCursor) break;
      url = `/v1/channels?limit=3&cursor=${p.nextCursor}`;
    }
    expect(seen).toEqual([6, 5, 4, 3, 2, 1, 0].map(id));
    expect((await get<Page<WorkSummary>>(`/v1/channels?miner=${m1}`)).items.map((w) => w.id)).toEqual([5, 3, 1].map(id));
    expect((await get<Page<WorkSummary>>("/v1/sessions")).items.map((w) => [w.id, w.proofStatus])).toEqual([[id("s"), null]]);
    expect((await get<Page<WorkSummary>>("/v1/channels?status=Settled")).items.map((w) => [w.proofStatus, w.demo])).toEqual([["Slashed", false], ["InWindow", true]]);
  });

  it("shows one work with payment split, dispute and timeline, for both paths", async () => {
    const w = await get<{ payment: Record<string, string>; timeline: { name: string }[] }>(`/v1/sessions/${id(1)}`);
    expect(w).toMatchObject({ kind: "channel", proofStatus: "Slashed", modelId: "org/model-a", disputes: [{ verdict: "Fraud" }], audits: [{ pass: false }] });
    expect(BigInt(w.payment.minerShare!) + BigInt(w.payment.auditShare!) + BigInt(w.payment.networkShare!)).toBe(BigInt(w.payment.gross!));
    expect(w.timeline.map((e) => e.name)).toEqual(expect.arrayContaining(["ChannelOpened", "ProofRecorded", "DisputeOpened", "VerdictPosted", "DisputeResolved"]));
    expect(await get(`/v1/channels/${id(1)}`)).toEqual(w);
    expect(await get(`/v1/disputes/${id("dispute")}`)).toMatchObject({ status: "Resolved", hi: 3, timeline: [{ name: "DisputeOpened" }, { name: "VerdictPosted" }, { name: "DisputeResolved" }] });
  });

  it("serves rewards with proofs that verify, and excluded work with reasons", async () => {
    expect(await get("/v1/rewards")).toMatchObject({ funded: false, currentEpoch: 4, epochs: [{ epoch: 2 }, { epoch: 1, claimedTotal: "6" }] });
    expect(await get("/v1/rewards/1")).toMatchObject({ allocations: [{ account: agent, roles: { agent: "4" } }, { account: m2 }], excluded: [{ workId: id(5), reason: "same first token funder" }] });
    expect(await get("/v1/rewards/2")).toMatchObject({ allocations: [], excluded: [] });
    await get("/v1/rewards/3", 404);
    const claims = await get<Page<{ epoch: number; amount: string; proof: Hex[]; claimed: boolean }>>(`/v1/rewards/claims/${m2}`);
    expect(claims.items).toMatchObject([{ epoch: 1, amount: "6", claimed: true }]);
    const { root } = await get<{ root: Hex }>("/v1/rewards/1");
    expect(verifyMerkleProof(root, rewardLeaf(1, m2, 6n), claims.items[0]!.proof)).toBe(true);
    expect(await get<Page<unknown>>(`/v1/rewards/claims/${m1}`)).toEqual({ items: [], nextCursor: null });
  });

  it("answers every remaining list route with a valid shape", async () => {
    expect(await get("/v1/models")).toMatchObject({ items: [{ modelHash: MODEL, miners: 1, contextLength: 4096, toolCalls: true, demo: true, known: false }] });
    expect(await get("/v1/units")).toMatchObject({ items: [{ id: "3", demo: true, unitsTotal: "100" }] });
    expect(await get(`/v1/units/holdings/${agent}`)).toEqual({ items: [{ id: "3", units: "10", redemptions: [] }], nextCursor: null });
    expect(await get(`/v1/deals?account=${m2}`)).toMatchObject({ items: [{ state: "locked", preimage: null }] });
    expect(await get("/v1/audits?pass=false")).toMatchObject({ items: [{ reason: "fingerprints differ" }] });
    expect(await get("/v1/slashes")).toMatchObject({ items: [{ miner: m1 }] });
    expect(await get("/v1/verifiers")).toEqual({ items: [], nextCursor: null });
    expect(await get(`/v1/stakes/${staker}`)).toMatchObject({ staked: "5" });
    expect(await get(`/v1/accounts/${m2}`)).toMatchObject({ isMiner: true, isVerifier: false });
    const ev = await get<Page<{ contract: string }>>("/v1/events?limit=100");
    expect(ev.items.length).toBeGreaterThan(20);
    expect(ev.items.some((e) => e.contract === "InferenceToken")).toBe(false);
  });

  it("rejects bad input with the shared error shape", async () => {
    for (const url of ["/v1/miners?limit=101", "/v1/miners?limit=0", "/v1/channels?cursor=1;drop", "/v1/miners/0x12", "/v1/channels?status=nope", "/v1/events?contract=Nope"])
      expect(await get(url, 400)).toMatchObject({ error: { code: "invalid_parameter" } });
    expect(await get("/v1/nothing", 404)).toMatchObject({ error: { code: "not_found" } });
    expect((await app.inject({ method: "POST", url: "/v1/stats" })).statusCode).toBe(404);
  });

  it("allows only the configured web origin", async () => {
    const origin = async (o: string) => (await app.inject({ url: "/v1/stats", headers: { origin: o } })).headers["access-control-allow-origin"];
    expect(await origin("https://web.example")).toBe("https://web.example");
    expect(await origin("https://evil.example")).toBeUndefined();
  });

  it("says so when the chain cannot be read", async () => {
    chainDown = true;
    try {
      expect(await get(`/v1/miners/${m2}`, 502)).toMatchObject({ error: { code: "chain_unavailable" } });
      expect(await get("/v1/status")).toMatchObject({ chainHead: null, lagBlocks: null });
      await get("/v1/miners");
    } finally { chainDown = false; }
  });

  it("checks the configured services for /v1/status", async () => {
    const server = createServer((_q, r) => r.end(JSON.stringify({ ok: true })));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const b = await buildApp({ db: h.db, chain: reads, chainId: 4663, corsOrigin: true, rateLimitPerMin: 2, status: { services: [{ name: "gateway", url }, { name: "mcp", url: "http://127.0.0.1:1" }] } });
    const s = (await b.inject({ url: "/v1/status" })).json();
    expect(s).toMatchObject({ services: [{ name: "gateway", ok: true }, { name: "mcp", ok: false, latencyMs: null }], reserveFunded: false });
    expect(s.lagBlocks).toBe(5);
    await b.inject({ url: "/v1/status" });
    const limited = await b.inject({ url: "/v1/status" });
    expect([limited.statusCode, limited.json().error.code]).toEqual([429, "rate_limited"]);
    await b.close();
    server.close();
  });

  it("documents every route in OpenAPI", async () => {
    const doc = await get<{ openapi: string; paths: Record<string, { get: { parameters: { name: string }[]; responses: Record<string, { content: Record<string, { schema: { $ref: string } }> }> } }>; components: { schemas: Record<string, unknown> } }>("/v1/openapi.json");
    expect(doc.openapi).toBe("3.1.0");
    for (const p of ["stats", "miners", "miners/{address}", "models", "sessions", "sessions/{id}", "channels", "channels/{id}", "disputes", "disputes/{id}", "audits", "slashes",
      "verifiers", "stakes/{address}", "rewards", "rewards/{epoch}", "rewards/claims/{address}", "units", "units/holdings/{address}", "deals", "events", "accounts/{address}", "status"]) {
      const op = doc.paths[`/v1/${p}`]?.get;
      expect(op, p).toBeDefined();
      const ref = op!.responses["200"]!.content["application/json"]!.schema.$ref;
      expect(doc.components.schemas[ref.split("/").at(-1)!], ref).toBeDefined();
    }
    expect(doc.paths["/v1/miners"]!.get.parameters.map((p) => p.name)).toEqual(["limit", "cursor", "state", "model"]);
  });
});

it("cached() merges calls in flight and forgets failures", async () => {
  let n = 0;
  const f = cached(async (x: string) => { n++; if (x === "bad") throw new Error("x"); return x; }, 1000);
  await Promise.all([f("a"), f("a")]);
  expect(n).toBe(1);
  await expect(f("bad")).rejects.toThrow();
  await expect(f("bad")).rejects.toThrow();
  expect(n).toBe(3);
});
