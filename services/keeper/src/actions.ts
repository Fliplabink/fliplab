import { params, type ContractName } from "@infer/config";
import { schema as t, type Database } from "@infer/indexer";
import type { Hex } from "@infer/protocol";
import { and, asc, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";

/** `key` identifies the intent, so a retry or a second collection of the same thing is recognised. */
export type Action = { key: string; contract: ContractName; functionName: string; args: readonly unknown[] };
const action = (contract: ContractName, functionName: string, id: string, arg: unknown = id): Action => ({ key: `${contract}.${functionName}:${id}`, contract, functionName, args: [arg] });

const LIMIT = 200;
/**
 * Work that looks due according to the index. The contracts decide: every action is simulated first, so a parameter
 * that governance changed since only makes a simulation fail, never a transaction.
 */
export async function collectActions(db: Database, now: number, o: { keeper: Hex; withdraw: boolean }): Promise<Action[]> {
  const w = t.works;
  const sessions = and(eq(w.kind, "session"), or(
    and(eq(w.status, "Requested"), lt(w.acceptDeadline, now)),
    and(eq(w.status, "Accepted"), sql`${w.acceptedAt} + ceil(${w.maxLatencyMs} / 1000.0) + ${params.session.submitGrace} < ${now}`),
  ));
  const [timeouts, finalize, expire, close, disputes, exposure, payouts, reservations, redemptions] = await Promise.all([
    db.select({ id: w.id }).from(w).where(sessions).orderBy(asc(w.seq)).limit(LIMIT),
    db.select({ id: w.id }).from(w).where(and(eq(w.kind, "session"), eq(w.status, "Submitted"), lt(w.submittedAt, now - params.session.confirmWindow))).orderBy(asc(w.seq)).limit(LIMIT),
    db.select({ id: w.id }).from(w).where(and(eq(w.kind, "channel"), eq(w.status, "Open"), lt(w.expiry, now - params.channel.challengePeriod))).orderBy(asc(w.seq)).limit(LIMIT),
    db.select({ id: w.id }).from(w).where(and(eq(w.kind, "channel"), eq(w.status, "Closing"), lt(w.challengeEndsAt, now))).orderBy(asc(w.seq)).limit(LIMIT),
    db.select({ id: t.disputes.id, status: t.disputes.status, unavailable: t.evidence.unavailable }).from(t.disputes)
      .leftJoin(t.evidence, eq(t.evidence.workId, t.disputes.workId))
      .where(or(
        and(eq(t.disputes.status, "VerdictPending"), lte(t.disputes.executableAt, now)),
        and(inArray(t.disputes.status, ["AwaitingResponse", "Bisecting", "AwaitingVerdict"]), or(lt(t.disputes.deadline, now), eq(t.evidence.unavailable, true))),
      )).orderBy(asc(t.disputes.seq)).limit(LIMIT),
    db.select({ id: t.payments.workId }).from(t.payments).leftJoin(t.proofs, eq(t.proofs.workId, t.payments.workId))
      .where(and(eq(t.payments.exposureReleased, false), eq(t.payments.frozen, false), isNull(t.payments.refunded), lt(sql`coalesce(${t.proofs.challengeDeadline}, 0)`, now)))
      .orderBy(asc(t.payments.seq)).limit(LIMIT),
    o.withdraw ? db.select({ id: t.payments.workId }).from(t.payments)
      .where(and(eq(t.payments.withdrawn, false), eq(t.payments.frozen, false), isNull(t.payments.refunded), lt(t.payments.releasableAt, now)))
      .orderBy(asc(t.payments.seq)).limit(LIMIT) : [],
    // Only the miner itself may settle a reservation, so this applies when the keeper runs with a miner's key.
    db.select({ id: t.units.id }).from(t.units).where(and(eq(t.units.miner, o.keeper), lte(t.units.end, now), gt(t.units.end, now - 30 * 86400))).limit(LIMIT),
    // The money goes to the holder and the miner named in the contract, whoever calls.
    db.select({ id: t.redemptions.redemptionId, state: t.redemptions.state }).from(t.redemptions).leftJoin(t.proofs, eq(t.proofs.workId, t.redemptions.workId))
      .where(or(and(eq(t.redemptions.state, "open"), lt(t.redemptions.deliverBy, now)), and(eq(t.redemptions.state, "proven"), lt(t.proofs.challengeDeadline, now))))
      .orderBy(asc(t.redemptions.seq)).limit(LIMIT),
  ]);
  const paidOut = new Set(payouts.map((p) => p.id));
  return [
    ...disputes.map((d) => action("DisputeManager", d.status === "VerdictPending" ? "execute" : d.unavailable ? "resolveUnavailable" : "resolveTimeout", d.id)),
    ...timeouts.map((s) => action("SessionEscrow", "timeout", s.id)),
    ...finalize.map((s) => action("SessionEscrow", "finalize", s.id)),
    ...expire.map((c) => action("ComputeChannel", "expire", c.id)),
    ...close.map((c) => action("ComputeChannel", "finalizeClose", c.id)),
    ...payouts.map((p) => action("EarningsVault", "withdraw", p.id)),
    // withdraw() releases the exposure too.
    ...exposure.filter((p) => !paidOut.has(p.id)).map((p) => action("EarningsVault", "releaseExposure", p.id)),
    ...reservations.map((r) => action("ComputeUnits", "settleReservation", r.id, BigInt(r.id))),
    ...redemptions.map((r) => action("ComputeUnits", r.state === "open" ? "claimRefund" : "settleDelivery", r.id)),
  ];
}
