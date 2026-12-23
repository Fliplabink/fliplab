import { localIds, models as knownModels } from "@infer/config";
import { proofStatus, schema as t, type Database, type EpochDocument } from "@infer/indexer";
import type {
  AccountView, AuditItem, ClaimItem, DealItem, DisputeDetail, DisputeSummary, EpochDetail, EpochItem, Hex, MinerDetail, MinerSummary,
  ModelItem, NetworkStats, Page, ProtocolEvent, RewardsOverview, SlashItem, UnitHolding, UnitItem, VerifierItem, WorkDetail, WorkSummary,
} from "@infer/protocol";
import { buildRewardTree, type RewardClaim } from "@infer/protocol";
import { and, asc, count, desc, eq, inArray, isNotNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { ChainReads } from "./chain-reads.js";

type WorkRow = typeof t.works.$inferSelect;
type DisputeRow = typeof t.disputes.$inferSelect;
type EventRow = typeof t.events.$inferSelect;
export type ListArgs = { limit: number; cursor?: number | undefined };
const claimNames = ["WrongModel", "BadFingerprint", "BadTranscript", "EvidenceUnavailable", "FailedAudit"] as const;
/** Fewer than this many active verifiers: the operator decides (VerifierRegistry.isOperatorAdjudicated). */
const MIN_VERIFIER_SET = 3;

function groupBy<R>(rows: readonly R[], key: (r: R) => string): Map<string, R[]> {
  const m = new Map<string, R[]>();
  for (const r of rows) { const k = key(r); const g = m.get(k); if (g) g.push(r); else m.set(k, [r]); }
  return m;
}
/** Expects limit + 1 rows, newest first. */
function toPage<R extends { seq: number }, X>(rows: R[], limit: number, items: X[]): Page<X> {
  return { items: items.slice(0, limit), nextCursor: rows.length > limit ? String(rows[limit - 1]!.seq) : null };
}
/** Token counts are miner-reported uint64 values; JSON numbers stop at 2^53 - 1. */
const safeCount = (v: string) => Math.min(Number(v), Number.MAX_SAFE_INTEGER);
const disputeSummary = (d: DisputeRow): DisputeSummary => ({
  id: d.id, workId: d.workId, challenger: d.challenger, miner: d.miner, turnIndex: d.turnIndex, claim: claimNames[d.claim]!, status: d.status,
  verdict: d.verdict, bond: d.bond, openedAt: d.openedAt, deadline: d.deadline, executableAt: d.executableAt, reason: d.reason,
  operatorAdjudicated: d.operatorAdjudicated, slashed: d.slashed, refunded: d.refunded, bounty: d.bounty,
});
const auditItem = (a: typeof t.audits.$inferSelect): AuditItem => ({
  workId: a.workId, turnIndex: a.turnIndex, pass: a.pass, evidenceHash: a.evidenceHash, reason: a.reason,
  operatorAdjudicated: a.operatorAdjudicated, at: a.at, txHash: a.txHash,
});
const slashItem = (s: typeof t.slashes.$inferSelect): SlashItem => ({ miner: s.miner, workId: s.workId, amount: s.amount, liveness: s.liveness, at: s.at, txHash: s.txHash });
const eventItem = (e: EventRow): ProtocolEvent => ({
  id: `${e.blockNumber}-${e.logIndex}`, contract: e.contract, name: e.name, args: e.args, blockNumber: e.blockNumber, logIndex: e.logIndex,
  txHash: e.txHash, at: e.at, workId: e.workId,
});
const epochItem = (e: typeof t.epochs.$inferSelect): EpochItem => ({ ...e });

/** SQL condition on `proofs`: settled, no upheld or open dispute, and either audited, cleared or past its window. */
const verifiedProof = (now: number): SQL => sql`
  exists (select 1 from ${t.works} w where w.id = ${t.proofs.workId} and w.status = 'Settled')
  and not exists (select 1 from ${t.disputes} d where d.work_id = ${t.proofs.workId} and (d.status <> 'Resolved' or d.verdict = 'Fraud'))
  and (${t.proofs.challengeDeadline} < ${now}
    or exists (select 1 from ${t.audits} a where a.work_id = ${t.proofs.workId} and a.pass)
    or exists (select 1 from ${t.payments} p where p.work_id = ${t.proofs.workId} and p.cleared_early))`;
const total = (c: unknown) => sql<string>`coalesce(sum(${c}), 0)::numeric(78,0)::text`;

export function createViews(db: Database, chain: ChainReads, chainId: number) {
  /** Nothing on the local demo chain is a real provider, whatever its /info says. */
  const isDemo = (flag: boolean | null | undefined) => localIds.includes(chainId) || flag === true;

  async function state() {
    const [s] = await db.select().from(t.syncState);
    if (!s) throw new Error("The index is empty: the indexer has not started yet");
    return s;
  }
  async function demoMiners(addresses: readonly (Hex | null)[]): Promise<Set<string>> {
    const list = [...new Set(addresses.filter((a): a is Hex => a !== null))];
    if (localIds.includes(chainId) || list.length === 0) return new Set(list);
    return new Set((await db.select({ a: t.probes.address }).from(t.probes).where(and(inArray(t.probes.address, list), t.probes.demo))).map((r) => r.a));
  }
  /** Pinned names come from config; otherwise the name the serving miner listed for that hash. */
  async function modelNames(refs: readonly { modelHash: Hex; miner: Hex | null }[]) {
    const hashes = [...new Set(refs.map((r) => r.modelHash))];
    const rows = hashes.length ? await db.select().from(t.models).where(inArray(t.models.modelHash, hashes)).orderBy(asc(t.models.seq)) : [];
    const known = new Map(knownModels.map((m) => [m.modelHash.toLowerCase(), m.modelId]));
    return (modelHash: Hex, miner: Hex | null): string | null =>
      known.get(modelHash) ?? (rows.find((r) => r.modelHash === modelHash && r.miner === miner) ?? rows.find((r) => r.modelHash === modelHash))?.modelId ?? null;
  }

  async function workSummaries(rows: readonly WorkRow[]): Promise<WorkSummary[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const [s, proofs, payments, audits, disputes, demo, name] = await Promise.all([
      state(),
      db.select({ id: t.proofs.workId, deadline: t.proofs.challengeDeadline }).from(t.proofs).where(inArray(t.proofs.workId, ids)),
      db.select({ id: t.payments.workId, cleared: t.payments.clearedEarly }).from(t.payments).where(inArray(t.payments.workId, ids)),
      db.select({ id: t.audits.workId, n: count() }).from(t.audits).where(and(inArray(t.audits.workId, ids), t.audits.pass)).groupBy(t.audits.workId),
      db.select({ id: t.disputes.workId, status: t.disputes.status, verdict: t.disputes.verdict }).from(t.disputes).where(inArray(t.disputes.workId, ids)),
      demoMiners(rows.map((r) => r.miner)),
      modelNames(rows),
    ]);
    const deadline = new Map(proofs.map((p) => [p.id, p.deadline]));
    const cleared = new Map(payments.map((p) => [p.id, p.cleared]));
    const passed = new Map(audits.map((a) => [a.id, a.n]));
    const byWork = groupBy(disputes, (d) => d.id);
    return rows.map((r) => ({
      id: r.id, kind: r.kind, agent: r.agent, miner: r.miner, modelHash: r.modelHash, modelId: name(r.modelHash, r.miner),
      demo: r.miner ? demo.has(r.miner) : localIds.includes(chainId), status: r.status,
      proofStatus: proofStatus({
        challengeDeadline: deadline.get(r.id) ?? null, settled: r.status === "Settled", auditsPassed: passed.get(r.id) ?? 0,
        clearedEarly: cleared.get(r.id) ?? false, disputes: byWork.get(r.id) ?? [], now: s.indexedAt,
      }),
      amount: r.amount, createdAt: r.createdAt, challengeDeadline: deadline.get(r.id) ?? null,
    }));
  }
  const recentWork = async (where: SQL | undefined, limit: number) =>
    workSummaries(await db.select().from(t.works).where(where).orderBy(desc(t.works.seq)).limit(limit));

  async function minerSummaries(rows: readonly (typeof t.miners.$inferSelect)[]): Promise<MinerSummary[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.address);
    const s = await state();
    const [models, probes, flops, settled, audits] = await Promise.all([
      db.select().from(t.models).where(and(inArray(t.models.miner, ids), t.models.active)).orderBy(asc(t.models.modelId)),
      db.select().from(t.probes).where(inArray(t.probes.address, ids)),
      db.select({ miner: t.proofs.miner, flops: total(t.proofs.flopsUsed) }).from(t.proofs).where(and(inArray(t.proofs.miner, ids), verifiedProof(s.indexedAt))).groupBy(t.proofs.miner),
      db.select({ miner: t.works.miner, n: count() }).from(t.works).where(and(inArray(t.works.miner, ids), eq(t.works.status, "Settled"))).groupBy(t.works.miner),
      db.select({ miner: t.works.miner, pass: t.audits.pass, n: count() }).from(t.audits).innerJoin(t.works, eq(t.works.id, t.audits.workId))
        .where(inArray(t.works.miner, ids)).groupBy(t.works.miner, t.audits.pass),
    ]);
    const byMiner = groupBy(models, (m) => m.miner);
    return rows.map((m) => {
      const probe = probes.find((p) => p.address === m.address);
      const audit = (pass: boolean) => audits.find((a) => a.miner === m.address && a.pass === pass)?.n ?? 0;
      return {
        address: m.address, endpoint: m.endpoint, tier: m.tier === 1 ? "HARD" : "SOFT", state: m.state, frozen: m.frozen, suspended: m.suspended,
        demo: isDemo(probe?.demo), stake: m.stake, capacityGn: m.capacityGn, load: m.load, lastSeen: m.lastSeen,
        reportedLastSeen: probe?.lastSeen ?? null, registeredAt: m.registeredAt,
        models: (byMiner.get(m.address) ?? []).map((x) => ({ modelHash: x.modelHash, modelId: x.modelId, priceInPerM: x.priceInPerM, priceOutPerM: x.priceOutPerM })),
        verifiedFlops: flops.find((f) => f.miner === m.address)?.flops ?? "0", settledWork: settled.find((x) => x.miner === m.address)?.n ?? 0,
        audits: { passed: audit(true), failed: audit(false) },
      };
    });
  }

  /** Recently used epoch trees: claims for one account need proofs from the whole tree. */
  const trees = new Map<string, Map<string, RewardClaim>>();
  function treeOf(d: EpochDocument) {
    const key = `${d.epoch}:${d.root}`;
    let claims = trees.get(key);
    if (!claims) {
      claims = new Map(buildRewardTree(d.epoch, d.allocations.map((a) => ({ account: a.account, amount: BigInt(a.amount) }))).claims.map((c) => [c.account.toLowerCase(), c]));
      trees.set(key, claims);
      if (trees.size > 32) trees.delete(trees.keys().next().value!);
    }
    return claims;
  }

  return {
    state,

    async stats(): Promise<NetworkStats> {
      const s = await state();
      const one = async (q: PromiseLike<{ n: number }[]>) => (await q)[0]!.n;
      const [active, modelsServed, works, tokens, verified, paid, audits, disputesOpen, slashed, seats] = await Promise.all([
        db.select({ address: t.miners.address }).from(t.miners).where(and(eq(t.miners.state, "Active"), eq(t.miners.suspended, false), eq(t.miners.left, false))),
        one(db.select({ n: sql<number>`count(distinct ${t.models.modelHash})::int` }).from(t.models).innerJoin(t.miners, eq(t.miners.address, t.models.miner))
          .where(and(t.models.active, eq(t.miners.state, "Active"), eq(t.miners.suspended, false), eq(t.miners.left, false)))),
        db.select({ kind: t.works.kind, status: t.works.status, n: count() }).from(t.works).groupBy(t.works.kind, t.works.status),
        db.select({ input: total(t.proofs.inputTokens), output: total(t.proofs.outputTokens) }).from(t.proofs),
        db.select({ flops: total(t.proofs.flopsUsed) }).from(t.proofs).where(verifiedProof(s.indexedAt)),
        db.select({ amount: total(t.payments.minerShare) }).from(t.payments).where(eq(t.payments.withdrawn, true)),
        db.select({ pass: t.audits.pass, n: count() }).from(t.audits).groupBy(t.audits.pass),
        one(db.select({ n: count() }).from(t.disputes).where(ne(t.disputes.status, "Resolved"))),
        one(db.select({ n: sql<number>`count(distinct ${t.slashes.miner})::int` }).from(t.slashes).where(eq(t.slashes.liveness, false))),
        one(db.select({ n: count() }).from(t.verifiers).where(and(t.verifiers.registered, t.verifiers.approved, eq(t.verifiers.unstaking, false)))),
      ]);
      const demo = await demoMiners(active.map((m) => m.address));
      const settled = (kind: string) => works.find((w) => w.kind === kind && w.status === "Settled")?.n ?? 0;
      return {
        minersActive: active.length, minersDemo: demo.size, modelsServed, sessionsSettled: settled("session"), channelsSettled: settled("channel"),
        openRequests: works.find((w) => w.status === "Requested")?.n ?? 0, inputTokens: tokens[0]!.input, outputTokens: tokens[0]!.output,
        verifiedFlops: verified[0]!.flops, paidToMiners: paid[0]!.amount, auditsPassed: audits.find((a) => a.pass)?.n ?? 0,
        auditsFailed: audits.find((a) => !a.pass)?.n ?? 0, disputesOpen, minersSlashed: slashed, indexedBlock: s.indexedBlock,
        indexedAt: s.indexedAt, operatorAdjudicated: seats < MIN_VERIFIER_SET,
      };
    },

    async miners(q: ListArgs & { state?: "Active" | "Unstaking" | "Ejected" | undefined; model?: Hex | undefined }): Promise<Page<MinerSummary>> {
      const rows = await db.select().from(t.miners).where(and(
        eq(t.miners.left, false), q.state && eq(t.miners.state, q.state), q.cursor === undefined ? undefined : lt(t.miners.seq, q.cursor),
        q.model && inArray(t.miners.address, db.select({ m: t.models.miner }).from(t.models).where(and(eq(t.models.modelHash, q.model), t.models.active))),
      )).orderBy(desc(t.miners.seq)).limit(q.limit + 1);
      return toPage(rows, q.limit, await minerSummaries(rows.slice(0, q.limit)));
    },

    async miner(address: Hex): Promise<MinerDetail | null> {
      const [row] = await db.select().from(t.miners).where(eq(t.miners.address, address));
      if (!row) return null;
      const s = await state();
      const open = sql`not ${t.payments.withdrawn} and ${t.payments.refunded} is null`;
      // Strictly after an unmodified deadline, at once after an early clearance (EarningsVault.isWithdrawable).
      const releasable = sql`(not ${t.payments.frozen} and (${t.payments.releasableAt} < ${s.indexedAt} or (${t.payments.clearedEarly} and ${t.payments.releasableAt} <= ${s.indexedAt})))`;
      const share = (cond: SQL) => sql<string>`coalesce(sum(${t.payments.minerShare}) filter (where ${cond}), 0)::numeric(78,0)::text`;
      const [[summary], live, [earnings], work, disputes, slashes] = await Promise.all([
        minerSummaries([row]), chain.miner(address),
        db.select({ held: share(sql`${open} and not ${releasable}`), withdrawable: share(sql`${open} and ${releasable}`), withdrawn: share(sql`${t.payments.withdrawn}`) })
          .from(t.payments).where(eq(t.payments.miner, address)),
        recentWork(eq(t.works.miner, address), 25),
        db.select().from(t.disputes).where(eq(t.disputes.miner, address)).orderBy(desc(t.disputes.seq)).limit(25),
        db.select().from(t.slashes).where(eq(t.slashes.miner, address)).orderBy(desc(t.slashes.seq)).limit(25),
      ]);
      return {
        ...summary!, stake: live.stake.toString(), lockedExposure: live.lockedExposure.toString(), activeWork: live.activeWork,
        unstakeWithdrawableAt: row.left ? null : row.withdrawableAt, earnings: earnings!, recentWork: work,
        disputes: disputes.map(disputeSummary), slashes: slashes.map(slashItem),
      };
    },

    /** Offset cursor: the list is small and grouped, so there is no single row to continue from. */
    async models(q: ListArgs): Promise<Page<ModelItem>> {
      const rows = await db.select({ model: t.models }).from(t.models).innerJoin(t.miners, eq(t.miners.address, t.models.miner))
        .where(and(t.models.active, eq(t.miners.state, "Active"), eq(t.miners.suspended, false), eq(t.miners.left, false))).orderBy(asc(t.models.modelHash), asc(t.models.seq));
      const groups = [...groupBy(rows.map((r) => r.model), (m) => m.modelHash).entries()];
      const offset = q.cursor ?? 0;
      const slice = groups.slice(offset, offset + q.limit);
      const miners = [...new Set(slice.flatMap(([, ms]) => ms.map((m) => m.miner)))];
      const probes = miners.length ? await db.select().from(t.probes).where(inArray(t.probes.address, miners)) : [];
      const items = slice.map(([modelHash, listings]): ModelItem => {
        const known = knownModels.find((k) => k.modelHash.toLowerCase() === modelHash);
        const serving = new Set(listings.map((l) => l.miner as string));
        const claims = probes.filter((p) => serving.has(p.address)).flatMap((p) => p.models).filter((m) => m.modelHash === modelHash);
        const min = (f: (m: (typeof listings)[number]) => string) => listings.map((l) => BigInt(f(l))).reduce((a, b) => (b < a ? b : a)).toString();
        const lengths = claims.map((c) => c.contextLength).filter((n) => n !== null);
        const tools = claims.map((c) => c.toolCalls).filter((b) => b !== null);
        return {
          modelId: known?.modelId ?? listings[0]!.modelId, modelHash: modelHash as Hex, miners: serving.size,
          minPriceInPerM: min((l) => l.priceInPerM), minPriceOutPerM: min((l) => l.priceOutPerM),
          contextLength: known?.contextLength ?? (lengths.length ? Math.min(...lengths) : null),
          toolCalls: known?.toolCalls ?? (tools.length ? tools.some(Boolean) : null),
          demo: known?.demo === true || [...serving].every((m) => isDemo(probes.find((p) => p.address === m)?.demo)), known: !!known,
        };
      });
      return { items, nextCursor: offset + q.limit < groups.length ? String(offset + q.limit) : null };
    },

    async works(kind: "session" | "channel", q: ListArgs & { agent?: Hex | undefined; miner?: Hex | undefined; status?: WorkSummary["status"] | undefined; model?: Hex | undefined }): Promise<Page<WorkSummary>> {
      const rows = await db.select().from(t.works).where(and(
        eq(t.works.kind, kind), q.agent && eq(t.works.agent, q.agent), q.miner && eq(t.works.miner, q.miner), q.status && eq(t.works.status, q.status),
        q.model && eq(t.works.modelHash, q.model), q.cursor === undefined ? undefined : lt(t.works.seq, q.cursor),
      )).orderBy(desc(t.works.seq)).limit(q.limit + 1);
      return toPage(rows, q.limit, await workSummaries(rows.slice(0, q.limit)));
    },

    async work(id: Hex): Promise<WorkDetail | null> {
      const [row] = await db.select().from(t.works).where(eq(t.works.id, id));
      if (!row) return null;
      const [[summary], [proof], [ev], attested, [pay], audits, disputes, timeline] = await Promise.all([
        workSummaries([row]), db.select().from(t.proofs).where(eq(t.proofs.workId, id)), db.select().from(t.evidence).where(eq(t.evidence.workId, id)),
        db.select().from(t.attestations).where(eq(t.attestations.workId, id)).orderBy(asc(t.attestations.at)),
        db.select().from(t.payments).where(eq(t.payments.workId, id)),
        db.select().from(t.audits).where(eq(t.audits.workId, id)).orderBy(asc(t.audits.seq)),
        db.select().from(t.disputes).where(eq(t.disputes.workId, id)).orderBy(asc(t.disputes.seq)),
        db.select().from(t.events).where(eq(t.events.workId, id)).orderBy(asc(t.events.seq)).limit(500),
      ]);
      const channel = row.kind === "channel";
      return {
        ...summary!, signer: row.signer, preferredMiner: row.preferredMiner, flops: row.flops, maxLatencyMs: row.maxLatencyMs,
        confidential: row.confidential, requestCommitment: row.requestCommitment, acceptDeadline: row.acceptDeadline, expiry: row.expiry,
        deposit: channel ? row.deposit : null,
        proof: proof ? {
          transcriptRoot: proof.transcriptRoot, fingerprintCommitment: proof.fingerprintCommitment, evidenceHash: proof.evidenceHash, turns: proof.turns,
          inputTokens: safeCount(proof.inputTokens), outputTokens: safeCount(proof.outputTokens), flopsUsed: proof.flopsUsed,
          submittedAt: proof.submittedAt, challengeDeadline: proof.challengeDeadline, coSigned: proof.coSigned,
        } : null,
        evidence: { hash: ev?.hash ?? null, attestedBy: attested.map((a) => a.verifier), unavailable: ev?.unavailable ?? false },
        payment: pay ? {
          gross: pay.gross, minerShare: pay.minerShare, auditShare: pay.auditShare, networkShare: pay.networkShare, releasableAt: pay.releasableAt,
          frozen: pay.frozen, withdrawn: pay.withdrawn, refunded: pay.refunded, clearedEarly: pay.clearedEarly,
        } : null,
        audits: audits.map(auditItem), disputes: disputes.map(disputeSummary), timeline: timeline.map(eventItem),
      };
    },

    async disputes(q: ListArgs & { status?: DisputeSummary["status"] | undefined; miner?: Hex | undefined; challenger?: Hex | undefined; work?: Hex | undefined }): Promise<Page<DisputeSummary>> {
      const rows = await db.select().from(t.disputes).where(and(
        q.status && eq(t.disputes.status, q.status), q.miner && eq(t.disputes.miner, q.miner), q.challenger && eq(t.disputes.challenger, q.challenger),
        q.work && eq(t.disputes.workId, q.work), q.cursor === undefined ? undefined : lt(t.disputes.seq, q.cursor),
      )).orderBy(desc(t.disputes.seq)).limit(q.limit + 1);
      return toPage(rows, q.limit, rows.map(disputeSummary));
    },
    async dispute(id: Hex): Promise<DisputeDetail | null> {
      const [d] = await db.select().from(t.disputes).where(eq(t.disputes.id, id));
      if (!d) return null;
      const timeline = await db.select().from(t.events).where(eq(t.events.disputeId, id)).orderBy(asc(t.events.seq)).limit(500);
      return { ...disputeSummary(d), lo: d.lo, hi: d.hi, evidenceHash: d.evidenceHash, overturned: d.overturned, timeline: timeline.map(eventItem) };
    },
    async audits(q: ListArgs & { pass?: boolean | undefined; work?: Hex | undefined }): Promise<Page<AuditItem>> {
      const rows = await db.select().from(t.audits).where(and(
        q.pass === undefined ? undefined : eq(t.audits.pass, q.pass), q.work && eq(t.audits.workId, q.work), q.cursor === undefined ? undefined : lt(t.audits.seq, q.cursor),
      )).orderBy(desc(t.audits.seq)).limit(q.limit + 1);
      return toPage(rows, q.limit, rows.map(auditItem));
    },
    async slashes(q: ListArgs & { miner?: Hex | undefined }): Promise<Page<SlashItem>> {
      const rows = await db.select().from(t.slashes).where(and(q.miner && eq(t.slashes.miner, q.miner), q.cursor === undefined ? undefined : lt(t.slashes.seq, q.cursor)))
        .orderBy(desc(t.slashes.seq)).limit(q.limit + 1);
      return toPage(rows, q.limit, rows.map(slashItem));
    },
    async verifiers(q: ListArgs): Promise<Page<VerifierItem>> {
      const rows = await db.select().from(t.verifiers).where(and(t.verifiers.registered, q.cursor === undefined ? undefined : lt(t.verifiers.seq, q.cursor)))
        .orderBy(desc(t.verifiers.seq)).limit(q.limit + 1);
      return toPage(rows, q.limit, rows.map((v) => ({
        address: v.address, signingKey: v.signingKey, stake: v.stake, approved: v.approved, registeredAt: v.registeredAt, feesClaimed: v.feesClaimed,
      })));
    },

    async rewards(): Promise<RewardsOverview> {
      const [live, rows] = await Promise.all([chain.rewards(), db.select().from(t.epochs).orderBy(desc(t.epochs.epoch)).limit(30)]);
      return {
        funded: live.reserveBalance > 0n, reserveBalance: live.reserveBalance.toString(), epochBudget: live.epochBudget.toString(),
        totalReleased: live.totalReleased.toString(), currentEra: live.currentEra, currentDailyRelease: live.currentDailyRelease.toString(),
        currentEpoch: live.currentEpoch, epochs: rows.map(epochItem),
      };
    },
    async epoch(epoch: number): Promise<EpochDetail | null> {
      const [row] = await db.select().from(t.epochs).where(eq(t.epochs.epoch, epoch));
      if (!row) return null;
      const [doc] = await db.select().from(t.epochDocuments).where(and(eq(t.epochDocuments.epoch, epoch), eq(t.epochDocuments.root, row.root)));
      // Files are checked against their root before they are stored (epoch-document.ts).
      const d = doc?.document as EpochDocument | undefined;
      return { ...epochItem(row), allocations: d?.allocations ?? [], excluded: d?.excluded ?? [] };
    },
    async claims(account: Hex, q: ListArgs): Promise<Page<ClaimItem>> {
      const rows = await db.select({ epoch: t.epochs, doc: t.epochDocuments.document, claimedAt: t.claims.at }).from(t.epochs)
        .innerJoin(t.epochDocuments, and(eq(t.epochDocuments.epoch, t.epochs.epoch), eq(t.epochDocuments.root, t.epochs.root)))
        .leftJoin(t.claims, and(eq(t.claims.epoch, t.epochs.epoch), eq(t.claims.account, account)))
        .where(and(eq(t.epochs.cancelled, false), sql`${t.epochDocuments.document} -> 'allocations' @> ${JSON.stringify([{ account }])}::jsonb`,
          q.cursor === undefined ? undefined : lt(t.epochs.epoch, q.cursor)))
        .orderBy(desc(t.epochs.epoch)).limit(q.limit + 1);
      const items = rows.slice(0, q.limit).flatMap((r): ClaimItem[] => {
        const c = treeOf(r.doc as EpochDocument).get(account);
        return c ? [{ epoch: r.epoch.epoch, account, amount: c.amount.toString(), proof: c.proof, claimableAt: r.epoch.claimableAt, claimed: r.claimedAt !== null }] : [];
      });
      return { items, nextCursor: rows.length > q.limit ? String(rows[q.limit - 1]!.epoch.epoch) : null };
    },

    async units(q: ListArgs & { miner?: Hex | undefined; model?: Hex | undefined }): Promise<Page<UnitItem>> {
      const rows = await db.select().from(t.units).where(and(
        q.miner && eq(t.units.miner, q.miner), q.model && eq(t.units.modelHash, q.model), q.cursor === undefined ? undefined : lt(t.units.seq, q.cursor),
      )).orderBy(desc(t.units.seq)).limit(q.limit + 1);
      const [demo, name] = await Promise.all([demoMiners(rows.map((r) => r.miner)), modelNames(rows)]);
      return toPage(rows, q.limit, rows.map((u) => ({
        id: u.id, miner: u.miner, demo: demo.has(u.miner), modelHash: u.modelHash, modelId: name(u.modelHash, u.miner), flopsPerHour: u.flopsPerHour,
        start: u.start, end: u.end, pricePerUnit: u.pricePerUnit, bondPerUnit: u.bondPerUnit, unitsTotal: u.unitsTotal, unitsSold: u.unitsSold,
        cancelledUnits: u.cancelledUnits,
      })));
    },
    async holdings(account: Hex, q: ListArgs): Promise<Page<UnitHolding>> {
      const [held, redeemed] = await Promise.all([
        db.select().from(t.holdings).where(and(eq(t.holdings.account, account), sql`${t.holdings.units} > 0`)),
        db.select().from(t.redemptions).where(eq(t.redemptions.holder, account)).orderBy(desc(t.redemptions.seq)),
      ]);
      const byId = groupBy(redeemed, (r) => r.id);
      const units = new Map(held.map((x) => [x.id, x.units]));
      const ids = [...new Set([...units.keys(), ...byId.keys()])].sort((a, b) => (BigInt(a) < BigInt(b) ? 1 : -1));
      const offset = q.cursor ?? 0;
      return {
        items: ids.slice(offset, offset + q.limit).map((id) => ({
          id, units: units.get(id) ?? "0",
          redemptions: (byId.get(id) ?? []).map((r) => ({ redemptionId: r.redemptionId, units: r.units, deliverBy: r.deliverBy, state: r.state })),
        })),
        nextCursor: offset + q.limit < ids.length ? String(offset + q.limit) : null,
      };
    },

    async deals(q: ListArgs & { account?: Hex | undefined; sender?: Hex | undefined; recipient?: Hex | undefined; state?: DealItem["state"] | undefined; hashlock?: Hex | undefined }): Promise<Page<DealItem>> {
      const rows = await db.select().from(t.deals).where(and(
        q.account && or(eq(t.deals.sender, q.account), eq(t.deals.recipient, q.account)), q.sender && eq(t.deals.sender, q.sender),
        q.recipient && eq(t.deals.recipient, q.recipient), q.state && eq(t.deals.state, q.state), q.hashlock && eq(t.deals.hashlock, q.hashlock),
        q.cursor === undefined ? undefined : lt(t.deals.seq, q.cursor),
      )).orderBy(desc(t.deals.seq)).limit(q.limit + 1);
      return toPage(rows, q.limit, rows.map(({ seq: _seq, ...d }) => d));
    },

    /** Token transfers are not indexed, so they never appear here. */
    async events(q: ListArgs & { contract?: string | undefined; name?: string | undefined; work?: Hex | undefined; tx?: Hex | undefined }): Promise<Page<ProtocolEvent>> {
      const rows = await db.select().from(t.events).where(and(
        q.contract ? eq(t.events.contract, q.contract) : undefined, q.name ? eq(t.events.name, q.name) : undefined,
        q.work && eq(t.events.workId, q.work), q.tx && eq(t.events.txHash, q.tx), q.cursor === undefined ? undefined : lt(t.events.seq, q.cursor),
      )).orderBy(desc(t.events.seq)).limit(q.limit + 1);
      return toPage(rows, q.limit, rows.map(eventItem));
    },

    async account(address: Hex): Promise<AccountView> {
      const mine = or(eq(t.works.agent, address), eq(t.works.signer, address), eq(t.works.miner, address));
      const [work, openChannels, miner, verifier] = await Promise.all([
        recentWork(mine, 50), recentWork(and(mine, eq(t.works.kind, "channel"), inArray(t.works.status, ["Open", "Closing"])), 100),
        db.select({ a: t.miners.address }).from(t.miners).where(and(eq(t.miners.address, address), eq(t.miners.left, false))),
        db.select({ a: t.verifiers.address }).from(t.verifiers).where(and(eq(t.verifiers.address, address), t.verifiers.registered)),
      ]);
      return { address, work, openChannels, isMiner: miner.length > 0, isVerifier: verifier.length > 0 };
    },
  };
}
export type Views = ReturnType<typeof createViews>;
