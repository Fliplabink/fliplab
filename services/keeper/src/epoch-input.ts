import { contractNames, models, params, type Deployment } from "@infer/config";
import { lookupGasFunders, schema as t, type Database, type EpochDocument, type Logger } from "@infer/indexer";
import type { Hex } from "@infer/protocol";
import { and, asc, eq, gte, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { activeVerifiers, FLOPS_CAP_MULTIPLIER, type EpochInput, type EpochResult } from "./epoch.js";

export const EPOCH_LENGTH = params.reward.epochLength;
export const epochWindow = (epoch: number, startTime: number) => ({ start: startTime + epoch * EPOCH_LENGTH, end: startTime + (epoch + 1) * EPOCH_LENGTH });

export type LoadOptions = { deployment: Deployment; startTime: number; neutralFunders: readonly Hex[]; explorerApi?: string | undefined; log: Logger };

/** Everything but the budget. Call only once the confirmed block is past the end of the epoch. */
export async function loadEpochInput(db: Database, epoch: number, o: LoadOptions): Promise<Omit<EpochInput, "budget">> {
  const { start, end } = epochWindow(epoch, o.startTime);
  const inEpoch = (c: typeof t.works.settledAt | typeof t.proofs.challengeDeadline | typeof t.disputes.resolvedAt) => and(gte(c, start), lt(c, end));
  const rows = await db.select({ w: t.works, p: t.proofs, paid: t.payments.gross }).from(t.works)
    .innerJoin(t.proofs, eq(t.proofs.workId, t.works.id)).innerJoin(t.payments, eq(t.payments.workId, t.works.id))
    .where(and(eq(t.works.status, "Settled"), or(
      inEpoch(t.proofs.challengeDeadline), inEpoch(t.works.settledAt),
      inArray(t.works.id, db.select({ id: t.disputes.workId }).from(t.disputes).where(inEpoch(t.disputes.resolvedAt))),
    )));
  const ids = rows.map((r) => r.w.id);
  const disputes = ids.length ? await db.select().from(t.disputes).where(inArray(t.disputes.workId, ids)) : [];
  const works = rows.map(({ w, p, paid }) => ({
    id: w.id, miner: p.miner, agent: w.agent, signer: w.signer, modelHash: w.modelHash, paid: BigInt(paid), flopsUsed: BigInt(p.flopsUsed),
    tokens: BigInt(p.inputTokens) + BigInt(p.outputTokens), settledAt: w.settledAt!, challengeDeadline: p.challengeDeadline,
    disputes: disputes.filter((d) => d.workId === w.id).map((d) => ({ status: d.status, verdict: d.verdict, resolvedAt: d.resolvedAt })),
  }));

  const agents = [...new Set(works.map((w) => w.agent))];
  const miners = [...new Set(works.map((w) => w.miner))];
  const pairs = works.length ? (await db.selectDistinct({ agent: t.works.agent, miner: t.works.miner }).from(t.works).where(and(
    eq(t.works.status, "Settled"), lt(t.works.settledAt, end), isNotNull(t.works.miner), or(inArray(t.works.agent, agents), inArray(t.works.miner, miners)),
  ))).map((p) => ({ agent: p.agent, miner: p.miner! })) : [];

  const accounts = [...new Set(works.flatMap((w) => [w.miner, w.agent, w.signer]))];
  if (o.explorerApi) await lookupGasFunders(db, o.explorerApi, accounts, o.log);
  const [token, gas, seatEvents] = await Promise.all([
    accounts.length ? db.select().from(t.tokenFunders).where(inArray(t.tokenFunders.account, accounts)) : [],
    o.explorerApi && accounts.length ? db.select().from(t.gasFunders).where(inArray(t.gasFunders.account, accounts)) : [],
    db.select({ name: t.events.name, args: t.events.args }).from(t.events)
      .where(and(eq(t.events.contract, "VerifierRegistry"), lt(t.events.at, end), sql`${t.events.args} ? 'verifier'`)).orderBy(asc(t.events.seq)),
  ]);
  const { miners: minersBps, verifiers: verifiersBps, agents: agentsBps } = params.reward.splitBps;
  return {
    epoch, start, end, split: { miners: minersBps, verifiers: verifiersBps, agents: agentsBps }, works, pairs, verifiers: activeVerifiers(seatEvents),
    tokenFunders: new Map(token.map((r) => [r.account, r.funder])),
    gasFunders: o.explorerApi ? new Map(gas.filter((r) => r.funder).map((r) => [r.account, r.funder!])) : null,
    neutralFunders: new Set([`0x${"0".repeat(40)}`, ...contractNames.map((n) => o.deployment.contracts[n].toLowerCase()), ...o.neutralFunders.map((a) => a.toLowerCase())]),
    modelParameters: new Map(models.map((m) => [m.modelHash.toLowerCase(), BigInt(m.parameters)])),
  };
}

export function toDocument(i: EpochInput, r: EpochResult, meta: { chainId: number; rewardReserve: Hex; asOfBlock: number }): EpochDocument {
  return {
    v: "infer/epoch/v1", chainId: meta.chainId, rewardReserve: meta.rewardReserve.toLowerCase() as Hex, epoch: i.epoch, start: i.start, end: i.end,
    asOfBlock: meta.asOfBlock, budget: i.budget.toString(), total: r.total.toString(), unassigned: r.unassigned.toString(), root: r.root, split: i.split,
    method: {
      capMultiplier: Number(FLOPS_CAP_MULTIPLIER),
      medianRate: r.medianRate ? { flops: r.medianRate.flops.toString(), paid: r.medianRate.paid.toString() } : null,
      neutralFunders: [...i.neutralFunders].sort() as Hex[], gasFunderCheck: i.gasFunders !== null,
    },
    allocations: r.allocations.map((a) => ({
      account: a.account, amount: a.amount.toString(),
      roles: { miner: a.roles.miner.toString(), verifier: a.roles.verifier.toString(), agent: a.roles.agent.toString() },
    })),
    excluded: r.excluded,
  };
}
