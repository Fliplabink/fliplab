import type { Address } from "viem";
import {
  ChannelStatus, Claim, DisputeStatus, MinerState, SessionStatus, Tier, Verdict, ZERO_ADDRESS, ZERO_HASH, deliveryTypedData, enumName, hashlockOf, transcriptLeafTypedData, transcriptLeaf,
  verifyEvidence, type ChannelState, type ClaimName, type EvidenceReport, type Hex, type ModelListing, type SessionRequest, type TranscriptEntry, type WorkResult,
} from "@infer/protocol";
import { Contracts, type ContractsOptions, type TxResult } from "./contracts.js";
import { InferError } from "./errors.js";
import { fetchEvidence } from "./evidence.js";
import type { FetchLike } from "./http.js";
import type { TypedSigner } from "./signer.js";

export type InferClientOptions = ContractsOptions & { evidenceUrl?: string; fetch?: FetchLike };
export type SpendLimits = {
  totalBudget: bigint; perChannelCap: bigint; perDayCap: bigint; expiry: bigint;
  /** Omit to allow any miner / any model. */
  miners?: readonly Address[]; models?: readonly Hex[];
};
export type ChannelInfo = {
  agent: Address; signer: Address; miner: Address; modelHash: Hex; deposit: bigint; expiry: bigint;
  status: keyof typeof ChannelStatus; nonce: bigint; cumulativeAmount: bigint; challengeEndsAt: bigint;
};
export const EMPTY_RESULT: WorkResult = {
  transcriptRoot: ZERO_HASH, fingerprintCommitment: ZERO_HASH, evidenceHash: ZERO_HASH, turns: 0, inputTokens: 0n, outputTokens: 0n, flopsUsed: 0n,
};

/** All on-chain actions, grouped by contract. Reads work without a wallet. */
export class InferClient {
  readonly contracts: Contracts;
  readonly evidenceUrl: string | undefined;
  private readonly fetchImpl: FetchLike | undefined;
  constructor(o: InferClientOptions) {
    this.contracts = new Contracts(o);
    this.evidenceUrl = o.evidenceUrl;
    this.fetchImpl = o.fetch;
  }

  readonly token = {
    balanceOf: (owner: Address) => this.contracts.tokenBalance(owner),
    transfer: (to: Address, amount: bigint) => this.contracts.transferToken(to, amount),
  };

  readonly registry = {
    register: async (a: { endpoint: string; models: readonly ModelListing[]; tier: keyof typeof Tier; capacityGn: bigint; stake: bigint }) => {
      await this.contracts.approveToken("MinerRegistry", a.stake);
      return this.contracts.write("MinerRegistry", "register", [a.endpoint, [...a.models], Tier[a.tier], a.capacityGn, a.stake]);
    },
    update: (endpoint: string, capacityGn: bigint) => this.contracts.write("MinerRegistry", "updateMiner", [endpoint, capacityGn]),
    setModel: (m: ModelListing) => this.contracts.write("MinerRegistry", "setModel", [m]),
    removeModel: (modelHash: Hex) => this.contracts.write("MinerRegistry", "removeModel", [modelHash]),
    addStake: async (amount: bigint) => {
      await this.contracts.approveToken("MinerRegistry", amount);
      return this.contracts.write("MinerRegistry", "addStake", [amount]);
    },
    heartbeat: (load: bigint) => this.contracts.write("MinerRegistry", "heartbeat", [load]),
    requestUnstake: () => this.contracts.write("MinerRegistry", "requestUnstake", []),
    withdrawStake: () => this.contracts.write("MinerRegistry", "withdrawStake", []),
    requiredStake: (capacityGn: bigint) => this.contracts.read("MinerRegistry", "requiredStake", [capacityGn]),
    models: (miner: Address) => this.contracts.read("MinerRegistry", "modelsOf", [miner]),
    get: async (miner: Address) => {
      const c = this.contracts;
      const [state, tier, endpoint, stake, models, capacity, frozen, active, exposure, work] = await Promise.all([
        c.read("MinerRegistry", "stateOf", [miner]), c.read("MinerRegistry", "tierOf", [miner]), c.read("MinerRegistry", "endpointOf", [miner]),
        c.read("MinerRegistry", "stakeOf", [miner]), c.read("MinerRegistry", "modelsOf", [miner]), c.read("MinerRegistry", "capacityOf", [miner]),
        c.read("MinerRegistry", "isFrozen", [miner]), c.read("MinerRegistry", "isActiveMiner", [miner]),
        c.read("MinerRegistry", "lockedExposureOf", [miner]), c.read("MinerRegistry", "activeWorkOf", [miner]),
      ]);
      return {
        address: miner, state: enumName(MinerState, state), tier: enumName(Tier, tier), endpoint, stake, models, frozen, active,
        capacityGn: capacity[0], load: capacity[1], lastSeen: capacity[2], lockedExposure: exposure, activeWork: work,
      };
    },
  };

  readonly verifiers = {
    register: async (signingKey: Address, stake: bigint) => {
      await this.contracts.approveToken("VerifierRegistry", stake);
      return this.contracts.write("VerifierRegistry", "register", [signingKey, stake]);
    },
    rotateSigningKey: (signingKey: Address) => this.contracts.write("VerifierRegistry", "rotateSigningKey", [signingKey]),
    requestUnstake: () => this.contracts.write("VerifierRegistry", "requestUnstake", []),
    withdrawStake: () => this.contracts.write("VerifierRegistry", "withdrawStake", []),
    claimFees: () => this.contracts.write("VerifierRegistry", "claimFees", []),
    activeCount: () => this.contracts.read("VerifierRegistry", "activeVerifierCount", []),
    isOperatorAdjudicated: () => this.contracts.read("VerifierRegistry", "isOperatorAdjudicated", []),
  };

  readonly sessions = {
    /** Pays from the wallet. `agent` is filled in. */
    request: async (r: Omit<SessionRequest, "agent" | "preferredMiner"> & { preferredMiner?: Address }): Promise<TxResult & { sessionId: Hex }> => {
      await this.contracts.approveToken("SessionEscrow", r.fee);
      const req = { ...r, agent: this.contracts.account().address, preferredMiner: r.preferredMiner ?? ZERO_ADDRESS };
      return this.sessionTx(await this.contracts.write("SessionEscrow", "postRequest", [req]));
    },
    /** Pays from `owner`'s SpendVault balance; the wallet is the session key. */
    requestFromVault: async (owner: Address, r: Omit<SessionRequest, "agent" | "preferredMiner"> & { preferredMiner?: Address }): Promise<TxResult & { sessionId: Hex }> =>
      this.sessionTx(await this.contracts.write("SpendVault", "postRequest", [owner, { ...r, agent: owner, preferredMiner: r.preferredMiner ?? ZERO_ADDRESS }])),
    accept: (id: Hex) => this.contracts.write("SessionEscrow", "accept", [id]),
    submitResult: (id: Hex, r: WorkResult, agentSig: Hex, minerSig: Hex) => this.contracts.write("SessionEscrow", "submitResult", [id, r, agentSig, minerSig]),
    confirm: (id: Hex) => this.contracts.write("SessionEscrow", "confirm", [id]),
    finalize: (id: Hex) => this.contracts.write("SessionEscrow", "finalize", [id]),
    timeout: (id: Hex) => this.contracts.write("SessionEscrow", "timeout", [id]),
    /** For the miner: hands an accepted session back before its deadline, for example when the prompt never came. Full refund, no penalty. */
    releaseByMiner: (id: Hex) => this.contracts.write("SessionEscrow", "releaseByMiner", [id]),
    cancel: (id: Hex) => this.contracts.write("SessionEscrow", "cancel", [id]),
    get: async (id: Hex) => {
      const [request, status, miner, signer, acceptedAt, submittedAt] = await this.contracts.read("SessionEscrow", "sessionOf", [id]);
      return { request, status: enumName(SessionStatus, status), miner, signer, acceptedAt, submittedAt };
    },
  };
  private sessionTx(tx: TxResult): TxResult & { sessionId: Hex } {
    return { ...tx, sessionId: this.contracts.event("SessionEscrow", "SessionRequested", tx.receipt).sessionId as Hex };
  }

  readonly channels = {
    open: async (a: { miner: Address; modelHash: Hex; deposit: bigint; expiry: bigint }): Promise<TxResult & { channelId: Hex }> => {
      await this.contracts.approveToken("ComputeChannel", a.deposit);
      return this.channelTx(await this.contracts.write("ComputeChannel", "openChannel", [a.miner, a.modelHash, a.deposit, a.expiry]));
    },
    openFromVault: async (owner: Address, a: { miner: Address; modelHash: Hex; deposit: bigint; expiry: bigint }): Promise<TxResult & { channelId: Hex }> =>
      this.channelTx(await this.contracts.write("SpendVault", "openChannel", [owner, a.miner, a.modelHash, a.deposit, a.expiry])),
    topUp: async (id: Hex, amount: bigint) => {
      await this.contracts.approveToken("ComputeChannel", amount);
      return this.contracts.write("ComputeChannel", "topUp", [id, amount]);
    },
    topUpFromVault: (owner: Address, id: Hex, amount: bigint) => this.contracts.write("SpendVault", "topUpChannel", [owner, id, amount]),
    closeCooperative: (s: ChannelState, r: WorkResult, agentSig: Hex, minerSig: Hex) => this.contracts.write("ComputeChannel", "closeCooperative", [s, r, agentSig, minerSig]),
    closeByMiner: (s: ChannelState, r: WorkResult, agentSig: Hex) => this.contracts.write("ComputeChannel", "closeByMiner", [s, r, agentSig]),
    closeByAgent: (id: Hex) => this.contracts.write("ComputeChannel", "closeByAgent", [id]),
    challenge: (s: ChannelState, r: WorkResult, agentSig: Hex) => this.contracts.write("ComputeChannel", "challengeClose", [s, r, agentSig]),
    finalize: (id: Hex) => this.contracts.write("ComputeChannel", "finalizeClose", [id]),
    release: (id: Hex) => this.contracts.write("ComputeChannel", "releaseByMiner", [id]),
    expire: (id: Hex) => this.contracts.write("ComputeChannel", "expire", [id]),
    get: async (id: Hex): Promise<ChannelInfo> => {
      const [agent, signer, miner, modelHash, deposit, expiry, status, nonce, cumulativeAmount, challengeEndsAt] = await this.contracts.read("ComputeChannel", "channelOf", [id]);
      return { agent, signer, miner, modelHash, deposit, expiry, status: enumName(ChannelStatus, status), nonce, cumulativeAmount, challengeEndsAt };
    },
  };
  private channelTx(tx: TxResult): TxResult & { channelId: Hex } {
    return { ...tx, channelId: this.contracts.event("ComputeChannel", "ChannelOpened", tx.receipt).channelId as Hex };
  }

  readonly proofs = {
    exists: (id: Hex) => this.contracts.read("ProofRegistry", "exists", [id]),
    get: (id: Hex) => this.contracts.read("ProofRegistry", "proofOf", [id]),
    verifyEntry: (id: Hex, entry: TranscriptEntry, proof: readonly Hex[]) => this.contracts.read("ProofRegistry", "verifyEntry", [id, entry, [...proof]]),
    /** Downloads the evidence of a finished work and compares every hash with the chain. Does not re-run the model. */
    checkEvidence: async (id: Hex, baseUrl = this.evidenceUrl): Promise<EvidenceReport> => {
      if (!baseUrl) throw new InferError("no_evidence_url", "Set evidenceUrl to download evidence");
      const p = await this.proofs.get(id);
      if (p.submittedAt === 0n) throw new InferError("unknown_work", "No finished work is recorded with this id");
      const bytes = await fetchEvidence(baseUrl, p.result.evidenceHash, { fetch: this.fetchImpl });
      return verifyEvidence(bytes, { ...p.result, workId: id, miner: p.miner, agent: p.agent });
    },
  };

  readonly earnings = {
    get: async (id: Hex) => {
      const [miner, agent, gross, held, releasableAt, frozen, withdrawn, refunded] = await this.contracts.read("EarningsVault", "earningOf", [id]);
      return { miner, agent, gross, held, releasableAt, frozen, withdrawn, refunded };
    },
    withdraw: (id: Hex) => this.contracts.write("EarningsVault", "withdraw", [id]),
    withdrawMany: (ids: readonly Hex[]) => this.contracts.write("EarningsVault", "withdrawMany", [[...ids]]),
  };

  readonly disputes = {
    bond: () => this.contracts.read("DisputeManager", "challengeBond", []),
    activeFor: (workId: Hex) => this.contracts.read("DisputeManager", "activeDisputeOf", [workId]),
    /**
     * With `bond` omitted, tries the free path first (paying buyer's first dispute, active verifiers) and only then
     * approves and posts the full bond.
     */
    open: async (a: { workId: Hex; turnIndex: number; claim: ClaimName; bond?: bigint }): Promise<TxResult & { disputeId: Hex; bond: bigint }> => {
      const claim = Claim[a.claim];
      let bond = a.bond;
      if (bond === undefined) {
        const free = await this.contracts.public
          .simulateContract({ address: this.contracts.address("DisputeManager"), abi: openDisputeAbi, functionName: "openDispute", args: [a.workId, a.turnIndex, claim, 0n], account: this.contracts.account() })
          .then(() => true, () => false);
        bond = free ? 0n : await this.disputes.bond();
      }
      if (bond > 0n) await this.contracts.approveToken("DisputeManager", bond);
      const tx = await this.contracts.write("DisputeManager", "openDispute", [a.workId, a.turnIndex, claim, bond]);
      return { ...tx, bond, disputeId: this.contracts.event("DisputeManager", "DisputeOpened", tx.receipt).disputeId as Hex };
    },
    respond: async (a: { disputeId: Hex; entry: TranscriptEntry; proof: readonly Hex[]; signer: TypedSigner }) => {
      const signature = await a.signer.signTypedData(transcriptLeafTypedData(this.contracts.ctx("DisputeManager"), transcriptLeaf(a.entry)));
      return this.contracts.write("DisputeManager", "respond", [a.disputeId, a.entry, [...a.proof], signature]);
    },
    startBisection: (id: Hex) => this.contracts.write("DisputeManager", "startBisection", [id]),
    bisect: (id: Hex, midCommitment: Hex) => this.contracts.write("DisputeManager", "bisect", [id, midCommitment]),
    resolveTimeout: (id: Hex) => this.contracts.write("DisputeManager", "resolveTimeout", [id]),
    resolveUnavailable: (id: Hex) => this.contracts.write("DisputeManager", "resolveUnavailable", [id]),
    execute: (id: Hex) => this.contracts.write("DisputeManager", "execute", [id]),
    get: async (id: Hex) => {
      const d = await this.contracts.read("DisputeManager", "disputeOf", [id]);
      return { ...d, claim: enumName(Claim, d.claim), status: enumName(DisputeStatus, d.status), verdict: enumName(Verdict, d.verdict) };
    },
  };

  readonly staking = {
    stake: async (amount: bigint) => {
      await this.contracts.approveToken("StakingPool", amount);
      return this.contracts.write("StakingPool", "stake", [amount]);
    },
    requestUnstake: (amount: bigint) => this.contracts.write("StakingPool", "requestUnstake", [amount]),
    withdraw: () => this.contracts.write("StakingPool", "withdraw", []),
    claim: () => this.contracts.write("StakingPool", "claim", []),
    get: async (account: Address) => {
      const c = this.contracts;
      const [staked, earned, pending, total] = await Promise.all([
        c.read("StakingPool", "stakedOf", [account]), c.read("StakingPool", "earned", [account]),
        c.read("StakingPool", "pendingUnstakeOf", [account]), c.read("StakingPool", "totalStaked", []),
      ]);
      return { staked, earned, pendingUnstake: pending[0], withdrawableAt: pending[1], totalStaked: total };
    },
  };

  readonly rewards = {
    fund: async (amount: bigint) => {
      await this.contracts.approveToken("RewardReserve", amount);
      return this.contracts.write("RewardReserve", "fund", [amount]);
    },
    release: () => this.contracts.write("RewardReserve", "release", []),
    claim: (a: { epoch: bigint; account: Address; amount: bigint; proof: readonly Hex[] }) => this.contracts.write("RewardReserve", "claim", [a.epoch, a.account, a.amount, [...a.proof]]),
    isClaimed: (epoch: bigint, account: Address) => this.contracts.read("RewardReserve", "claimed", [epoch, account]),
    rootOf: async (epoch: bigint) => {
      const [root, total, claimableAt, cancelled] = await this.contracts.read("RewardReserve", "rootOf", [epoch]);
      return { root, total, claimableAt, cancelled };
    },
    overview: async () => {
      const c = this.contracts;
      const [reserveBalance, currentEra, currentDailyRelease, totalReleased, currentEpoch, epochBudget] = await Promise.all([
        c.read("RewardReserve", "reserveBalance", []), c.read("RewardReserve", "currentEra", []), c.read("RewardReserve", "currentDailyRelease", []),
        c.read("RewardReserve", "totalReleased", []), c.read("RewardReserve", "currentEpoch", []), c.read("RewardReserve", "epochBudget", []),
      ]);
      return { reserveBalance, currentEra, currentDailyRelease, totalReleased, currentEpoch, epochBudget };
    },
  };

  readonly spendVault = {
    deposit: async (amount: bigint) => {
      await this.contracts.approveToken("SpendVault", amount);
      return this.contracts.write("SpendVault", "deposit", [amount]);
    },
    withdraw: (amount: bigint) => this.contracts.write("SpendVault", "withdraw", [amount]),
    setDelegate: (delegate: Address, l: SpendLimits) =>
      this.contracts.write("SpendVault", "setDelegate", [
        delegate,
        { totalBudget: l.totalBudget, perChannelCap: l.perChannelCap, perDayCap: l.perDayCap, expiry: l.expiry, anyMiner: l.miners === undefined, anyModel: l.models === undefined },
        [...(l.miners ?? [])], [...(l.models ?? [])],
      ]),
    revokeDelegate: (delegate: Address) => this.contracts.write("SpendVault", "revokeDelegate", [delegate]),
    balanceOf: (owner: Address) => this.contracts.read("SpendVault", "balanceOf", [owner]),
    remaining: (owner: Address, delegate: Address) => this.contracts.read("SpendVault", "remaining", [owner, delegate]),
    limitsOf: async (owner: Address, delegate: Address) => {
      const [limits, spent, spentToday] = await this.contracts.read("SpendVault", "limitsOf", [owner, delegate]);
      return { limits, spent, spentToday };
    },
  };

  readonly hashlock = {
    /** `hashlock` = sha256(preimage); keep the preimage secret until you want to claim the other side. */
    lock: async (a: { token: Address; amount: bigint; recipient: Address; hashlock: Hex; timeout: bigint }): Promise<TxResult & { id: Hex }> => {
      await this.contracts.approve(a.token, this.contracts.address("HashlockEscrow"), a.amount);
      const tx = await this.contracts.write("HashlockEscrow", "lock", [a.token, a.amount, a.recipient, a.hashlock, a.timeout]);
      return { ...tx, id: this.contracts.event("HashlockEscrow", "Locked", tx.receipt).id as Hex };
    },
    claim: (id: Hex, preimage: Hex) => this.contracts.write("HashlockEscrow", "claim", [id, preimage]),
    refund: (id: Hex) => this.contracts.write("HashlockEscrow", "refund", [id]),
    isAllowed: (token: Address) => this.contracts.read("HashlockEscrow", "isAllowed", [token]),
    get: async (id: Hex) => {
      const [sender, recipient, token, amount, hashlock, timeout, state] = await this.contracts.read("HashlockEscrow", "lockOf", [id]);
      return { sender, recipient, token, amount, hashlock, timeout, state: (["none", "locked", "claimed", "refunded"] as const)[state] ?? "none" };
    },
    newSecret: (): { preimage: Hex; hashlock: Hex } => {
      const b = crypto.getRandomValues(new Uint8Array(32));
      const preimage = `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}` as Hex;
      return { preimage, hashlock: hashlockOf(preimage) };
    },
  };

  readonly units = {
    createReservation: async (a: { modelHash: Hex; flopsPerHour: bigint; start: bigint; end: bigint; pricePerUnit: bigint; bondPerUnit: bigint; units: bigint }): Promise<TxResult & { id: bigint }> => {
      await this.contracts.approveToken("ComputeUnits", a.bondPerUnit * a.units);
      const tx = await this.contracts.write("ComputeUnits", "createReservation", [a.modelHash, a.flopsPerHour, a.start, a.end, a.pricePerUnit, a.bondPerUnit, a.units]);
      return { ...tx, id: this.contracts.event("ComputeUnits", "ReservationCreated", tx.receipt).id as bigint };
    },
    cancelUnsold: (id: bigint) => this.contracts.write("ComputeUnits", "cancelUnsold", [id]),
    buy: async (id: bigint, units: bigint) => {
      const r = await this.units.reservation(id);
      await this.contracts.approveToken("ComputeUnits", r.pricePerUnit * units);
      return this.contracts.write("ComputeUnits", "buy", [id, units]);
    },
    redeem: async (id: bigint, units: bigint, requestCommitment: Hex): Promise<TxResult & { redemptionId: Hex }> => {
      const tx = await this.contracts.write("ComputeUnits", "redeem", [id, units, requestCommitment]);
      return { ...tx, redemptionId: this.contracts.event("ComputeUnits", "UnitsRedeemed", tx.receipt).redemptionId as Hex };
    },
    /** The holder confirms directly, or anyone submits the holder's signature from signDelivery. */
    confirmDelivery: (redemptionId: Hex, holderSig: Hex = "0x") => this.contracts.write("ComputeUnits", "confirmDelivery", [redemptionId, holderSig]),
    signDelivery: (signer: TypedSigner, redemptionId: Hex) => signer.signTypedData(deliveryTypedData(this.contracts.ctx("ComputeUnits"), redemptionId)),
    /** For the miner: names the finished session that served the redemption. It pays after that session's challenge window. */
    proveDelivery: (redemptionId: Hex, sessionId: Hex) => this.contracts.write("ComputeUnits", "proveDelivery", [redemptionId, sessionId]),
    /** Pays out a proven delivery: the miner after the challenge window, or the holder price and bond when fraud was proven. */
    settleDelivery: (redemptionId: Hex) => this.contracts.write("ComputeUnits", "settleDelivery", [redemptionId]),
    /** After the deadline without a delivery: the price goes back to the holder and the bond to the miner. Anyone may call. */
    claimRefund: (redemptionId: Hex) => this.contracts.write("ComputeUnits", "claimRefund", [redemptionId]),
    settle: (id: bigint) => this.contracts.write("ComputeUnits", "settleReservation", [id]),
    reservation: (id: bigint) => this.contracts.read("ComputeUnits", "reservationOf", [id]),
    balanceOf: (owner: Address, id: bigint) => this.contracts.read("ComputeUnits", "balanceOf", [owner, id]),
  };
}
const openDisputeAbi = [{
  type: "function", name: "openDispute", stateMutability: "nonpayable", outputs: [{ type: "bytes32" }],
  inputs: [{ name: "workId", type: "bytes32" }, { name: "turnIndex", type: "uint32" }, { name: "claim", type: "uint8" }, { name: "bond", type: "uint256" }],
}] as const;
