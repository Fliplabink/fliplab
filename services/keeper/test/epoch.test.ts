import type { Hex } from "@infer/protocol";
import { rewardLeaf, verifyMerkleProof, buildRewardTree } from "@infer/protocol";
import { describe, expect, it } from "vitest";
import { acct, id } from "../../indexer/test/fake-chain.js";
import { activeVerifiers, computeEpoch, finalAt, type EpochInput, type EpochWork } from "../src/epoch.js";

const [m1, m2, a1, a2, v1, v2] = [acct(0x11), acct(0x12), acct(0x21), acct(0x22), acct(0x31), acct(0x32)];
const work = (n: number, miner: Hex, agent: Hex, over: Partial<EpochWork> = {}): EpochWork => ({
  id: id(n), miner, agent, signer: agent, modelHash: id("m"), paid: 100n, flopsUsed: 1000n, tokens: 10n, settledAt: 50, challengeDeadline: 150, disputes: [], ...over,
});
const input = (works: EpochWork[], over: Partial<EpochInput> = {}): EpochInput => ({
  epoch: 1, start: 100, end: 200, budget: 9500n, split: { miners: 7500, verifiers: 1000, agents: 1000 }, works,
  pairs: works.map(({ agent, miner }) => ({ agent, miner })), verifiers: [], tokenFunders: new Map(), gasFunders: null, neutralFunders: new Set(), modelParameters: new Map(), ...over,
});
/** Everyone trades with everyone, so no pair is isolated. */
const open = [work(1, m1, a1), work(2, m2, a1), work(3, m1, a2)];
const amountOf = (r: ReturnType<typeof computeEpoch>, a: Hex) => r.allocations.find((x) => x.account === a)?.amount ?? 0n;

describe("computeEpoch", () => {
  it("splits by flops, seats and spend, and leaves parts without recipients unassigned", () => {
    const r = computeEpoch(input(open));
    expect(r.allocations.map((a) => [a.account, a.roles])).toEqual([
      [m1, { miner: 5000n, verifier: 0n, agent: 0n }], [m2, { miner: 2500n, verifier: 0n, agent: 0n }],
      [a1, { miner: 0n, verifier: 0n, agent: 666n }], [a2, { miner: 0n, verifier: 0n, agent: 333n }],
    ]);
    expect(r).toMatchObject({ total: 8499n, unassigned: 1001n, excluded: [] });
    const seats = computeEpoch(input(open, { verifiers: [v1, v2] }));
    expect([amountOf(seats, v1), amountOf(seats, v2)]).toEqual([500n, 500n]);
    expect(computeEpoch(input([]))).toMatchObject({ allocations: [], total: 0n, unassigned: 9500n, medianRate: null });
  });

  it("adds up the roles of one account into one leaf that verifies", () => {
    const works = [work(1, m1, a1), work(2, m2, a1), work(3, m2, m1)];
    const r = computeEpoch(input(works, { verifiers: [m1] }));
    const x = r.allocations.find((a) => a.account === m1)!;
    expect(x.roles.miner > 0n && x.roles.verifier === 1000n && x.roles.agent > 0n).toBe(true);
    expect(x.amount).toBe(x.roles.miner + x.roles.verifier + x.roles.agent);
    const claim = buildRewardTree(1, r.allocations).claims.find((c) => c.account === m1)!;
    expect(verifyMerkleProof(r.root, rewardLeaf(1, m1, x.amount), claim.proof)).toBe(true);
  });

  it("counts work once, in the epoch where its outcome became final", () => {
    const resolved = { status: "Resolved", verdict: "Frivolous", resolvedAt: 250 };
    expect(finalAt(work(1, m1, a1))).toBe(150);
    expect(finalAt(work(1, m1, a1, { settledAt: 170 }))).toBe(170);
    expect(finalAt(work(1, m1, a1, { disputes: [resolved] }))).toBe(250);
    expect(finalAt(work(1, m1, a1, { disputes: [{ status: "Bisecting", verdict: "None", resolvedAt: null }] }))).toBeNull();
    const late = [...open.slice(0, 2), work(3, m1, a2, { disputes: [resolved] })];
    expect(amountOf(computeEpoch(input(late)), a2)).toBe(0n);
    expect(amountOf(computeEpoch(input(late, { start: 200, end: 300 })), a2)).toBe(1000n);
    for (const [deadline, n] of [[99, 0], [100, 1], [199, 1], [200, 0]] as const)
      expect(computeEpoch(input([work(1, m1, a1, { challengeDeadline: deadline })], { pairs: [{ agent: a1, miner: m1 }, { agent: a1, miner: m2 }] })).allocations.some((a) => a.account === m1), String(deadline)).toBe(n === 1);
  });

  it("excludes fraud and commonly controlled pairs, with reasons", () => {
    const reason = (w: EpochWork, over: Partial<EpochInput> = {}) => computeEpoch(input([...open, w], over)).excluded.find((e) => e.workId === w.id)?.reason;
    const w = work(9, m1, a1);
    expect(reason(w)).toBeUndefined();
    expect(reason(work(9, m1, a1, { disputes: [{ status: "Resolved", verdict: "Fraud", resolvedAt: 160 }] }))).toBe("Fraud verdict upheld");
    expect(reason(work(9, m1, m1))).toBe("Miner and buyer are the same account");
    expect(reason(work(9, m1, a1, { signer: m1 }))).toBe("Miner and buyer are the same account");
    const same = new Map([[m1 as string, acct(7) as string], [a1 as string, acct(7) as string]]);
    expect(reason(w, { tokenFunders: same })).toBe("Miner and buyer have the same first token funder");
    expect(reason(w, { gasFunders: same })).toBe("Miner and buyer have the same first gas funder");
    expect(reason(w, { tokenFunders: same, neutralFunders: new Set([acct(7)]) })).toBeUndefined();
    expect(reason(w, { tokenFunders: new Map([[a1, m1]]) })).toBe("One party was the first token funder of the other");
    expect(reason(w, { tokenFunders: new Map([[m1, a1]]), neutralFunders: new Set([a1]) })).toBe("One party was the first token funder of the other");
    const isolated = work(9, acct(0x99), acct(0x98));
    expect(reason(isolated)).toBe("Miner and buyer have only ever traded with each other");
  });

  it("caps reported flops by payment", () => {
    const honest = [work(1, m2, a1), work(2, m2, a2), work(3, m1, a2)];
    const base = computeEpoch(input(honest));
    const liar = computeEpoch(input([...honest.slice(0, 2), work(3, m1, a2, { flopsUsed: 10n ** 30n })]));
    // Two times the median rate is the most a payment can carry.
    expect(liar.medianRate).toEqual({ flops: 1000n, paid: 100n });
    expect(amountOf(base, m1)).toBe(2500n);
    expect(amountOf(liar, m1)).toBe(3750n);
    const unpaid = computeEpoch(input([...honest, work(4, m1, a1, { paid: 0n, flopsUsed: 10n ** 30n })]));
    expect(amountOf(unpaid, m1)).toBe(2500n);
    expect(unpaid.excluded).toEqual([{ workId: id(4), reason: "Nothing was paid" }]);
  });

  it("recomputes flops from tokens for pinned models", () => {
    const works = [work(1, m2, a1), work(2, m2, a2), work(3, m1, a2, { flopsUsed: 1900n })];
    expect(amountOf(computeEpoch(input(works)), m1)).toBe(3653n);
    expect(amountOf(computeEpoch(input(works, { modelParameters: new Map([[id("m"), 50n]]) })), m1)).toBe(2500n);
  });

  it("is deterministic and never exceeds the budget", () => {
    let x = 12345n;
    const rnd = (n: bigint) => { x = (x * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n; return (x >> 20n) % n; };
    for (let round = 0; round < 60; round++) {
      const works = Array.from({ length: 1 + Number(rnd(25n)) }, (_, i) => work(i, acct(100 + Number(rnd(5n))), acct(200 + Number(rnd(6n))), { paid: rnd(10n ** 24n), flopsUsed: rnd(10n ** 30n) }));
      const i = input(works, { budget: rnd(10n ** 23n), verifiers: rnd(2n) ? [v1, v2, acct(100)] : [] });
      const r = computeEpoch(i);
      expect(r.total <= i.budget && r.total + r.unassigned === i.budget).toBe(true);
      expect(computeEpoch({ ...i, works: [...works].reverse() })).toEqual(r);
    }
  });
});

it("activeVerifiers follows approvals, exits and slashes", () => {
  const e = (name: string, verifier: Hex, approved?: boolean) => ({ name, args: { verifier, ...(approved === undefined ? {} : { approved }) } });
  expect(activeVerifiers([e("VerifierApproved", v1, true), e("VerifierRegistered", v1), e("VerifierRegistered", v2)])).toEqual([v1]);
  expect(activeVerifiers([e("VerifierRegistered", v1), e("VerifierApproved", v1, true), e("VerifierUnstakeRequested", v1)])).toEqual([]);
  expect(activeVerifiers([e("VerifierRegistered", v1), e("VerifierApproved", v1, true), e("VerifierUnstakeRequested", v1), e("VerifierStakeWithdrawn", v1), e("VerifierRegistered", v1)])).toEqual([v1]);
  expect(activeVerifiers([e("VerifierRegistered", v1), e("VerifierApproved", v1, true), e("VerifierSlashed", v1), e("FeesClaimed", v2)])).toEqual([]);
});
