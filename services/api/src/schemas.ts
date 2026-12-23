import type * as T from "@infer/protocol";
import { z } from "zod";

/** Response schemas. `Checks` at the bottom fails to compile when one drifts from the shared api-types. */
const hexOf = (len?: number) => z.string().regex(len ? new RegExp(`^0x[0-9a-f]{${len}}$`) : /^0x[0-9a-f]*$/) as unknown as z.ZodType<T.Hex>;
const address = hexOf(40).describe("Address, lower-case hex");
const hash = hexOf(64).describe("32-byte value, lower-case hex");
const uint = z.string().regex(/^\d+$/);
const amount = uint.describe("Token base units as a decimal string");
const unix = z.number().int().nonnegative().describe("Unix seconds");
const count = z.number().int().nonnegative();
const bool = z.boolean();
const text = z.string();

const claim = z.enum(["WrongModel", "BadFingerprint", "BadTranscript", "EvidenceUnavailable", "FailedAudit"]);
const disputeStatus = z.enum(["AwaitingResponse", "Bisecting", "AwaitingVerdict", "VerdictPending", "Resolved"]);
export const minerState = z.enum(["Active", "Unstaking", "Ejected"]);
export const workStatus = z.enum(["Requested", "Accepted", "Submitted", "Settled", "Refunded", "Cancelled", "Open", "Closing"]);
export const dealState = z.enum(["locked", "claimed", "refunded"]);

export const minerSummary = z.object({
  address, endpoint: text, tier: z.enum(["SOFT", "HARD"]), state: minerState, frozen: bool, suspended: bool, demo: bool, stake: amount,
  capacityGn: uint, load: uint, lastSeen: unix.nullable(), reportedLastSeen: unix.nullable(), registeredAt: unix,
  models: z.array(z.object({ modelHash: hash, modelId: text, priceInPerM: amount, priceOutPerM: amount })),
  verifiedFlops: uint, settledWork: count, audits: z.object({ passed: count, failed: count }),
});
export const workSummary = z.object({
  id: hash, kind: z.enum(["session", "channel"]), agent: address, miner: address.nullable(), modelHash: hash, modelId: text.nullable(),
  demo: bool, status: workStatus,
  proofStatus: z.enum(["Recorded", "InWindow", "AuditedPass", "Disputed", "Slashed", "Final"]).nullable(),
  amount, createdAt: unix, challengeDeadline: unix.nullable(),
});
export const auditItem = z.object({ workId: hash, turnIndex: count, pass: bool, evidenceHash: hash, reason: text, operatorAdjudicated: bool, at: unix, txHash: hash });
export const disputeSummary = z.object({
  id: hash, workId: hash, challenger: address, miner: address, turnIndex: count, claim, status: disputeStatus,
  verdict: z.enum(["None", "Fraud", "Frivolous"]), bond: amount, openedAt: unix, deadline: unix, executableAt: unix.nullable(),
  reason: text.nullable(), operatorAdjudicated: bool.nullable(), slashed: amount.nullable(), refunded: amount.nullable(), bounty: amount.nullable(),
});
export const slashItem = z.object({ miner: address, workId: hash, amount, liveness: bool, at: unix, txHash: hash });
export const protocolEvent = z.object({
  id: text, contract: text, name: text, args: z.record(z.string(), z.union([z.string(), z.boolean()])),
  blockNumber: count, logIndex: count, txHash: hash, at: unix, workId: hash.nullable(),
});
export const minerDetail = minerSummary.extend({
  lockedExposure: amount, activeWork: count, unstakeWithdrawableAt: unix.nullable(),
  earnings: z.object({ held: amount, withdrawable: amount, withdrawn: amount }),
  recentWork: z.array(workSummary), disputes: z.array(disputeSummary), slashes: z.array(slashItem),
});
export const workDetail = workSummary.extend({
  signer: address, preferredMiner: address.nullable(), flops: uint, maxLatencyMs: count.nullable(), confidential: bool,
  requestCommitment: hash.nullable(), acceptDeadline: unix.nullable(), expiry: unix.nullable(), deposit: amount.nullable(),
  proof: z.object({
    transcriptRoot: hash, fingerprintCommitment: hash, evidenceHash: hash, turns: count, inputTokens: count, outputTokens: count,
    flopsUsed: uint, submittedAt: unix, challengeDeadline: unix, coSigned: bool,
  }).nullable(),
  evidence: z.object({ hash: hash.nullable(), attestedBy: z.array(address), unavailable: bool }),
  payment: z.object({
    gross: amount, minerShare: amount, auditShare: amount, networkShare: amount, releasableAt: unix, frozen: bool, withdrawn: bool,
    refunded: amount.nullable(), clearedEarly: bool,
  }).nullable(),
  audits: z.array(auditItem), disputes: z.array(disputeSummary), timeline: z.array(protocolEvent),
});
export const disputeDetail = disputeSummary.extend({
  lo: count, hi: count, evidenceHash: hash.nullable(),
  overturned: z.object({ reason: text, verdict: text, at: unix }).nullable(), timeline: z.array(protocolEvent),
});
export const verifierItem = z.object({ address, signingKey: address, stake: amount, approved: bool, registeredAt: unix, feesClaimed: amount });
export const networkStats = z.object({
  minersActive: count.describe("Miners that can take work now, demo miners included"), minersDemo: count.describe("How many of minersActive are demo miners"),
  modelsServed: count, sessionsSettled: count, channelsSettled: count, openRequests: count, inputTokens: uint, outputTokens: uint,
  verifiedFlops: uint.describe("Miner-reported flops of settled work that passed an audit or left its challenge window without an upheld dispute"),
  paidToMiners: amount.describe("Miner shares already withdrawn"), auditsPassed: count, auditsFailed: count, disputesOpen: count, minersSlashed: count,
  indexedBlock: z.number().int(), indexedAt: unix.describe("Timestamp of the indexed block"), operatorAdjudicated: bool,
});
export const modelItem = z.object({
  modelId: text, modelHash: hash, miners: count, minPriceInPerM: amount, minPriceOutPerM: amount, contextLength: count.nullable(),
  toolCalls: bool.nullable(), demo: bool, known: bool,
});
export const epochItem = z.object({
  epoch: count, root: hash, total: amount, uri: text, postedAt: unix, claimableAt: unix, cancelled: bool, cancelReason: text.nullable(), claimedTotal: amount,
});
export const rewardsOverview = z.object({
  funded: bool, reserveBalance: amount, epochBudget: amount, totalReleased: amount, currentEra: count, currentDailyRelease: amount,
  currentEpoch: count, epochs: z.array(epochItem),
});
export const epochDetail = epochItem.extend({
  allocations: z.array(z.object({ account: address, amount, roles: z.object({ miner: amount, verifier: amount, agent: amount }) })),
  excluded: z.array(z.object({ workId: hash, reason: text })),
});
export const claimItem = z.object({ epoch: count, account: address, amount, proof: z.array(hash), claimableAt: unix, claimed: bool });
export const stakeView = z.object({ address, staked: amount, pendingUnstake: amount, withdrawableAt: unix.nullable(), earned: amount });
export const unitItem = z.object({
  id: uint, miner: address, demo: bool, modelHash: hash, modelId: text.nullable(), flopsPerHour: uint, start: unix, end: unix,
  pricePerUnit: amount, bondPerUnit: amount, unitsTotal: uint, unitsSold: uint, cancelledUnits: uint,
});
export const unitHolding = z.object({
  id: uint, units: uint,
  redemptions: z.array(z.object({ redemptionId: hash, units: uint, deliverBy: unix, state: z.enum(["open", "proven", "delivered", "failed"]) })),
});
export const dealItem = z.object({
  id: hash, sender: address, recipient: address, token: address, amount, hashlock: hash, timeout: unix, state: dealState, preimage: hash.nullable(), createdAt: unix,
});
export const accountView = z.object({ address, work: z.array(workSummary), openChannels: z.array(workSummary), isMiner: bool, isVerifier: bool });
export const serviceStatus = z.object({
  services: z.array(z.object({ name: text, ok: bool, latencyMs: count.nullable() })),
  chainHead: count.nullable(), indexedBlock: z.number().int(), lagBlocks: count.nullable(), reserveFunded: bool,
});
export const health = z.object({ ok: bool, service: text, version: text });
export const errorBody = z.object({ error: z.object({ code: text, message: text }) });
export const page = <S extends z.ZodType>(item: S) => z.object({ items: z.array(item), nextCursor: z.string().nullable() });

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Checks = [
  Same<z.infer<typeof minerSummary>, T.MinerSummary>, Same<z.infer<typeof minerDetail>, T.MinerDetail>,
  Same<z.infer<typeof workSummary>, T.WorkSummary>, Same<z.infer<typeof workDetail>, T.WorkDetail>,
  Same<z.infer<typeof auditItem>, T.AuditItem>, Same<z.infer<typeof disputeSummary>, T.DisputeSummary>,
  Same<z.infer<typeof disputeDetail>, T.DisputeDetail>, Same<z.infer<typeof slashItem>, T.SlashItem>,
  Same<z.infer<typeof verifierItem>, T.VerifierItem>, Same<z.infer<typeof protocolEvent>, T.ProtocolEvent>,
  Same<z.infer<typeof networkStats>, T.NetworkStats>, Same<z.infer<typeof modelItem>, T.ModelItem>,
  Same<z.infer<typeof rewardsOverview>, T.RewardsOverview>, Same<z.infer<typeof epochItem>, T.EpochItem>,
  Same<z.infer<typeof epochDetail>, T.EpochDetail>, Same<z.infer<typeof claimItem>, T.ClaimItem>,
  Same<z.infer<typeof stakeView>, T.StakeView>, Same<z.infer<typeof unitItem>, T.UnitItem>,
  Same<z.infer<typeof unitHolding>, T.UnitHolding>, Same<z.infer<typeof dealItem>, T.DealItem>,
  Same<z.infer<typeof accountView>, T.AccountView>, Same<z.infer<typeof serviceStatus>, T.ServiceStatus>,
];
/** Compiles only while every entry of Checks is `true`. */
export const schemasMatchApiTypes: Checks extends true[] ? true : never = true;
