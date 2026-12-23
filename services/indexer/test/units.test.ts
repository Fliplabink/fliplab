import { buildRewardTree } from "@infer/protocol";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  fetchEpochDocuments, isPublicAddress, loadDeployment, loadEnv, lookupGasFunders, openIndexDb, probeMiners, proofStatus, safeGetJson,
  schema as t, verifyEpochDocument, type DbHandle, type EpochDocument, type ProofStatusInput,
} from "../src/index.js";
import { acct, deployment, id } from "./fake-chain.js";

describe("proofStatus", () => {
  const base: ProofStatusInput = { challengeDeadline: 100, settled: true, auditsPassed: 0, clearedEarly: false, disputes: [], now: 50 };
  it.each([
    [{ challengeDeadline: null }, null],
    [{ settled: false }, "Recorded"],
    [{}, "InWindow"],
    [{ now: 100 }, "InWindow"],
    [{ now: 101 }, "Final"],
    [{ auditsPassed: 1 }, "AuditedPass"],
    [{ clearedEarly: true }, "AuditedPass"],
    [{ auditsPassed: 1, now: 101 }, "Final"],
    [{ now: 101, disputes: [{ status: "VerdictPending", verdict: "Fraud" }] }, "Disputed"],
    [{ disputes: [{ status: "Resolved", verdict: "Frivolous" }] }, "InWindow"],
    [{ now: 101, disputes: [{ status: "Resolved", verdict: "Fraud" }, { status: "Bisecting", verdict: "None" }] }, "Slashed"],
  ] as [Partial<ProofStatusInput>, string | null][])("%j -> %s", (over, want) => expect(proofStatus({ ...base, ...over })).toBe(want));
});

describe("SSRF guard", () => {
  it("classifies addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "2002:7f00:1::", "64:ff9b::7f00:1", "not-an-ip"])
      expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) expect(isPublicAddress(ip), ip).toBe(true);
  });
  it("refuses plain http, literal private addresses, names that resolve to them, and credentials", async () => {
    const no = { allowPrivate: false };
    await expect(safeGetJson("http://example.com", no)).rejects.toThrow("https");
    await expect(safeGetJson("https://127.0.0.1/x", no)).rejects.toThrow("not public");
    await expect(safeGetJson("https://[::1]/x", no)).rejects.toThrow("not public");
    await expect(safeGetJson("https://2130706433/x", no)).rejects.toThrow("not public");
    await expect(safeGetJson("https://localhost/x", no)).rejects.toThrow("not public");
    await expect(safeGetJson("https://a:b@example.com", no)).rejects.toThrow("Credentials");
    await expect(safeGetJson("file:///etc/passwd", { allowPrivate: true })).rejects.toThrow("https");
  });
});

function epochDocument(epoch: number, over: Partial<EpochDocument> = {}): EpochDocument {
  const allocations = [{ account: acct(1), amount: "7", roles: { miner: "5", verifier: "0", agent: "2" } }];
  const { root } = buildRewardTree(epoch, [{ account: acct(1), amount: 7n }]);
  return {
    v: "infer/epoch/v1", chainId: 31337, rewardReserve: acct(2), epoch, start: 0, end: 86400, asOfBlock: 1, budget: "10", total: "7", unassigned: "3",
    root, split: { miners: 7500, verifiers: 1000, agents: 1000 }, method: { capMultiplier: 2, medianRate: null, neutralFunders: [], gasFunderCheck: false },
    allocations, excluded: [], ...over,
  };
}

describe("epoch documents", () => {
  it("accepts a consistent file and rejects any edit", () => {
    const d = epochDocument(4);
    const expectOk = { epoch: 4, root: d.root };
    expect(verifyEpochDocument(d, expectOk)).toEqual(d);
    expect(() => verifyEpochDocument({ ...d, allocations: [{ ...d.allocations[0], amount: "8" }] }, expectOk)).toThrow("Role amounts");
    expect(() => verifyEpochDocument({ ...d, allocations: [{ account: acct(1), amount: "8", roles: { miner: "6", verifier: "0", agent: "2" } }] }, expectOk)).toThrow("Merkle root");
    expect(() => verifyEpochDocument({ ...d, total: "8" }, expectOk)).toThrow("total");
    expect(() => verifyEpochDocument(d, { epoch: 5, root: d.root })).toThrow("another epoch");
  });
});

describe("off-chain lookups", () => {
  let server: Server;
  let base: string;
  let h: DbHandle;
  const answers: Record<string, unknown> = {};
  beforeAll(async () => {
    h = await openIndexDb("pglite://memory");
    server = createServer((req, res) => {
      const u = new URL(req.url!, "http://x");
      const a = answers[u.pathname + (u.searchParams.get("action") ?? "")];
      if (a === "redirect") { res.writeHead(302, { location: `${base}/m1/info` }); return res.end(); }
      res.writeHead(a ? 200 : 404).end(JSON.stringify(a ?? {}));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { server.close(); await h.close(); });

  it("records demo flags, keeps them when a miner goes away, and ignores impostors", async () => {
    const row = (n: number, path: string) => ({ address: acct(n), endpoint: base + path, tier: 0, state: "Active" as const, stake: "1", capacityGn: "1", registeredAt: 1, seq: n });
    await h.db.insert(t.miners).values([row(1, "/m1/"), row(2, "/m2"), row(3, "/m3")]);
    answers["/m1/info"] = { miner: acct(1), demo: true, demoLabel: "Demo miner", models: [{ modelId: "a", modelHash: id("m"), contextLength: 2048, toolCalls: true }], tier: "SOFT" };
    answers["/m2/info"] = { miner: acct(1), demo: false, models: [] };
    answers["/m3/info"] = "redirect";
    expect(await probeMiners({ db: h.db, allowPrivate: true, now: () => 500 })).toBe(1);
    delete answers["/m1/info"];
    expect(await probeMiners({ db: h.db, allowPrivate: true, now: () => 600 })).toBe(0);
    const rows = Object.fromEntries((await h.db.select().from(t.probes)).map((r) => [r.address, r]));
    expect(rows[acct(1)]).toMatchObject({ demo: true, demoLabel: "Demo miner", lastSeen: 500, checkedAt: 600, error: "HTTP 404" });
    expect(rows[acct(1)]!.models[0]).toMatchObject({ contextLength: 2048, toolCalls: true });
    expect(rows[acct(2)]).toMatchObject({ demo: false, lastSeen: null, error: "Endpoint answers for another miner" });
    expect(rows[acct(3)]).toMatchObject({ lastSeen: null, error: "HTTP 302" });
    expect(await probeMiners({ db: h.db, allowPrivate: true, onlyNew: true })).toBe(0);
  });

  it("stores a posted epoch file only when it matches the on-chain root", async () => {
    const good = epochDocument(1);
    answers["/epochs/1"] = good;
    answers["/epochs/2"] = epochDocument(2, { total: "9" });
    const row = (epoch: number, root: string) => ({ epoch, root: root as `0x${string}`, total: "7", uri: `${base}/epochs/${epoch}`, postedAt: 1, claimableAt: 2 });
    await h.db.insert(t.epochs).values([row(1, good.root), row(2, epochDocument(2).root)]);
    expect(await fetchEpochDocuments({ db: h.db, allowPrivate: true })).toBe(1);
    expect((await h.db.select().from(t.epochDocuments)).map((d) => d.epoch)).toEqual([1]);
  });

  it("finds the first gas funder across normal and internal transfers", async () => {
    const tx = (from: string, timeStamp: string, over = {}) => ({ from, to: acct(1), value: "5", timeStamp, isError: "0", ...over });
    answers["/apitxlist"] = { status: "1", result: [tx(acct(7), "10", { isError: "1" }), tx(acct(8), "20", { value: "0" }), tx(acct(9), "30")] };
    answers["/apitxlistinternal"] = { status: "1", result: [tx(acct(6), "25")] };
    await lookupGasFunders(h.db, `${base}/api`, [acct(1)]);
    expect((await h.db.select().from(t.gasFunders)).map((r) => [r.account, r.funder])).toEqual([[acct(1), acct(6)]]);
  });
});

describe("configuration", () => {
  const env = { DATABASE_URL: "pglite://memory", CHAIN_ID: "31337", RPC_URL: "http://127.0.0.1:1", DEPLOYMENTS_JSON: JSON.stringify(deployment) };
  it("validates and never echoes values", () => {
    expect(loadEnv({ ...env, START_BLOCK: "", CONFIRM_DEPTH: "0" })).toMatchObject({ CONFIRM_DEPTH: 0, START_BLOCK: undefined });
    try { loadEnv({ ...env, DATABASE_URL: "mysql://user:secret@host" }); expect.unreachable(); } catch (e) {
      expect(String(e)).toContain("DATABASE_URL");
      expect(String(e)).not.toContain("secret");
    }
    expect(() => loadDeployment(env.DEPLOYMENTS_JSON, 4663)).toThrow("chain 31337");
    expect(loadDeployment(env.DEPLOYMENTS_JSON, 31337).startBlock).toBe(1);
  });
});
