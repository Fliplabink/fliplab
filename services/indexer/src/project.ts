import { eq, and, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Hex } from "viem";
import type { Database } from "./db.js";
import type { RawEvent } from "./decode.js";
import * as t from "./schema.js";

/** Bump when the reducer changes: the indexer then rebuilds projections from the stored events at boot. */
export const PROJECTION_VERSION = 2;

/** DisputeManager.VERDICT_TIMEOUT, a contract constant: a dispute without a verdict by then closes without fault. */
const VERDICT_TIMEOUT = 14 * 86400;
/** Claim.FailedAudit */
const FAILED_AUDIT = 4;
const verdictNames = ["None", "Fraud", "Frivolous"] as const;
const ZERO: Hex = `0x${"0".repeat(40)}`;

/** uint64 values are attacker-chosen in places; clamp instead of losing precision silently or failing the insert. */
const toNum = (v: string | boolean | undefined) => {
  const n = BigInt(v as string);
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(n);
};
const plus = (c: PgColumn, v: string): SQL => sql`${c} + ${v}::numeric`;
const minus = (c: PgColumn, v: string): SQL => sql`greatest(${c} - ${v}::numeric, 0)`;

/** Applies one event to the projections. Events must arrive in (block, logIndex) order, each exactly once. */
export async function applyEvent(db: Database, e: RawEvent): Promise<void> {
  const a = e.args;
  const s = (k: string) => a[k] as string;
  const h = (k: string) => a[k] as Hex;
  const b = (k: string) => a[k] === true;
  const n = (k: string) => toNum(a[k]);
  const stamp = { at: e.at, seq: e.seq, txHash: e.txHash };

  switch (`${e.contract}.${e.name}`) {
    // --- miners ---
    case "MinerRegistry.MinerRegistered": {
      const row = {
        endpoint: s("endpoint"), tier: n("tier"), state: "Active" as const, frozen: false, suspended: false, left: false, stake: s("stake"),
        capacityGn: s("capacityGn"), load: "0", lastSeen: e.at, registeredAt: e.at, withdrawableAt: null, seq: e.seq,
      };
      await db.insert(t.miners).values({ address: h("miner"), ...row }).onConflictDoUpdate({ target: t.miners.address, set: row });
      return;
    }
    case "MinerRegistry.MinerUpdated":
      await db.update(t.miners).set({ endpoint: s("endpoint"), capacityGn: s("capacityGn") }).where(eq(t.miners.address, h("miner")));
      return;
    case "MinerRegistry.ModelListed": {
      const row = { modelId: s("modelId"), priceInPerM: s("priceInPerM"), priceOutPerM: s("priceOutPerM"), active: true, seq: e.seq };
      await db.insert(t.models).values({ miner: h("miner"), modelHash: h("modelHash"), ...row })
        .onConflictDoUpdate({ target: [t.models.miner, t.models.modelHash], set: row });
      return;
    }
    case "MinerRegistry.ModelRemoved":
      await db.update(t.models).set({ active: false }).where(and(eq(t.models.miner, h("miner")), eq(t.models.modelHash, h("modelHash"))));
      return;
    case "MinerRegistry.Heartbeat":
      await db.update(t.miners).set({ load: s("load"), lastSeen: n("timestamp") }).where(eq(t.miners.address, h("miner")));
      return;
    case "MinerRegistry.StakeAdded":
      await db.update(t.miners).set({ stake: s("newStake") }).where(eq(t.miners.address, h("miner")));
      return;
    case "MinerRegistry.UnstakeRequested":
      await db.update(t.miners).set({ state: "Unstaking", withdrawableAt: n("withdrawableAt") }).where(eq(t.miners.address, h("miner")));
      return;
    case "MinerRegistry.StakeWithdrawn":
      await db.update(t.miners).set({ stake: "0", left: true, load: "0" }).where(eq(t.miners.address, h("miner")));
      await db.update(t.models).set({ active: false }).where(eq(t.models.miner, h("miner")));
      return;
    case "MinerRegistry.MinerSuspended":
      await db.update(t.miners).set({ suspended: b("suspended") }).where(eq(t.miners.address, h("miner")));
      return;
    case "MinerRegistry.MinerSlashed":
      await db.update(t.miners).set({ stake: minus(t.miners.stake, s("amount")) }).where(eq(t.miners.address, h("miner")));
      await db.insert(t.slashes).values({ miner: h("miner"), workId: h("workId"), amount: s("amount"), liveness: b("liveness"), ...stamp });
      return;
    case "MinerRegistry.MinerEjected":
      await db.update(t.miners).set({ state: "Ejected" }).where(eq(t.miners.address, h("miner")));
      return;
    case "MinerRegistry.MinerFrozen":
      await db.update(t.miners).set({ frozen: b("frozen") }).where(eq(t.miners.address, h("miner")));
      return;

    // --- verifiers ---
    case "VerifierRegistry.VerifierRegistered": {
      const row = { signingKey: h("signingKey"), stake: s("stake"), unstaking: false, registered: true, registeredAt: e.at, seq: e.seq };
      await db.insert(t.verifiers).values({ address: h("verifier"), ...row }).onConflictDoUpdate({ target: t.verifiers.address, set: row });
      return;
    }
    case "VerifierRegistry.VerifierApproved":
      await db.insert(t.verifiers)
        .values({ address: h("verifier"), signingKey: ZERO, stake: "0", approved: b("approved"), registeredAt: 0, seq: e.seq })
        .onConflictDoUpdate({ target: t.verifiers.address, set: { approved: b("approved") } });
      return;
    case "VerifierRegistry.VerifierSigningKeyRotated":
      await db.update(t.verifiers).set({ signingKey: h("signingKey") }).where(eq(t.verifiers.address, h("verifier")));
      return;
    case "VerifierRegistry.VerifierUnstakeRequested":
      await db.update(t.verifiers).set({ unstaking: true }).where(eq(t.verifiers.address, h("verifier")));
      return;
    case "VerifierRegistry.VerifierStakeWithdrawn":
      await db.update(t.verifiers).set({ stake: "0", registered: false, unstaking: false }).where(eq(t.verifiers.address, h("verifier")));
      return;
    case "VerifierRegistry.VerifierSlashed":
      await db.update(t.verifiers).set({ stake: "0", approved: false, registered: false }).where(eq(t.verifiers.address, h("verifier")));
      return;
    case "VerifierRegistry.FeesClaimed":
      await db.update(t.verifiers).set({ feesClaimed: plus(t.verifiers.feesClaimed, s("amount")) }).where(eq(t.verifiers.address, h("verifier")));
      return;

    // --- sessions ---
    case "SessionEscrow.SessionRequested": {
      const [spend] = await db.select().from(t.delegateSpends).where(eq(t.delegateSpends.workId, h("sessionId")));
      await db.insert(t.works).values({
        id: h("sessionId"), kind: "session", agent: h("agent"), signer: spend?.delegate ?? h("agent"), miner: null,
        preferredMiner: s("preferredMiner") === ZERO ? null : h("preferredMiner"), modelHash: h("modelHash"), status: "Requested",
        amount: s("fee"), flops: s("flops"), maxLatencyMs: n("maxLatencyMs"), confidential: b("confidential"),
        requestCommitment: h("requestCommitment"), acceptDeadline: n("acceptDeadline"), createdAt: e.at, seq: e.seq,
      });
      return;
    }
    case "SessionEscrow.SessionAccepted":
      await db.update(t.works).set({ status: "Accepted", miner: h("miner"), acceptedAt: n("acceptedAt") }).where(eq(t.works.id, h("sessionId")));
      return;
    case "SessionEscrow.SessionSubmitted":
      await db.update(t.works).set({ status: "Submitted", submittedAt: e.at }).where(eq(t.works.id, h("sessionId")));
      return;
    case "SessionEscrow.SessionSettled":
      await db.update(t.works).set({ status: "Settled", settledAt: e.at }).where(eq(t.works.id, h("sessionId")));
      return;
    case "SessionEscrow.SessionTimedOut":
      await db.update(t.works).set({ status: "Refunded", refunded: s("refunded"), minerFault: b("minerFault") }).where(eq(t.works.id, h("sessionId")));
      return;
    case "SessionEscrow.SessionCancelled":
      await db.update(t.works).set({ status: "Cancelled", refunded: sql`${t.works.amount}` }).where(eq(t.works.id, h("sessionId")));
      return;

    // --- channels ---
    case "ComputeChannel.ChannelOpened":
      await db.insert(t.works).values({
        id: h("channelId"), kind: "channel", agent: h("agent"), signer: h("signer"), miner: h("miner"), modelHash: h("modelHash"),
        status: "Open", amount: "0", deposit: s("deposit"), expiry: n("expiry"), createdAt: e.at, seq: e.seq,
      });
      return;
    case "ComputeChannel.ChannelToppedUp":
      await db.update(t.works).set({ deposit: s("newDeposit") }).where(eq(t.works.id, h("channelId")));
      return;
    case "ComputeChannel.ChannelClosing":
      await db.update(t.works).set({ status: "Closing", amount: s("cumulativeAmount"), challengeEndsAt: n("challengeEndsAt") })
        .where(eq(t.works.id, h("channelId")));
      return;
    case "ComputeChannel.ChannelStateUpdated":
      await db.update(t.works).set({ amount: s("cumulativeAmount") }).where(eq(t.works.id, h("channelId")));
      return;
    case "ComputeChannel.ChannelSettled":
      await db.update(t.works).set({ status: "Settled", amount: s("paid"), refunded: s("refunded"), settledAt: e.at })
        .where(eq(t.works.id, h("channelId")));
      return;
    case "ComputeChannel.ChannelRefunded":
      await db.update(t.works).set({ status: "Refunded", amount: "0", refunded: s("refunded") }).where(eq(t.works.id, h("channelId")));
      return;
    case "SpendVault.DelegateSpent":
      await db.insert(t.delegateSpends)
        .values({ workId: h("workId"), owner: h("owner"), delegate: h("delegate"), amount: s("amount") })
        .onConflictDoUpdate({ target: t.delegateSpends.workId, set: { amount: plus(t.delegateSpends.amount, s("amount")) } });
      await db.update(t.works).set({ signer: h("delegate") }).where(and(eq(t.works.id, h("workId")), eq(t.works.kind, "session")));
      return;

    // --- proofs, evidence, payments ---
    case "ProofRegistry.ProofRecorded":
      await db.insert(t.proofs).values({
        workId: h("workId"), miner: h("miner"), agent: h("agent"), transcriptRoot: h("transcriptRoot"),
        fingerprintCommitment: h("fingerprintCommitment"), evidenceHash: h("evidenceHash"), turns: n("turns"),
        inputTokens: s("inputTokens"), outputTokens: s("outputTokens"), flopsUsed: s("flopsUsed"), submittedAt: e.at,
        challengeDeadline: n("challengeDeadline"), coSigned: b("coSigned"), isChannel: b("isChannel"), seq: e.seq,
      });
      return;
    case "EvidenceStore.EvidenceCommitted": {
      const row = { hash: h("evidenceHash"), miner: h("miner") };
      await db.insert(t.evidence).values({ workId: h("workId"), ...row }).onConflictDoUpdate({ target: t.evidence.workId, set: row });
      return;
    }
    case "EvidenceStore.EvidenceAttested":
      await db.insert(t.attestations).values({ workId: h("workId"), verifier: h("verifier"), at: e.at }).onConflictDoNothing();
      return;
    case "EvidenceStore.EvidenceRequested": {
      // A new dispute starts afresh: an earlier statement that the evidence was missing no longer counts.
      const row = { requestedDeadline: n("deadline"), unavailable: false };
      await db.insert(t.evidence).values({ workId: h("workId"), ...row }).onConflictDoUpdate({ target: t.evidence.workId, set: row });
      return;
    }
    case "EvidenceStore.EvidenceUnavailable":
      await db.insert(t.evidence).values({ workId: h("workId"), unavailable: true })
        .onConflictDoUpdate({ target: t.evidence.workId, set: { unavailable: true } });
      return;
    case "EarningsVault.PaymentSplit":
      await db.insert(t.payments).values({
        workId: h("workId"), miner: h("miner"), agent: h("agent"), gross: s("amount"), minerShare: s("minerShare"),
        auditShare: s("auditShare"), networkShare: s("networkShare"), releasableAt: n("releasableAt"), splitAt: e.at, seq: e.seq,
      });
      return;
    case "EarningsVault.EarningsWithdrawn":
      await db.update(t.payments).set({ withdrawn: true }).where(eq(t.payments.workId, h("workId")));
      return;
    case "EarningsVault.ExposureReleased":
      await db.update(t.payments).set({ exposureReleased: true }).where(eq(t.payments.workId, h("workId")));
      return;
    case "EarningsVault.EarningsFrozen":
      await db.update(t.payments).set({ frozen: b("frozen") }).where(eq(t.payments.workId, h("workId")));
      return;
    case "EarningsVault.EarningsCleared":
      await db.update(t.payments).set({ clearedEarly: true, releasableAt: sql`least(${t.payments.releasableAt}, ${e.at}::bigint)` }).where(eq(t.payments.workId, h("workId")));
      return;
    case "EarningsVault.EarningsRefunded":
      // The vault lifts the freeze here without an EarningsFrozen event.
      await db.update(t.payments).set({ refunded: s("amount"), frozen: false }).where(eq(t.payments.workId, h("workId")));
      return;

    // --- audits and disputes ---
    case "DisputeManager.AuditReported":
      await db.insert(t.audits).values({
        workId: h("workId"), turnIndex: n("turnIndex"), pass: b("pass"), evidenceHash: h("evidenceHash"), reason: s("reason"),
        operatorAdjudicated: b("operatorAdjudicated"), ...stamp,
      });
      // A failed audit takes over a dispute in which the miner is already silent. Any other pending fraud verdict refuses it.
      if (!b("pass"))
        await db.update(t.disputes).set({ claim: FAILED_AUDIT, turnIndex: n("turnIndex") })
          .where(and(eq(t.disputes.workId, h("workId")), eq(t.disputes.status, "VerdictPending"), eq(t.disputes.verdict, "Fraud")));
      return;
    case "DisputeManager.DisputeOpened": {
      const turns = await db.select({ turns: t.proofs.turns }).from(t.proofs).where(eq(t.proofs.workId, h("workId")));
      await db.insert(t.disputes).values({
        id: h("disputeId"), workId: h("workId"), challenger: h("challenger"), miner: h("miner"), turnIndex: n("turnIndex"),
        claim: n("claim"), status: "AwaitingResponse", bond: s("bond"), openedAt: e.at, deadline: n("deadline"),
        lo: 0, hi: turns[0]?.turns ?? 0, seq: e.seq,
      });
      return;
    }
    case "DisputeManager.DisputeResponded":
      await db.update(t.disputes).set({
        // A late answer also removes the pending verdict that rested on the miner's silence.
        status: "AwaitingVerdict", verdict: "None", reason: null, executableAt: null, turnIndex: n("turnIndex"), deadline: e.at + VERDICT_TIMEOUT,
      }).where(eq(t.disputes.id, h("disputeId")));
      return;
    case "DisputeManager.BisectionAbandoned":
      await db.update(t.disputes).set({ status: "AwaitingVerdict", deadline: n("deadline") }).where(eq(t.disputes.id, h("disputeId")));
      return;
    case "DisputeManager.BisectionStarted":
      await db.update(t.disputes).set({ status: "Bisecting", lo: n("lo"), hi: n("hi"), deadline: n("deadline") }).where(eq(t.disputes.id, h("disputeId")));
      return;
    case "DisputeManager.BisectionNarrowed":
      // One turn left: the miner now has to open exactly that turn.
      await db.update(t.disputes).set({
        lo: n("lo"), hi: n("hi"), deadline: n("deadline"),
        ...(n("hi") - n("lo") <= 1 ? { status: "AwaitingResponse" as const, turnIndex: n("lo") } : {}),
      }).where(eq(t.disputes.id, h("disputeId")));
      return;
    case "DisputeManager.VerdictPosted":
      await db.update(t.disputes).set({
        status: "VerdictPending", verdict: verdictNames[n("verdict")] ?? "None", evidenceHash: h("evidenceHash"), reason: s("reason"),
        verdictAt: e.at, executableAt: n("executableAt"), operatorAdjudicated: b("operatorAdjudicated"),
      }).where(eq(t.disputes.id, h("disputeId")));
      return;
    case "DisputeManager.VerdictOverturned": {
      const verdict = verdictNames[n("verdict")] ?? "None";
      await db.update(t.disputes).set({
        verdict, evidenceHash: h("evidenceHash"), overturned: { reason: s("reason"), verdict, at: e.at },
        // A verdict changed to Fraud waits one more appeal window, as long as the first one.
        // "None" sends an acquittal back for a new ruling.
        ...(verdict === "None" ? { status: "AwaitingVerdict" as const, executableAt: null, deadline: e.at + VERDICT_TIMEOUT } : {}),
        ...(verdict === "Fraud" ? { executableAt: sql`${e.at}::bigint + ${t.disputes.executableAt} - ${t.disputes.verdictAt}` } : {}),
      }).where(eq(t.disputes.id, h("disputeId")));
      return;
    }
    case "DisputeManager.DisputeResolved":
      await db.update(t.disputes).set({
        status: "Resolved", verdict: verdictNames[n("verdict")] ?? "None", slashed: s("slashed"), refunded: s("refunded"),
        bounty: s("bounty"), resolvedAt: e.at,
      }).where(eq(t.disputes.id, h("disputeId")));
      return;

    // --- staking and rewards ---
    case "StakingPool.Staked":
      await db.insert(t.stakes).values({ account: h("account"), staked: s("amount") })
        .onConflictDoUpdate({ target: t.stakes.account, set: { staked: plus(t.stakes.staked, s("amount")) } });
      return;
    case "StakingPool.UnstakeStarted":
      await db.update(t.stakes).set({
        staked: minus(t.stakes.staked, s("amount")), pending: plus(t.stakes.pending, s("amount")), withdrawableAt: n("withdrawableAt"),
      }).where(eq(t.stakes.account, h("account")));
      return;
    case "StakingPool.Unstaked":
      await db.update(t.stakes).set({ pending: minus(t.stakes.pending, s("amount")), withdrawableAt: null }).where(eq(t.stakes.account, h("account")));
      return;
    case "StakingPool.RewardClaimed":
      await db.update(t.stakes).set({ claimed: plus(t.stakes.claimed, s("amount")) }).where(eq(t.stakes.account, h("account")));
      return;
    case "RewardReserve.Released":
      await db.insert(t.releases).values({ amount: s("amount"), toStakers: s("toStakers"), toEpochs: s("toEpochs"), era: n("era"), at: e.at, seq: e.seq });
      return;
    case "RewardReserve.RootPosted": {
      const row = {
        root: h("root"), total: s("total"), uri: s("uri"), postedAt: e.at, claimableAt: n("claimableAt"), cancelled: false,
        cancelReason: null, claimedTotal: "0",
      };
      await db.insert(t.epochs).values({ epoch: n("epoch"), ...row }).onConflictDoUpdate({ target: t.epochs.epoch, set: row });
      return;
    }
    case "RewardReserve.RootCancelled":
      await db.update(t.epochs).set({ cancelled: true, cancelReason: s("reason") }).where(eq(t.epochs.epoch, n("epoch")));
      return;
    case "RewardReserve.RewardPaid":
      await db.insert(t.claims).values({ epoch: n("epoch"), account: h("account"), amount: s("amount"), at: e.at });
      await db.update(t.epochs).set({ claimedTotal: plus(t.epochs.claimedTotal, s("amount")) }).where(eq(t.epochs.epoch, n("epoch")));
      return;

    // --- compute units ---
    case "ComputeUnits.ReservationCreated":
      await db.insert(t.units).values({
        id: s("id"), miner: h("miner"), modelHash: h("modelHash"), flopsPerHour: s("flopsPerHour"), start: n("start"), end: n("end"),
        pricePerUnit: s("pricePerUnit"), bondPerUnit: s("bondPerUnit"), unitsTotal: s("units"), seq: e.seq,
      });
      return;
    case "ComputeUnits.ReservationCancelled":
      await db.update(t.units).set({ cancelledUnits: plus(t.units.cancelledUnits, s("unsoldUnits")) }).where(eq(t.units.id, s("id")));
      return;
    case "ComputeUnits.UnitsBought":
      await db.update(t.units).set({ unitsSold: plus(t.units.unitsSold, s("units")) }).where(eq(t.units.id, s("id")));
      return;
    case "ComputeUnits.UnitsRedeemed":
      await db.insert(t.redemptions).values({
        redemptionId: h("redemptionId"), id: s("id"), holder: h("holder"), units: s("units"),
        requestCommitment: h("requestCommitment"), deliverBy: n("deliverBy"), state: "open", seq: e.seq,
      });
      return;
    case "ComputeUnits.DeliveryProven":
      await db.update(t.redemptions).set({ state: "proven", workId: h("workId") }).where(eq(t.redemptions.redemptionId, h("redemptionId")));
      return;
    case "ComputeUnits.RedemptionDelivered":
      await db.update(t.redemptions).set({ state: "delivered", workId: /^0x0+$/.test(s("workId")) ? null : h("workId") })
        .where(eq(t.redemptions.redemptionId, h("redemptionId")));
      return;
    case "ComputeUnits.RedemptionFailed":
      await db.update(t.redemptions).set({ state: "failed" }).where(eq(t.redemptions.redemptionId, h("redemptionId")));
      return;
    case "ComputeUnits.TransferSingle":
      await moveUnits(db, s("from"), s("to"), s("id"), s("value"));
      return;
    case "ComputeUnits.TransferBatch": {
      const ids = JSON.parse(s("ids")) as string[];
      const values = JSON.parse(s("values")) as string[];
      for (const [i, id] of ids.entries()) await moveUnits(db, s("from"), s("to"), id, values[i] ?? "0");
      return;
    }

    // --- hash-locked deals ---
    case "HashlockEscrow.Locked":
      await db.insert(t.deals).values({
        id: h("id"), sender: h("sender"), recipient: h("recipient"), token: h("token"), amount: s("amount"), hashlock: h("hashlock"),
        timeout: n("timeout"), state: "locked", createdAt: e.at, seq: e.seq,
      });
      return;
    case "HashlockEscrow.Claimed":
      await db.update(t.deals).set({ state: "claimed", preimage: h("preimage") }).where(eq(t.deals.id, h("id")));
      return;
    case "HashlockEscrow.Refunded":
      await db.update(t.deals).set({ state: "refunded" }).where(eq(t.deals.id, h("id")));
      return;

    default:
      // Every other event stays available in the raw events table.
      return;
  }
}

async function moveUnits(db: Database, from: string, to: string, id: string, value: string) {
  if (from !== ZERO)
    await db.update(t.holdings).set({ units: minus(t.holdings.units, value) }).where(and(eq(t.holdings.id, id), eq(t.holdings.account, from as Hex)));
  if (to !== ZERO)
    await db.insert(t.holdings).values({ id, account: to as Hex, units: value })
      .onConflictDoUpdate({ target: [t.holdings.id, t.holdings.account], set: { units: plus(t.holdings.units, value) } });
}
