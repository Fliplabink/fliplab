import type { Hex } from "@infer/protocol";
import { buildRewardTree } from "@infer/protocol";

/**
 * Epoch reward allocation as a pure function of indexed events. Method and limits: docs/rewards-method.md.
 * All maths is integer maths that rounds down, so allocations can never add up to more than the budget.
 */
export type EpochWork = {
  id: Hex; miner: Hex; agent: Hex; signer: Hex; modelHash: Hex;
  /** What the buyer paid, before the split. */
  paid: bigint;
  /** Reported by the miner in the recorded result. */
  flopsUsed: bigint; tokens: bigint;
  settledAt: number; challengeDeadline: number;
  disputes: readonly { status: string; verdict: string; resolvedAt: number | null }[];
};
export type EpochInput = {
  epoch: number; start: number; /** exclusive */ end: number; budget: bigint;
  /** Weights of the three epoch categories; stakers are paid by RewardReserve.release itself. */
  split: { miners: number; verifiers: number; agents: number };
  works: readonly EpochWork[];
  /** Distinct (agent, miner) pairs of all settled work before `end`. */
  pairs: readonly { agent: Hex; miner: Hex }[];
  verifiers: readonly Hex[];
  tokenFunders: ReadonlyMap<string, string>;
  /** Null when no gas funder source is configured. */
  gasFunders: ReadonlyMap<string, string> | null;
  /** Exchanges, faucets, pools, protocol contracts: sharing one of these as first funder says nothing. */
  neutralFunders: ReadonlySet<string>;
  /** Parameter counts of pinned models, to recompute flops from token counts. */
  modelParameters: ReadonlyMap<string, bigint>;
};
export type Roles = { miner: bigint; verifier: bigint; agent: bigint };
export type EpochResult = {
  allocations: { account: Hex; amount: bigint; roles: Roles }[];
  excluded: { workId: Hex; reason: string }[];
  total: bigint; unassigned: bigint; root: Hex;
  medianRate: { flops: bigint; paid: bigint } | null;
};

/** Flops above this multiple of the epoch's median flops-per-payment do not count. */
export const FLOPS_CAP_MULTIPLIER = 2n;

/** When the outcome of a work became final, or null while a dispute is still open. */
export function finalAt(w: EpochWork): number | null {
  let at = Math.max(w.settledAt, w.challengeDeadline);
  for (const d of w.disputes) {
    if (d.status !== "Resolved" || d.resolvedAt === null) return null;
    at = Math.max(at, d.resolvedAt);
  }
  return at;
}

const lower = (h: string) => h.toLowerCase();

export function exclusionReason(w: EpochWork, i: Pick<EpochInput, "tokenFunders" | "gasFunders" | "neutralFunders">, partners: { ofAgent: ReadonlyMap<string, ReadonlySet<string>>; ofMiner: ReadonlyMap<string, ReadonlySet<string>> }): string | null {
  const [miner, agent, signer] = [lower(w.miner), lower(w.agent), lower(w.signer)];
  if (w.disputes.some((d) => d.verdict === "Fraud")) return "Fraud verdict upheld";
  if (w.paid <= 0n) return "Nothing was paid";
  if (miner === agent || miner === signer) return "Miner and buyer are the same account";
  for (const [kind, funders] of [["token", i.tokenFunders], ["gas", i.gasFunders]] as const) {
    if (!funders) continue;
    const minerFunder = funders.get(miner);
    for (const buyer of new Set([agent, signer])) {
      const buyerFunder = funders.get(buyer);
      if (minerFunder === buyer || buyerFunder === miner) return `One party was the first ${kind} funder of the other`;
      if (minerFunder !== undefined && minerFunder === buyerFunder && !i.neutralFunders.has(minerFunder)) return `Miner and buyer have the same first ${kind} funder`;
    }
  }
  if (partners.ofAgent.get(agent)?.size === 1 && partners.ofMiner.get(miner)?.size === 1) return "Miner and buyer have only ever traded with each other";
  return null;
}

const SAME_TOKEN_FUNDER = "Miner and buyer have the same first token funder";
/**
 * The funder behind at least three exclusions and a quarter of the works of an epoch, if there is one. A shop, a pool or
 * an exchange that is missing on the neutral list looks like this; so does one operator with many wallets.
 */
export function funderToReview(i: Pick<EpochInput, "works" | "tokenFunders">, r: Pick<EpochResult, "excluded">): Hex | null {
  const miners = new Map(i.works.map((w) => [lower(w.id), lower(w.miner)]));
  const count = new Map<string, number>();
  for (const e of r.excluded) {
    const funder = e.reason === SAME_TOKEN_FUNDER ? i.tokenFunders.get(miners.get(e.workId)!) : undefined;
    if (funder) count.set(funder, (count.get(funder) ?? 0) + 1);
  }
  const [top] = [...count].sort((a, b) => b[1] - a[1]);
  return top && top[1] >= 3 && top[1] * 4 >= i.works.length ? (top[0] as Hex) : null;
}

type Weighted = { work: EpochWork; flops: bigint };
/** Payment-weighted lower median of flops per base unit paid, kept as an exact fraction. */
function medianRate(items: readonly Weighted[]): { flops: bigint; paid: bigint } | null {
  const sorted = [...items].sort((a, b) => {
    const d = a.flops * b.work.paid - b.flops * a.work.paid;
    return d < 0n ? -1 : d > 0n ? 1 : lower(a.work.id) < lower(b.work.id) ? -1 : 1;
  });
  const all = sorted.reduce((s, x) => s + x.work.paid, 0n);
  let seen = 0n;
  for (const x of sorted) {
    seen += x.work.paid;
    if (seen * 2n >= all) return { flops: x.flops, paid: x.work.paid };
  }
  return null;
}

export function computeEpoch(i: EpochInput): EpochResult {
  const ofAgent = new Map<string, Set<string>>();
  const ofMiner = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, v: string) => { const s = m.get(k); if (s) s.add(v); else m.set(k, new Set([v])); };
  for (const p of i.pairs) { add(ofAgent, lower(p.agent), lower(p.miner)); add(ofMiner, lower(p.miner), lower(p.agent)); }

  const excluded: EpochResult["excluded"] = [];
  const eligible: Weighted[] = [];
  for (const work of [...i.works].sort((a, b) => (lower(a.id) < lower(b.id) ? -1 : 1))) {
    const at = finalAt(work);
    if (at === null || at < i.start || at >= i.end) continue;
    const reason = exclusionReason(work, i, { ofAgent, ofMiner });
    if (reason) { excluded.push({ workId: lower(work.id) as Hex, reason }); continue; }
    // For pinned models the flops follow from the token counts (SPEC section 11); a higher claim is ignored.
    const parameters = i.modelParameters.get(lower(work.modelHash));
    const computed = parameters === undefined ? null : 2n * parameters * work.tokens;
    eligible.push({ work, flops: computed !== null && computed < work.flopsUsed ? computed : work.flopsUsed });
  }

  const rate = medianRate(eligible);
  const minerWeight = new Map<string, bigint>();
  const agentWeight = new Map<string, bigint>();
  const plus = (m: Map<string, bigint>, k: string, v: bigint) => m.set(k, (m.get(k) ?? 0n) + v);
  for (const { work, flops } of eligible) {
    const cap = (work.paid * FLOPS_CAP_MULTIPLIER * rate!.flops) / rate!.paid;
    plus(minerWeight, lower(work.miner), flops < cap ? flops : cap);
    plus(agentWeight, lower(work.agent), work.paid);
  }

  const splitTotal = BigInt(i.split.miners + i.split.verifiers + i.split.agents);
  const part = (bps: number) => (splitTotal === 0n ? 0n : (i.budget * BigInt(bps)) / splitTotal);
  const roles = new Map<string, Roles>();
  const give = (role: keyof Roles, pool: bigint, weights: ReadonlyMap<string, bigint>) => {
    const sum = [...weights.values()].reduce((s, w) => s + w, 0n);
    if (sum === 0n) return; // No recipient: this part stays in the reserve's epoch budget.
    for (const [account, weight] of weights) {
      const amount = (pool * weight) / sum;
      if (amount === 0n) continue;
      const r = roles.get(account) ?? { miner: 0n, verifier: 0n, agent: 0n };
      r[role] += amount;
      roles.set(account, r);
    }
  };
  give("miner", part(i.split.miners), minerWeight);
  give("verifier", part(i.split.verifiers), new Map(i.verifiers.map((v) => [lower(v), 1n])));
  give("agent", part(i.split.agents), agentWeight);

  const allocations = [...roles.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([account, r]) => ({ account: account as Hex, amount: r.miner + r.verifier + r.agent, roles: r }));
  const { root, total } = buildRewardTree(i.epoch, allocations);
  if (total > i.budget) throw new Error("Allocations exceed the epoch budget");
  return { allocations, excluded, total, unassigned: i.budget - total, root, medianRate: rate };
}

export type VerifierEvent = { name: string; args: Record<string, string | boolean> };
/** Active seats after replaying VerifierRegistry events in order: registered, approved, not leaving, not slashed. */
export function activeVerifiers(events: readonly VerifierEvent[]): Hex[] {
  const seats = new Map<string, { registered: boolean; approved: boolean }>();
  for (const e of events) {
    const address = String(e.args.verifier ?? "").toLowerCase();
    if (!address) continue;
    const seat = seats.get(address) ?? { registered: false, approved: false };
    if (e.name === "VerifierRegistered") seat.registered = true;
    else if (e.name === "VerifierApproved") seat.approved = e.args.approved === true;
    else if (e.name === "VerifierUnstakeRequested" || e.name === "VerifierStakeWithdrawn") seat.registered = false;
    else if (e.name === "VerifierSlashed") { seat.registered = false; seat.approved = false; }
    seats.set(address, seat);
  }
  return [...seats.entries()].filter(([, s]) => s.registered && s.approved).map(([a]) => a as Hex).sort();
}
