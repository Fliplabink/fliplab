import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recoverAddress } from "viem";
import * as P from "./index.js";
import type { Hex } from "./index.js";

const kat = (name: string) => JSON.parse(readFileSync(new URL(`../kats/${name}.json`, import.meta.url), "utf8"));
const ctxOf = (k: { chainId: number; verifyingContract: Hex }) => ({ chainId: k.chainId, contract: k.verifyingContract });

describe("known-answer tests", () => {
  it("transcript leaf", () => {
    const { cases } = kat("transcript-leaf");
    expect(cases.length).toBe(9);
    for (const c of cases) {
      expect(P.transcriptLeaf(P.entryFromJson(c.entry))).toBe(c.leaf);
      expect(P.entryToJson(P.entryFromJson(c.entry))).toEqual(c.entry);
    }
  });
  it("merkle roots and proofs", () => {
    const k = kat("merkle");
    expect(P.merkleRoot([])).toBe(k.emptyRoot);
    for (const c of k.cases) {
      expect(P.merkleRoot(c.leaves)).toBe(c.root);
      c.leaves.forEach((leaf: Hex, i: number) => {
        expect(P.merkleProof(c.leaves, i)).toEqual(c.proofs[i]);
        expect(P.verifyMerkleProof(c.root, leaf, c.proofs[i])).toBe(true);
        if (c.count > 1) expect(P.verifyMerkleProof(c.root, c.leaves[(i + 1) % c.count], c.proofs[i])).toBe(false);
      });
    }
  });
  it("EIP-712 digests and signatures", async () => {
    const n = (o: any, ...keys: string[]) => ({ ...o, ...Object.fromEntries(keys.map((k) => [k, BigInt(o[k])])) });
    const checks: Record<string, (k: any) => Hex> = {
      "channel-state": (k) => P.channelStateDigest(ctxOf(k), P.channelStateFromJson(k.state)),
      "session-result": (k) => P.sessionResultDigest(ctxOf(k), k.sessionId, P.workResultFromJson(k.result)),
      "channel-close": (k) => P.channelCloseDigest(ctxOf(k), k.channelId, BigInt(k.nonce), BigInt(k.cumulativeAmount), P.workResultFromJson(k.result)),
      verdict: (k) => P.verdictDigest(ctxOf(k), k.verdict),
      "transcript-leaf-signature": (k) => P.transcriptLeafDigest(ctxOf(k), k.leaf),
      unavailable: (k) => P.unavailableDigest(ctxOf(k), k.workId, BigInt(k.deadline)),
      delivery: (k) => P.deliveryDigest(ctxOf(k), k.redemptionId),
      "request-auth": (k) => P.requestAuthDigest(ctxOf(k), n(k.auth, "nonce", "expiresAt")),
      "evidence-upload": (k) => P.uploadDigest(ctxOf(k), n(k.upload, "expiresAt")),
      "market-message": (k) => P.marketMessageDigest(ctxOf(k), n(k.message, "nonce", "sentAt")),
    };
    for (const [name, digest] of Object.entries(checks)) {
      const k = kat(name);
      expect(digest(k), name).toBe(k.digest);
      expect((await recoverAddress({ hash: k.digest, signature: k.signature })).toLowerCase(), name).toBe(k.signer);
    }
    const close = kat("channel-close");
    expect(P.workResultHash(P.workResultFromJson(close.result))).toBe(close.resultHash);
  });
  it("canonical JSON", () => {
    for (const c of kat("canonical-json").cases) {
      expect(P.canonicalJson(c.value)).toBe(c.canonical);
      expect(P.bytesToHex(P.canonicalBytes(c.value))).toBe(c.utf8Hex);
      expect(P.canonicalHash(c.value)).toBe(c.keccak256);
      expect(P.sha256Hex(P.canonicalBytes(c.value))).toBe(c.sha256);
    }
  });
  it("evidence bundle", () => {
    const k = kat("evidence");
    const built = P.buildEvidence(k.bundle);
    expect(new TextDecoder().decode(built.bytes)).toBe(k.canonical);
    expect(built.hash).toBe(k.evidenceHash);
    const r = P.verifyEvidence(built.bytes, { evidenceHash: k.evidenceHash, transcriptRoot: k.transcriptRoot, fingerprintCommitment: k.fingerprintCommitment, turns: 2 });
    expect(r.problems).toEqual([]);
    expect(r.leaves).toEqual(k.leaves);
    expect(r.entries.map(P.entryToJson)).toEqual(k.entries);
  });
  it("rewards, hashlock, ids, prices, compute", () => {
    const k = kat("rewards");
    const t = P.buildRewardTree(k.epoch, [...k.claims].reverse().map((c: any) => ({ account: c.account, amount: BigInt(c.amount) })));
    expect(t.root).toBe(k.root);
    expect(t.total.toString()).toBe(k.total);
    expect(t.claims.map((c) => ({ ...c, amount: c.amount.toString() }))).toEqual(k.claims);
    for (const c of kat("hashlock").cases) {
      expect(P.hashlockOf(c.preimage)).toBe(c.hashlock);
      expect(P.verifyPreimage(c.hashlock, c.preimage)).toBe(true);
    }
    const i = kat("ids");
    expect(P.workId(i.chainId, i.contract, i.agent, BigInt(i.nonce))).toBe(i.workId);
    expect(P.auditDisputeId(i.auditWorkId, i.auditTurnIndex)).toBe(i.auditDisputeId);
    for (const p of i.prices) expect(P.turnCost(p.inputTokens, p.outputTokens, BigInt(p.priceInPerM), BigInt(p.priceOutPerM)).toString()).toBe(p.cost);
    expect(P.estimateFlops(BigInt(i.flops.parameters), i.flops.inputTokens, i.flops.outputTokens).toString()).toBe(i.flops.flopsUsed);
  });
});

describe("edge cases", () => {
  it("refuses values canonical JSON cannot carry", () => {
    for (const v of [0.5, NaN, 2 ** 53, 1n, () => 1, [undefined]]) expect(() => P.canonicalJson(v)).toThrow();
    expect(P.canonicalJson({ a: undefined, b: -0 })).toBe('{"b":0}');
    expect(P.canonicalJson("\ud800")).toBe('"\\ud800"');
  });
  it("wire form turns decimals into text", () => {
    expect(P.toWire({ temperature: 0.7, top_p: 1, tiny: 1e-7, big: 1e21, neg: -1.5e-3, x: undefined })).toEqual({
      temperature: "0.7", top_p: 1, tiny: "0.0000001", big: "1000000000000000000000", neg: "-0.0015",
    });
    expect(P.normalDecimal("0.70")).toBe("0.7");
    expect(P.normalDecimal("-0.0")).toBe("0");
    expect(() => P.normalDecimal("1e3")).toThrow();
  });
  it("canonical turn objects", () => {
    const calls = [{ id: "c", type: "function", function: { name: "ls", arguments: "{}" } }];
    const r = P.turnRequest({
      model: "m", stream: true, max_tokens: 5, temperature: "0.70",
      messages: [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }, { role: "assistant", content: null, tool_calls: calls }, { role: "tool", tool_call_id: "c", content: "ok" }],
      tools: [{ type: "function", function: { name: "ls" } }],
    });
    expect(r).toEqual({
      model: "m", max_tokens: 5, seed: 0, temperature: "0.7", tools: '[{"function":{"name":"ls"},"type":"function"}]',
      messages: [
        { role: "user", content: "ab" },
        { role: "assistant", content: '{"content":"","tool_calls":[{"function":{"arguments":"{}","name":"ls"},"id":"c","type":"function"}]}' },
        { role: "tool", content: '{"content":"ok","tool_call_id":"c"}' },
      ],
    });
  });
  it("streamed and complete tool calls hash the same", () => {
    const base = { content: null, finishReason: "tool_calls", tokens: [1] };
    const a = P.turnResponse({ ...base, toolCalls: [{ index: 0, id: "c", type: "function", function: { name: "ls", arguments: "{}" } }] });
    const b = P.turnResponse({ ...base, toolCalls: [{ id: "c", type: "function", function: { arguments: {}, name: "ls" } }] });
    expect(a).toEqual(b);
    expect(a.tool_calls).toBe('[{"function":{"arguments":"{}","name":"ls"},"id":"c","type":"function"}]');
  });
  it("evidence with an amount above uint256 is a problem, not a crash", () => {
    const k = kat("evidence");
    const withAmount = (v: bigint) => {
      const b = JSON.parse(new TextDecoder().decode(P.buildEvidence(k.bundle).bytes));
      b.turns.at(-1).cumulativeAmount = v.toString();
      return P.canonicalBytes(b);
    };
    expect(P.verifyEvidence(withAmount(2n ** 256n - 1n)).problems).toEqual([]);
    for (const v of [2n ** 256n, 10n ** 78n - 1n])
      expect(P.verifyEvidence(withAmount(v))).toMatchObject({ ok: false, bundle: null, problems: ["Invalid evidence: cumulativeAmount is out of range"] });
  });
  it("evidence tampering is found", () => {
    const k = kat("evidence");
    const b = structuredClone(k.bundle);
    b.turns[0].response.content = "changed";
    const { bytes } = P.buildEvidence(b);
    const r = P.verifyEvidence(bytes, { evidenceHash: k.evidenceHash, transcriptRoot: k.transcriptRoot });
    expect(r.ok).toBe(false);
    expect(r.problems.length).toBe(2);
    expect(P.verifyEvidence(new TextEncoder().encode(JSON.stringify(k.bundle, null, 1))).problems[0]).toMatch(/canonical/);
    expect(P.verifyEvidence(new Uint8Array([1, 2])).ok).toBe(false);
  });
  it("reward tree refuses duplicates and has a typed ABI for every contract", () => {
    const account = `0x${"ab".repeat(20)}` as Hex;
    expect(() => P.buildRewardTree(1, [{ account, amount: 1n }, { account: account.toUpperCase().replace("0X", "0x") as Hex, amount: 2n }])).toThrow(/Duplicate/);
    expect(Object.keys(P.abis).length).toBe(16);
  });
});
