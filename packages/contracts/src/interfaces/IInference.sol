// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./Types.sol";

/// FROZEN cross-contract surface. workId = sessionId or channelId (globally unique bytes32).

interface IMinerRegistry {
    event MinerRegistered(address indexed miner, string endpoint, Tier tier, uint256 capacityGn, uint256 stake);
    event MinerUpdated(address indexed miner, string endpoint, uint256 capacityGn);
    event ModelListed(address indexed miner, bytes32 indexed modelHash, string modelId, uint256 priceInPerM, uint256 priceOutPerM);
    event ModelRemoved(address indexed miner, bytes32 indexed modelHash);
    event Heartbeat(address indexed miner, uint256 load, uint256 timestamp);
    event StakeAdded(address indexed miner, uint256 amount, uint256 newStake);
    event UnstakeRequested(address indexed miner, uint256 withdrawableAt);
    event StakeWithdrawn(address indexed miner, uint256 amount);
    event MinerSlashed(address indexed miner, bytes32 indexed workId, uint256 amount, bool liveness);
    event MinerEjected(address indexed miner, bytes32 indexed workId);
    event MinerFrozen(address indexed miner, bool frozen, uint256 openDisputes);

    // --- miner ---
    function register(string calldata endpoint, ModelListing[] calldata models, Tier tier, uint256 capacityGn, uint256 stakeAmount) external;
    function updateMiner(string calldata endpoint, uint256 capacityGn) external; // raises required stake if capacity grows
    function setModel(ModelListing calldata listing) external;                    // add or re-price
    function removeModel(bytes32 modelHash) external;
    function addStake(uint256 amount) external;
    function heartbeat(uint256 load) external;
    function requestUnstake() external;
    function withdrawStake() external; // requires delay passed, activeWork==0, openDisputes==0, not ejected

    // --- SessionEscrow / ComputeChannel / EarningsVault (onlyWork roles) ---
    /// Reverts if miner not Active, is suspended, or exposure would exceed stake * maxOpenExposureBps / 1e4.
    function openWork(address miner, uint256 exposure) external;
    function closeWork(address miner, uint256 exposure) external;
    function slashLiveness(address miner, bytes32 workId, uint256 cap) external returns (uint256 slashed); // to slashing sink
    // --- DisputeManager only ---
    function freeze(address miner) external;   // ++openDisputes
    function unfreeze(address miner) external; // --openDisputes
    function setSuspended(address miner, bool suspended) external; // fraud verdict pending: cannot take new work
    function slashAll(address miner, bytes32 workId, address to) external returns (uint256 slashed); // moves 100% stake to `to`, ejects

    // --- views ---
    function isActiveMiner(address miner) external view returns (bool);
    function servesModel(address miner, bytes32 modelHash) external view returns (bool);
    function tierOf(address miner) external view returns (Tier);
    function stateOf(address miner) external view returns (MinerState);
    function isFrozen(address miner) external view returns (bool);
    function isSuspended(address miner) external view returns (bool);
    function stakeOf(address miner) external view returns (uint256);
    function requiredStake(uint256 capacityGn) external view returns (uint256);
    function lockedExposureOf(address miner) external view returns (uint256);
    function activeWorkOf(address miner) external view returns (uint256);
    function modelsOf(address miner) external view returns (ModelListing[] memory);
    function capacityOf(address miner) external view returns (uint256 capacityGn, uint256 load, uint256 lastSeen);
    function endpointOf(address miner) external view returns (string memory);
}

interface IVerifierRegistry {
    event VerifierRegistered(address indexed verifier, address signingKey, uint256 stake);
    event VerifierApproved(address indexed verifier, bool approved);
    event VerifierSigningKeyRotated(address indexed verifier, address signingKey);
    event VerifierUnstakeRequested(address indexed verifier, uint256 withdrawableAt);
    event VerifierStakeWithdrawn(address indexed verifier, uint256 amount);
    event VerifierSlashed(address indexed verifier, uint256 amount, bytes32 indexed disputeId);
    event OperatorVerifierSet(address indexed operator);
    event FeesNotified(uint256 amount, uint256 activeVerifiers);
    event FeesClaimed(address indexed verifier, uint256 amount);

    function register(address signingKey, uint256 stakeAmount) external; // approved accounts only
    function rotateSigningKey(address signingKey) external;
    function requestUnstake() external;
    function withdrawStake() external;
    function setApproved(address verifier, bool approved) external; // governor
    function setOperatorVerifier(address operator) external;        // governor
    /// ok when: >=3 active verifiers and >=quorumK distinct active signers; else a valid signature by operatorVerifier.
    /// signers are verifier addresses (or the operator address), deduplicated.
    function checkQuorum(bytes32 digest, bytes[] calldata signatures) external view returns (bool ok, address[] memory signers);
    function checkFullSet(bytes32 digest, bytes[] calldata signatures) external view returns (bool ok); // > 2/3 of the active set
    function isOperatorAdjudicated() external view returns (bool);  // true while fewer than 3 active verifiers
    function isActiveVerifier(address verifier) external view returns (bool);
    function activeVerifierCount() external view returns (uint256);
    /// Pulls `amount` from msg.sender. Equal split per active verifier; with none, forwards it to AuditPool.
    function notifyFees(uint256 amount) external;
    function claimFees() external returns (uint256);
    /// Two signatures by one signing key over different verdicts for the same (disputeId, round).
    function slashEquivocation(VerdictData calldata a, bytes calldata sigA, VerdictData calldata b, bytes calldata sigB) external;
}

/// EIP-712 "Verdict" payload, signed in the DisputeManager domain.
struct VerdictData {
    bytes32 disputeId;   // for audits: keccak256(abi.encode("audit", workId, turnIndex))
    bytes32 workId;
    uint32 turnIndex;
    uint8 verdict;       // Verdict enum
    uint8 round;         // 0 = first verdict, 1 = appeal, 2 = sampled audit report, 3 = early clearance
    bytes32 evidenceHash;
    bytes32 reasonHash;  // keccak256(bytes(reason))
}

interface ISessionEscrow {
    event SessionRequested(bytes32 indexed sessionId, address indexed agent, address indexed preferredMiner, bytes32 modelHash, uint32 maxLatencyMs, uint256 flops, bool confidential, uint256 fee, uint64 acceptDeadline, bytes32 requestCommitment);
    event SessionAccepted(bytes32 indexed sessionId, address indexed miner, uint64 acceptedAt);
    event SessionSubmitted(bytes32 indexed sessionId, address indexed miner, bytes32 transcriptRoot, bool coSigned);
    event SessionConfirmed(bytes32 indexed sessionId);
    event SessionSettled(bytes32 indexed sessionId, uint256 minerShare, uint256 auditShare, uint256 networkShare);
    /// Ended with a full refund. minerFault=false: never accepted in time, or handed back by the miner (releaseByMiner).
    event SessionTimedOut(bytes32 indexed sessionId, bool minerFault, uint256 refunded);
    event SessionCancelled(bytes32 indexed sessionId);

    function postRequest(SessionRequest calldata req) external returns (bytes32 sessionId);
    /// SpendVault only: vault pays, refunds return through ISpendVault.creditRefund.
    function postRequestFor(SessionRequest calldata req, address signer) external returns (bytes32 sessionId);
    function accept(bytes32 sessionId) external;
    /// agentSig may be empty: recorded as coSigned=false and shown as such. Signatures: EIP-712 SessionResult.
    function submitResult(bytes32 sessionId, WorkResult calldata result, bytes calldata agentSig, bytes calldata minerSig) external;
    function confirm(bytes32 sessionId) external;   // agent or its signer
    function finalize(bytes32 sessionId) external;  // anyone after confirmWindow
    function timeout(bytes32 sessionId) external;   // anyone
    function releaseByMiner(bytes32 sessionId) external; // accepted, not submitted: full refund, no penalty
    function cancel(bytes32 sessionId) external;    // agent or its signer, before acceptance
    function resultDigest(bytes32 sessionId, WorkResult calldata result) external view returns (bytes32);
    function sessionOf(bytes32 sessionId) external view returns (SessionRequest memory req, SessionStatus status, address miner, address signer, uint64 acceptedAt, uint64 submittedAt);
    /// DisputeManager only: settles a Submitted session now so refunds always use the same path.
    function settleForDispute(bytes32 sessionId) external;
}

interface IComputeChannel {
    event ChannelOpened(bytes32 indexed channelId, address indexed agent, address indexed miner, address signer, bytes32 modelHash, uint256 deposit, uint64 expiry);
    event ChannelToppedUp(bytes32 indexed channelId, uint256 amount, uint256 newDeposit);
    event ChannelClosing(bytes32 indexed channelId, address indexed by, uint256 nonce, uint256 cumulativeAmount, uint64 challengeEndsAt);
    event ChannelStateUpdated(bytes32 indexed channelId, uint256 nonce, uint256 cumulativeAmount);
    event ChannelSettled(bytes32 indexed channelId, uint256 paid, uint256 refunded, uint256 minerShare, uint256 auditShare, uint256 networkShare);
    event ChannelRefunded(bytes32 indexed channelId, uint256 refunded);

    function openChannel(address miner, bytes32 modelHash, uint256 deposit, uint64 expiry) external returns (bytes32 channelId);
    function openChannelFor(address agent, address signer, address miner, bytes32 modelHash, uint256 deposit, uint64 expiry) external returns (bytes32 channelId); // SpendVault only
    function topUp(bytes32 channelId, uint256 amount) external; // agent, or SpendVault for its channels
    /// agentSig over ChannelState by the channel signer (ECDSA only); minerSig over ChannelClose{channelId,nonce,cumulativeAmount,resultHash}.
    /// Settles at once from any caller.
    function closeCooperative(ChannelState calldata state, WorkResult calldata result, bytes calldata agentSig, bytes calldata minerSig) external;
    function closeByMiner(ChannelState calldata state, WorkResult calldata result, bytes calldata agentSig) external;
    function closeByAgent(bytes32 channelId) external; // agent or signer
    /// During Closing: either side posts an agent-signed state worth more. Miner may attach a result. Accepted until finalized.
    function challengeClose(ChannelState calldata state, WorkResult calldata result, bytes calldata agentSig) external;
    function finalizeClose(bytes32 channelId) external; // anyone after challengePeriod
    function releaseByMiner(bytes32 channelId) external; // miner gives everything back
    function expire(bytes32 channelId) external;         // anyone after expiry + challengePeriod, if still Open
    function stateDigest(ChannelState calldata state) external view returns (bytes32);
    function closeDigest(bytes32 channelId, uint256 nonce, uint256 cumulativeAmount, WorkResult calldata result) external view returns (bytes32);
    function channelOf(bytes32 channelId) external view returns (address agent, address signer, address miner, bytes32 modelHash, uint256 deposit, uint64 expiry, ChannelStatus status, uint256 nonce, uint256 cumulativeAmount, uint64 challengeEndsAt);
}

interface IProofRegistry {
    struct Proof {
        WorkResult result;
        address miner;
        address agent;
        address signer;           // key that may act for the agent
        uint64 submittedAt;
        uint64 challengeDeadline;
        bool coSigned;
        bool isChannel;
    }
    event ProofRecorded(bytes32 indexed workId, address indexed miner, address indexed agent, bytes32 transcriptRoot, bytes32 fingerprintCommitment, bytes32 evidenceHash, uint32 turns, uint64 inputTokens, uint64 outputTokens, uint256 flopsUsed, uint64 challengeDeadline, bool coSigned, bool isChannel);
    event BatchAnchored(address indexed verifier, bytes32 indexed batchRoot, uint256 count);
    function record(bytes32 workId, WorkResult calldata result, address miner, address agent, address signer, bool coSigned, bool isChannel) external;
    function anchorBatch(bytes32[] calldata roots, bytes32 batchRoot) external;
    function proofOf(bytes32 workId) external view returns (Proof memory);
    function exists(bytes32 workId) external view returns (bool);
    function challengeDeadlineOf(bytes32 workId) external view returns (uint64);
    function verifyEntry(bytes32 workId, TranscriptEntry calldata entry, bytes32[] calldata proof) external view returns (bool);
}

/// Extra contract (not in the original list): one place that splits payments and holds the miner's 85%.
interface IEarningsVault {
    event PaymentSplit(bytes32 indexed workId, address indexed miner, address indexed agent, uint256 amount, uint256 minerShare, uint256 auditShare, uint256 networkShare, uint64 releasableAt);
    event EarningsWithdrawn(bytes32 indexed workId, address indexed miner, uint256 amount);
    event EarningsFrozen(bytes32 indexed workId, bool frozen);
    event EarningsCleared(bytes32 indexed workId); // early release after verifier attestation
    event EarningsRefunded(bytes32 indexed workId, address indexed agent, uint256 amount);
    /// Work contracts only. Pulls `amount` from msg.sender, sends 1% AuditPool, 14% VerifierRegistry, holds the rest (dust to miner).
    /// `exposure` is what closeWork must release when the work leaves the window. `version` = splitVersion() when the work began.
    function splitVersion() external view returns (uint32);
    function split(bytes32 workId, address miner, address agent, address payer, address signer, uint256 amount, uint256 exposure, uint32 version) external returns (uint256 minerShare, uint256 auditShare, uint256 networkShare);
    function withdraw(bytes32 workId) external;              // miner is paid; callable by anyone after release time
    function withdrawMany(bytes32[] calldata workIds) external;
    /// Anyone, after challengeDeadline with no open dispute: releases the miner's exposure/activeWork (withdraw does it too).
    function releaseExposure(bytes32 workId) external;
    function setFrozen(bytes32 workId, bool frozen) external; // DisputeManager
    function clear(bytes32 workId) external;                  // DisputeManager after quorum clearance
    /// DisputeManager: pays held share plus `extra` (already transferred in) to the agent/payer; closes the work.
    function refund(bytes32 workId, uint256 extra) external returns (uint256 refunded);
    function earningOf(bytes32 workId) external view returns (address miner, address agent, uint256 gross, uint256 held, uint64 releasableAt, bool frozen, bool withdrawn, bool refunded);
    function MINER_BPS() external view returns (uint256);
}

interface IEvidenceStore {
    event EvidenceCommitted(bytes32 indexed workId, bytes32 indexed evidenceHash, address indexed miner);
    event EvidenceAttested(bytes32 indexed workId, address indexed verifier);
    event EvidenceRequested(bytes32 indexed workId, uint64 deadline);
    event EvidenceUnavailable(bytes32 indexed workId);
    function commit(bytes32 workId, bytes32 evidenceHash, address miner) external; // ProofRegistry only
    function attestAvailable(bytes32 workId) external; // active verifier or operator verifier
    function request(bytes32 workId) external;         // DisputeManager only, starts evidenceDeadline and clears an earlier statement
    /// Quorum statement that matching content was not served by the deadline. Digest: evidenceDigest(workId).
    function attestUnavailable(bytes32 workId, bytes[] calldata signatures) external;
    function evidenceDigest(bytes32 workId) external view returns (bytes32);
    function evidenceHashOf(bytes32 workId) external view returns (bytes32);
    function isUnavailable(bytes32 workId) external view returns (bool);
    function deadlineOf(bytes32 workId) external view returns (uint64);
}

interface IDisputeManager {
    struct Dispute {
        bytes32 workId;
        address challenger;
        address miner;
        address agent;
        uint32 turnIndex;
        Claim claim;
        DisputeStatus status;
        Verdict verdict;
        uint256 bond;
        uint64 openedAt;
        uint64 deadline;      // current response/bisection deadline
        uint64 executableAt;  // set when a verdict is pending
        bytes32 evidenceHash;
        uint32 lo;            // bisection range [lo, hi)
        uint32 hi;
    }
    event DisputeOpened(bytes32 indexed disputeId, bytes32 indexed workId, address indexed challenger, address miner, uint32 turnIndex, Claim claim, uint256 bond, uint64 deadline);
    event DisputeResponded(bytes32 indexed disputeId, uint32 turnIndex, bytes32 fingerprintHash);
    event BisectionStarted(bytes32 indexed disputeId, uint32 lo, uint32 hi, uint64 deadline);
    event BisectionMove(bytes32 indexed disputeId, address indexed by, uint32 mid, bytes32 commitment);
    event BisectionNarrowed(bytes32 indexed disputeId, uint32 lo, uint32 hi, uint64 deadline);
    event BisectionAbandoned(bytes32 indexed disputeId, uint64 deadline); // challenger silent: the quorum rules on the evidence
    event VerdictPosted(bytes32 indexed disputeId, Verdict verdict, bytes32 evidenceHash, string reason, uint64 executableAt, bool operatorAdjudicated);
    event VerdictOverturned(bytes32 indexed disputeId, Verdict verdict, bytes32 evidenceHash, string reason);
    event DisputeResolved(bytes32 indexed disputeId, bytes32 indexed workId, Verdict verdict, uint256 slashed, uint256 refunded, uint256 bounty);
    event AuditReported(bytes32 indexed workId, uint32 turnIndex, bool pass, bytes32 evidenceHash, string reason, bool operatorAdjudicated);

    /// bond must be 0 for the paying agent's first dispute of a work and for active verifiers; else challengeBond.
    /// One dispute per work at a time, but the buyer replaces one that a third party opened.
    function openDispute(bytes32 workId, uint32 turnIndex, Claim claim, uint256 bond) external returns (bytes32 disputeId);
    /// Miner answers the disputed turn. `signature`: miner EIP-712 over TranscriptEntry leaf, lets anyone relay.
    /// Also accepted late: until a timeout is recorded, and during the appeal window of a verdict that rests on silence.
    function respond(bytes32 disputeId, TranscriptEntry calldata entry, bytes32[] calldata merkleProof, bytes calldata signature) external;
    function startBisection(bytes32 disputeId) external;              // miner or challenger, while AwaitingResponse and turns > 1
    function bisect(bytes32 disputeId, bytes32 midCommitment) external; // both sides post prefix root of first mid turns
    /// Verdict signed by quorum over verdictDigest(VerdictData{round:0}). In AwaitingVerdict and Bisecting.
    function resolve(bytes32 disputeId, Verdict verdict, bytes32 evidenceHash, string calldata reason, bytes[] calldata signatures) external;
    function resolveTimeout(bytes32 disputeId) external;     // silent miner: pending Fraud; silent challenger: the quorum rules
    function resolveUnavailable(bytes32 disputeId) external; // EvidenceStore says unavailable -> Fraud
    /// Within appealWindow. Frivolous acquits: appeal authority or owner in both phases, or > 2/3 of the verifiers (round 1).
    /// None sends an acquittal back for a new ruling: appeal authority or owner, operator phase. Fraud: > 2/3 of the verifiers only.
    function overturn(bytes32 disputeId, Verdict verdict, bytes32 evidenceHash, string calldata reason, bytes[] calldata signatures) external;
    function execute(bytes32 disputeId) external;            // anyone after executableAt
    /// Sampled audit report, round 2. Fail opens a dispute with the AuditPool as challenger and replaces another open one. Pays perVerdictFee once per work.
    function reportAudit(bytes32 workId, uint32 turnIndex, bool pass, bytes32 evidenceHash, string calldata reason, bytes[] calldata signatures) external;
    /// Round 3: quorum clears a session (never a channel) early so the held share can be withdrawn before the window ends.
    function clearEarly(bytes32 workId, bytes32 evidenceHash, string calldata reason, bytes[] calldata signatures) external;
    function verdictDigest(VerdictData calldata v) external view returns (bytes32);
    function leafDigest(bytes32 leaf) external view returns (bytes32);
    function disputeOf(bytes32 disputeId) external view returns (Dispute memory);
    function activeDisputeOf(bytes32 workId) external view returns (bytes32);
    function fraudProven(bytes32 workId) external view returns (bool);
    function challengeBond() external view returns (uint256);
}

interface IAuditPool {
    event AuditFunded(address indexed from, uint256 amount);
    event VerdictFeePaid(bytes32 indexed workId, address indexed signer, uint256 amount);
    event AuditBondPosted(bytes32 indexed workId, uint256 amount);
    event EpochCommitted(uint256 indexed epoch, bytes32 commitment, uint256 commitBlock);
    event EpochRevealed(uint256 indexed epoch, bytes32 secret, bytes32 seed);
    event EpochFallback(uint256 indexed epoch, bytes32 seed); // auditor failed to reveal: weaker seed
    function deposit(uint256 amount) external;                       // pulls from msg.sender
    function payVerdictFee(bytes32 workId, address[] calldata signers) external; // DisputeManager; once per work, capped
    function releaseSurplus(uint256 amount) external; // owner; at most half the balance, to RewardReserve
    function postBond(bytes32 workId, uint256 amount) external returns (uint256 posted); // DisputeManager; min(balance, amount)
    /// Commit-reveal sampling seed. Revealed after the epoch: seed = keccak256(abi.encode(secret, anchorHash, epoch)).
    function commitEpoch(uint256 epoch, bytes32 commitment) external; // operator verifier / active verifier, during epoch start grace
    function anchorEpoch(uint256 epoch) external;                     // anyone; stores blockhash for the committed epoch
    function revealEpoch(uint256 epoch, bytes32 secret) external;
    function fallbackEpoch(uint256 epoch) external;                   // anyone after revealGrace
    function seedOf(uint256 epoch) external view returns (bytes32 seed, bool weak);
    function epochAt(uint256 timestamp) external view returns (uint256);
}

interface IStakingPool {
    event Staked(address indexed account, uint256 amount);
    event UnstakeStarted(address indexed account, uint256 amount, uint256 withdrawableAt);
    event Unstaked(address indexed account, uint256 amount);
    event RewardAdded(uint256 amount);
    event RewardClaimed(address indexed account, uint256 amount);
    function stake(uint256 amount) external;
    function requestUnstake(uint256 amount) external; // stops earning at once
    function withdraw() external;                     // after stakerUnstakeDelay
    function claim() external returns (uint256);
    function notifyReward(uint256 amount) external;   // RewardReserve only, pulls
    function earned(address account) external view returns (uint256);
    function stakedOf(address account) external view returns (uint256);
    function pendingUnstakeOf(address account) external view returns (uint256 amount, uint256 withdrawableAt);
    function totalStaked() external view returns (uint256);
}

interface IRewardReserve {
    event ReserveFunded(address indexed from, uint256 amount);
    event Released(uint256 amount, uint256 toStakers, uint256 toEpochs, uint256 era);
    event RootPosted(uint256 indexed epoch, bytes32 root, uint256 total, string uri, uint64 claimableAt);
    event RootCancelled(uint256 indexed epoch, string reason);
    event RewardPaid(uint256 indexed epoch, address indexed account, uint256 amount);
    function fund(uint256 amount) external; // plain transfers also count
    function release() external returns (uint256 released);
    function postRoot(uint256 epoch, bytes32 root, uint256 total, string calldata uri) external; // reward signer; one per finished epoch
    function cancelRoot(uint256 epoch, string calldata reason) external; // owner or guardian, before claimableAt
    function claim(uint256 epoch, address account, uint256 amount, bytes32[] calldata proof) external;
    function reserveBalance() external view returns (uint256); // excludes amounts owed to epochs
    function epochBudget() external view returns (uint256);    // released, not yet assigned to a root
    function currentEra() external view returns (uint256);
    function currentDailyRelease() external view returns (uint256);
    function scheduledUpTo(uint256 timestamp) external view returns (uint256); // cumulative schedule
    function totalReleased() external view returns (uint256);
    function currentEpoch() external view returns (uint256);
    function claimed(uint256 epoch, address account) external view returns (bool);
    function rootOf(uint256 epoch) external view returns (bytes32 root, uint256 total, uint64 claimableAt, bool cancelled);
}

interface IHashlockEscrow {
    event Locked(bytes32 indexed id, address indexed sender, address indexed recipient, address token, uint256 amount, bytes32 hashlock, uint64 timeout);
    event Claimed(bytes32 indexed id, bytes32 preimage);
    event Refunded(bytes32 indexed id);
    function lock(address token, uint256 amount, address recipient, bytes32 hashlock, uint64 timeout) external returns (bytes32 id);
    function claim(bytes32 id, bytes32 preimage) external; // sha256(abi.encodePacked(preimage)) == hashlock, strictly before timeout; pays recipient
    function refund(bytes32 id) external;                  // at or after timeout; pays sender
    function lockOf(bytes32 id) external view returns (address sender, address recipient, address token, uint256 amount, bytes32 hashlock, uint64 timeout, uint8 state); // 1 locked 2 claimed 3 refunded
    function isAllowed(address token) external view returns (bool);
}

interface ISpendVault {
    struct Limits {
        uint256 totalBudget;
        uint256 perChannelCap;
        uint256 perDayCap;
        uint64 expiry;
        bool anyMiner;
        bool anyModel;
    }
    event Deposited(address indexed owner, uint256 amount);
    event Withdrawn(address indexed owner, uint256 amount);
    event DelegateSet(address indexed owner, address indexed delegate, uint256 totalBudget, uint256 perChannelCap, uint256 perDayCap, uint64 expiry, bool anyMiner, bool anyModel);
    event DelegateRevoked(address indexed owner, address indexed delegate);
    event DelegateSpent(address indexed owner, address indexed delegate, bytes32 indexed workId, uint256 amount);
    event RefundCredited(address indexed owner, address indexed delegate, uint256 amount);
    function deposit(uint256 amount) external;
    function withdraw(uint256 amount) external;
    function setDelegate(address delegate, Limits calldata limits, address[] calldata miners, bytes32[] calldata models) external;
    function revokeDelegate(address delegate) external;
    // delegate actions (msg.sender = delegate)
    function openChannel(address owner, address miner, bytes32 modelHash, uint256 deposit_, uint64 expiry) external returns (bytes32 channelId);
    function topUpChannel(address owner, bytes32 channelId, uint256 amount) external;
    function postRequest(address owner, SessionRequest calldata req) external returns (bytes32 sessionId);
    // SessionEscrow, ComputeChannel, EarningsVault: tokens already transferred to the vault
    function creditRefund(address owner, address delegate, uint256 amount) external;
    function balanceOf(address owner) external view returns (uint256);
    function limitsOf(address owner, address delegate) external view returns (Limits memory limits, uint256 spent, uint256 spentToday);
    function remaining(address owner, address delegate) external view returns (uint256);
}

interface IComputeUnits {
    struct Reservation {
        address miner;
        bytes32 modelHash;
        uint256 flopsPerHour;   // capacity per unit
        uint64 start;
        uint64 end;             // end - start <= 30 days
        uint256 pricePerUnit;
        uint256 bondPerUnit;
        uint256 unitsTotal;
        uint256 unitsSold;
    }
    event ReservationCreated(uint256 indexed id, address indexed miner, bytes32 modelHash, uint256 flopsPerHour, uint64 start, uint64 end, uint256 pricePerUnit, uint256 bondPerUnit, uint256 units);
    event ReservationCancelled(uint256 indexed id, uint256 unsoldUnits);
    event UnitsBought(uint256 indexed id, address indexed buyer, uint256 units, uint256 paid);
    event UnitsRedeemed(uint256 indexed id, bytes32 indexed redemptionId, address indexed holder, uint256 units, bytes32 requestCommitment, uint64 deliverBy);
    event DeliveryProven(bytes32 indexed redemptionId, bytes32 indexed workId, uint64 challengeDeadline);
    event RedemptionDelivered(bytes32 indexed redemptionId, bytes32 workId);
    event RedemptionFailed(bytes32 indexed redemptionId, uint256 refund, uint256 bond);
    event MinerPaid(uint256 indexed id, address indexed miner, uint256 amount, uint256 bondReturned);
    function createReservation(bytes32 modelHash, uint256 flopsPerHour, uint64 start, uint64 end, uint256 pricePerUnit, uint256 bondPerUnit, uint256 units) external returns (uint256 id);
    function cancelUnsold(uint256 id) external;
    function buy(uint256 id, uint256 units) external;
    /// Holder burns units inside [start,end); starts a delivery with deliverBy = now + graceperiod.
    function redeem(uint256 id, uint256 units, bytes32 requestCommitment) external returns (bytes32 redemptionId);
    /// Holder acknowledges directly, or miner submits holder's EIP-712 "Delivery" signature.
    function confirmDelivery(bytes32 redemptionId, bytes calldata holderSig) external;
    /// Miner names the session it served: posted by the holder with the redemption's requestCommitment, same model, enough flops.
    /// The holder's co-signature is not needed. Payment waits for settleDelivery.
    function proveDelivery(bytes32 redemptionId, bytes32 workId) external;
    /// Anyone, once the session can no longer be disputed: pays the miner. If fraud was proven: price and bond to the holder.
    function settleDelivery(bytes32 redemptionId) external;
    function claimRefund(bytes32 redemptionId) external; // anyone after deliverBy, nothing proven: price to holder, bond to miner
    function settleReservation(uint256 id) external;   // miner after end: unredeemed units' price and bond
    function reservationOf(uint256 id) external view returns (Reservation memory);
    function redemptionOf(bytes32 redemptionId) external view returns (uint256 id, address holder, uint256 units, uint64 redeemedAt, uint64 deliverBy, uint8 state); // 1 open 2 delivered 3 failed 4 proven
}
