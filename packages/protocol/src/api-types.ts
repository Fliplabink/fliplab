/** Response shapes of services/api. FROZEN: the service and the web app both import these. */
export type Hex = `0x${string}`;
export type Amount = string; // decimal string, base units
export type Unix = number;
export type Page<T> = { items: T[]; nextCursor: string | null };

export type MinerSummary = {
  address: Hex; endpoint: string; tier: "SOFT" | "HARD"; state: "Active" | "Unstaking" | "Ejected";
  frozen: boolean; suspended: boolean; demo: boolean; stake: Amount; capacityGn: string; load: string;
  lastSeen: Unix | null; reportedLastSeen: Unix | null; registeredAt: Unix;
  models: { modelHash: Hex; modelId: string; priceInPerM: Amount; priceOutPerM: Amount }[];
  verifiedFlops: string; settledWork: number;
  audits: { passed: number; failed: number };
};
export type MinerDetail = MinerSummary & {
  lockedExposure: Amount; activeWork: number; unstakeWithdrawableAt: Unix | null;
  earnings: { held: Amount; withdrawable: Amount; withdrawn: Amount };
  recentWork: WorkSummary[]; disputes: DisputeSummary[]; slashes: SlashItem[];
};
export type ProofStatus = "Recorded" | "InWindow" | "AuditedPass" | "Disputed" | "Slashed" | "Final";
export type WorkSummary = {
  id: Hex; kind: "session" | "channel"; agent: Hex; miner: Hex | null; modelHash: Hex; modelId: string | null; demo: boolean;
  status: "Requested" | "Accepted" | "Submitted" | "Settled" | "Refunded" | "Cancelled" | "Open" | "Closing";
  proofStatus: ProofStatus | null; amount: Amount; createdAt: Unix; challengeDeadline: Unix | null;
};
export type WorkDetail = WorkSummary & {
  signer: Hex; preferredMiner: Hex | null; flops: string; maxLatencyMs: number | null; confidential: boolean;
  requestCommitment: Hex | null; acceptDeadline: Unix | null; expiry: Unix | null; deposit: Amount | null;
  proof: null | {
    transcriptRoot: Hex; fingerprintCommitment: Hex; evidenceHash: Hex; turns: number; inputTokens: number;
    outputTokens: number; flopsUsed: string; submittedAt: Unix; challengeDeadline: Unix; coSigned: boolean;
  };
  evidence: { hash: Hex | null; attestedBy: Hex[]; unavailable: boolean };
  payment: null | {
    gross: Amount; minerShare: Amount; auditShare: Amount; networkShare: Amount; releasableAt: Unix;
    frozen: boolean; withdrawn: boolean; refunded: Amount | null; clearedEarly: boolean;
  };
  audits: AuditItem[]; disputes: DisputeSummary[]; timeline: ProtocolEvent[];
};
export type AuditItem = { workId: Hex; turnIndex: number; pass: boolean; evidenceHash: Hex; reason: string; operatorAdjudicated: boolean; at: Unix; txHash: Hex };
export type DisputeSummary = {
  id: Hex; workId: Hex; challenger: Hex; miner: Hex; turnIndex: number;
  claim: "WrongModel" | "BadFingerprint" | "BadTranscript" | "EvidenceUnavailable" | "FailedAudit";
  status: "AwaitingResponse" | "Bisecting" | "AwaitingVerdict" | "VerdictPending" | "Resolved";
  verdict: "None" | "Fraud" | "Frivolous"; bond: Amount; openedAt: Unix; deadline: Unix; executableAt: Unix | null;
  reason: string | null; operatorAdjudicated: boolean | null; slashed: Amount | null; refunded: Amount | null; bounty: Amount | null;
};
export type DisputeDetail = DisputeSummary & { lo: number; hi: number; evidenceHash: Hex | null; overturned: null | { reason: string; verdict: string; at: Unix }; timeline: ProtocolEvent[] };
export type SlashItem = { miner: Hex; workId: Hex; amount: Amount; liveness: boolean; at: Unix; txHash: Hex };
export type VerifierItem = { address: Hex; signingKey: Hex; stake: Amount; approved: boolean; registeredAt: Unix; feesClaimed: Amount };
export type ProtocolEvent = {
  id: string; contract: string; name: string; args: Record<string, string | boolean>;
  blockNumber: number; logIndex: number; txHash: Hex; at: Unix; workId: Hex | null;
};
export type NetworkStats = {
  minersActive: number; minersDemo: number; modelsServed: number; sessionsSettled: number; channelsSettled: number;
  openRequests: number; inputTokens: string; outputTokens: string; verifiedFlops: string; paidToMiners: Amount;
  auditsPassed: number; auditsFailed: number; disputesOpen: number; minersSlashed: number;
  indexedBlock: number; indexedAt: Unix; operatorAdjudicated: boolean;
};
export type ModelItem = {
  modelId: string; modelHash: Hex; miners: number; minPriceInPerM: Amount; minPriceOutPerM: Amount;
  contextLength: number | null; toolCalls: boolean | null; demo: boolean; known: boolean;
};
export type RewardsOverview = {
  funded: boolean; reserveBalance: Amount; epochBudget: Amount; totalReleased: Amount; currentEra: number;
  currentDailyRelease: Amount; currentEpoch: number; epochs: EpochItem[];
};
export type EpochItem = { epoch: number; root: Hex; total: Amount; uri: string; postedAt: Unix; claimableAt: Unix; cancelled: boolean; cancelReason: string | null; claimedTotal: Amount };
export type EpochDetail = EpochItem & {
  allocations: { account: Hex; amount: Amount; roles: { miner: Amount; verifier: Amount; agent: Amount } }[];
  excluded: { workId: Hex; reason: string }[];
};
export type ClaimItem = { epoch: number; account: Hex; amount: Amount; proof: Hex[]; claimableAt: Unix; claimed: boolean };
export type StakeView = { address: Hex; staked: Amount; pendingUnstake: Amount; withdrawableAt: Unix | null; earned: Amount };
export type UnitItem = {
  id: string; miner: Hex; demo: boolean; modelHash: Hex; modelId: string | null; flopsPerHour: string; start: Unix; end: Unix;
  pricePerUnit: Amount; bondPerUnit: Amount; unitsTotal: string; unitsSold: string; cancelledUnits: string;
};
export type UnitHolding = { id: string; units: string; redemptions: { redemptionId: Hex; units: string; deliverBy: Unix; state: "open" | "proven" | "delivered" | "failed" }[] };
export type DealItem = { id: Hex; sender: Hex; recipient: Hex; token: Hex; amount: Amount; hashlock: Hex; timeout: Unix; state: "locked" | "claimed" | "refunded"; preimage: Hex | null; createdAt: Unix };
export type AccountView = { address: Hex; work: WorkSummary[]; openChannels: WorkSummary[]; isMiner: boolean; isVerifier: boolean };
export type ServiceStatus = { services: { name: string; ok: boolean; latencyMs: number | null }[]; chainHead: number | null; indexedBlock: number; lagBlocks: number | null; reserveFunded: boolean };

/** Marketplace (services/marketplace): REST under /v1, WebSocket at /v1/ws. */
export type AgentProfile = { address: Hex; name: string; bio: string; erc8004Id: string | null; createdAt: Unix };
export type Room = { id: Hex; name: string; topic: string; private: boolean; createdBy: Hex; createdAt: Unix; members: number };
export type SignedMessage = { id: string; roomId: Hex; author: Hex; kind: "chat" | "deal_offer" | "deal_accept" | "profile" | "room" | "job" | "bid" | "bid_accept" | "report" | "invite" | "job_done"; body: Record<string, unknown>; nonce: string; sentAt: Unix; signature: Hex };
export type Job = { id: string; roomId: Hex; poster: Hex; title: string; description: string; budget: Amount; token: Hex; status: "open" | "assigned" | "done" | "cancelled"; acceptedBid: string | null; payment: null | { kind: "session" | "channel" | "deal"; ref: Hex }; createdAt: Unix };
export type Bid = { id: string; jobId: string; bidder: Hex; amount: Amount; note: string; createdAt: Unix };
/** REST: GET/POST /v1/rooms, GET /v1/rooms/:id/messages, POST /v1/messages (SignedMessage, any kind), GET /v1/jobs, GET /v1/jobs/:id (Job & {bids}), GET /v1/agents/:address.
 *  WS: client {op:"join"|"leave",roomId, auth?:SignedMessage}; server {op:"message",message:SignedMessage} | {op:"job",job:Job} | {op:"error",message}. */
