import type { Hex } from "./api-types.js";

/** TypeScript views of packages/contracts/src/interfaces/Types.sol; amounts are bigint. */
export type TranscriptEntry = {
  sessionId: Hex; turnIndex: bigint; requestHash: Hex; responseHash: Hex; fingerprintHash: Hex;
  inputTokens: bigint; outputTokens: bigint; cumulativeAmount: bigint; miner: Hex; agent: Hex;
};
export type ChannelState = { channelId: Hex; nonce: bigint; cumulativeAmount: bigint; transcriptRoot: Hex; turnCount: number };
export type WorkResult = {
  transcriptRoot: Hex; fingerprintCommitment: Hex; evidenceHash: Hex; turns: number;
  inputTokens: bigint; outputTokens: bigint; flopsUsed: bigint;
};
export type VerdictData = { disputeId: Hex; workId: Hex; turnIndex: number; verdict: number; round: number; evidenceHash: Hex; reasonHash: Hex };
export type RequestAuth = { channelId: Hex; bodyHash: Hex; nonce: bigint; expiresAt: bigint };
export type SessionRequest = {
  modelHash: Hex; maxLatencyMs: number; flops: bigint; confidential: boolean; fee: bigint; agent: Hex;
  preferredMiner: Hex; acceptDeadline: bigint; requestCommitment: Hex;
};
export type ModelListing = { modelHash: Hex; modelId: string; priceInPerM: bigint; priceOutPerM: bigint };

export const Tier = { SOFT: 0, HARD: 1 } as const;
export const MinerState = { None: 0, Active: 1, Unstaking: 2, Ejected: 3 } as const;
export const SessionStatus = { None: 0, Requested: 1, Accepted: 2, Submitted: 3, Settled: 4, Refunded: 5, Cancelled: 6 } as const;
export const ChannelStatus = { None: 0, Open: 1, Closing: 2, Settled: 3, Refunded: 4 } as const;
export const DisputeStatus = { None: 0, AwaitingResponse: 1, Bisecting: 2, AwaitingVerdict: 3, VerdictPending: 4, Resolved: 5 } as const;
export const Verdict = { None: 0, Fraud: 1, Frivolous: 2 } as const;
export const Claim = { WrongModel: 0, BadFingerprint: 1, BadTranscript: 2, EvidenceUnavailable: 3, FailedAudit: 4 } as const;
export const VerdictRound = { First: 0, Appeal: 1, Audit: 2, Clearance: 3 } as const;
export type ClaimName = keyof typeof Claim;
export type VerdictName = keyof typeof Verdict;
/** Name of a numeric enum value, e.g. enumName(ChannelStatus, 2) === "Closing". */
export function enumName<T extends Record<string, number>>(e: T, value: number): keyof T & string {
  const k = Object.keys(e).find((x) => e[x] === value);
  if (k === undefined) throw new Error(`Unknown enum value ${value}`);
  return k;
}
