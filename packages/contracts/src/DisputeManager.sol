// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import {SigCheck} from "./base/SigCheck.sol";
import "./interfaces/IInference.sol";

/// @title Disputes, sampled audit reports and slashing
/// @notice One dispute at a time per work, only while its challenge window is open.
///
/// Flow: open -> (optional bisection) -> miner responds -> verdict by quorum -> appeal window -> execute.
/// A miner that stays silent gets a pending fraud verdict and is suspended. It can still answer until that verdict executes;
/// the quorum then rules on the merits. Only a lasting silence or a signed finding leads to a slash.
///
/// Who comes first: a failed audit replaces any other dispute on the work, and the paying agent replaces a dispute opened by
/// a third party. Nobody can therefore occupy the one slot of a work to keep the buyer or the auditors out.
///
/// Appeals: while the operator adjudicates, the appeal authority can acquit, or send an acquittal back for a new ruling. It
/// can never convict. Once verifiers rule, it can still acquit; a conviction on appeal needs more than 2/3 of them.
///
/// What an open dispute does to a miner: the disputed payment is frozen and its stake cannot be withdrawn. It can keep
/// taking work, so opening cheap disputes does not shut a competitor down. Only a pending fraud verdict suspends it.
///
/// Signed payload conventions (VerdictData):
///  - round 0: verdict of a dispute; round 1: appeal by the full verifier set
///  - round 2: sampled audit, disputeId = auditId(workId, turnIndex), verdict = Frivolous for a pass, Fraud for a fail
///  - round 3: early clearance, disputeId = auditId(workId, 0), turnIndex = 0, verdict = Frivolous, only when nothing is open
contract DisputeManager is IDisputeManager, EIP712, Wired, Bounded, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 responseDeadline;
        uint256 appealWindow;
        uint256 challengeBond;
        uint256 challengerBountyBps;
    }

    struct Progress {
        bytes32 minerMid; // miner's commitment for the current midpoint; 0 = miner to move
        bool bisected; // a dispute can be bisected once
        bool overturned; // no further appeal against an acquittal
        bool silent; // the pending fraud verdict only says that the miner missed a deadline
        bool independent; // the last verdict fell while independent verifiers adjudicated
        uint16 bountyBps; // fixed when the dispute opened
    }

    bytes32 public constant VERDICT_TYPEHASH = keccak256(
        "Verdict(bytes32 disputeId,bytes32 workId,uint32 turnIndex,uint8 verdict,uint8 round,bytes32 evidenceHash,bytes32 reasonHash)"
    );
    bytes32 public constant LEAF_TYPEHASH = keccak256("TranscriptLeaf(bytes32 leaf)");

    uint256 private constant BPS = 10_000;
    /// @notice With no verdict after this long, anyone can close the dispute with no fault on either side.
    uint256 public constant VERDICT_TIMEOUT = 14 days;
    uint256 public constant MAX_REASON_BYTES = 2_000;
    uint256 public constant MAX_BOUNTY_BPS = 1_000;

    uint8 private constant ROUND_VERDICT = 0;
    uint8 private constant ROUND_APPEAL = 1;
    uint8 private constant ROUND_AUDIT = 2;
    uint8 private constant ROUND_CLEAR = 3;

    IERC20 public immutable token;
    Params private _params;

    IMinerRegistry public minerRegistry;
    IVerifierRegistry public verifierRegistry;
    IProofRegistry public proofRegistry;
    IEvidenceStore public evidenceStore;
    IEarningsVault public earningsVault;
    ISessionEscrow public sessionEscrow;
    IAuditPool public auditPool;

    /// @notice Hears appeals next to the owner, and may halt verdicts. The owner is a timelock whose delay can be as long as
    /// the appeal window, so on its own it could never act in time. Every power of this role protects miners; none convicts.
    address public appealAuthority;

    /// @notice Emergency stop for a leaked operator key. While set, no signed finding is accepted and no fraud verdict is
    /// posted or executed. Acquittals, answers, refunds and withdrawals go on. Only the owner can lift it.
    bool public halted;
    /// @notice After a halt, no fraud verdict executes earlier than one appeal window after this time.
    uint64 public resumedAt;

    uint256 private _nonce;
    mapping(bytes32 disputeId => Dispute) private _disputes;
    mapping(bytes32 disputeId => Progress) private _progress;
    /// @inheritdoc IDisputeManager
    mapping(bytes32 workId => bytes32) public activeDisputeOf;
    /// @notice The paying agent used its one dispute without a bond.
    mapping(bytes32 workId => bool) public freeDisputeUsed;
    /// @inheritdoc IDisputeManager
    /// @dev Fraud was executed on this work; it is closed for good.
    mapping(bytes32 workId => bool) public fraudProven;
    mapping(bytes32 auditId => bool) public auditReported;
    mapping(bytes32 workId => bool) public cleared;
    /// @notice Pending fraud verdicts per miner; the miner is suspended while this is not zero.
    mapping(address miner => uint256) public pendingFraud;
    /// @notice Bonds currently held here.
    uint256 public totalBonds;

    event ParamsUpdated(Params params);
    event AppealAuthoritySet(address indexed appealAuthority);
    event VerdictsHalted(address indexed by);
    event VerdictsResumed();

    error UnknownWork();
    error ChallengeWindowOver();
    error BadTurn();
    error ClaimReserved();
    error WrongBond(uint256 expected);
    error DisputeAlreadyActive(bytes32 disputeId);
    error WorkClosed();
    error WrongStatus(DisputeStatus status);
    error DeadlinePassed(uint64 deadline);
    error DeadlineNotReached(uint64 deadline);
    error BadEntry();
    error BadSignature();
    error BisectionNotAllowed();
    error NotYourMove();
    error EmptyCommitment();
    error BadVerdict();
    error BadReason();
    error MissingEvidence();
    error QuorumNotReached();
    error EvidenceNotUnavailable();
    error AlreadyOverturned();
    error AlreadyReported();
    error AlreadyCleared();
    error ChannelWork();
    error Halted();

    constructor(address owner_, address token_, Params memory p) EIP712("infer/dispute/v1", "1") Wired(owner_) {
        token = IERC20(_nonZero(token_));
        _setParams(p);
    }

    // ---------------------------------------------------------------- admin

    function wire(
        address minerRegistry_,
        address verifierRegistry_,
        address proofRegistry_,
        address evidenceStore_,
        address earningsVault_,
        address sessionEscrow_,
        address auditPool_
    ) external onlyOwner onlyOnce {
        minerRegistry = IMinerRegistry(_nonZero(minerRegistry_));
        verifierRegistry = IVerifierRegistry(_nonZero(verifierRegistry_));
        proofRegistry = IProofRegistry(_nonZero(proofRegistry_));
        evidenceStore = IEvidenceStore(_nonZero(evidenceStore_));
        earningsVault = IEarningsVault(_nonZero(earningsVault_));
        sessionEscrow = ISessionEscrow(_nonZero(sessionEscrow_));
        auditPool = IAuditPool(_nonZero(auditPool_));
    }

    /// @notice Running deadlines, posted bonds and the bounty of open disputes keep the values they started with.
    function setParams(Params calldata p) external onlyOwner {
        _setParams(p);
    }

    function _setParams(Params memory p) private {
        _bound("responseDeadline", p.responseDeadline, 30 minutes, 2 days);
        _bound("appealWindow", p.appealWindow, 1 days, 7 days);
        _bound("challengeBond", p.challengeBond, 1e18, 1_000_000e18);
        _bound("challengerBountyBps", p.challengerBountyBps, 0, MAX_BOUNTY_BPS);
        _params = p;
        emit ParamsUpdated(p);
    }

    /// @param authority address(0) leaves appeals in the operator phase to the owner alone
    function setAppealAuthority(address authority) external onlyOwner {
        appealAuthority = authority;
        emit AppealAuthoritySet(authority);
    }

    function haltVerdicts() external {
        if (!_hearsAppeals()) revert Unauthorized(msg.sender);
        halted = true;
        emit VerdictsHalted(msg.sender);
    }

    function resumeVerdicts() external onlyOwner {
        halted = false;
        resumedAt = uint64(block.timestamp);
        emit VerdictsResumed();
    }

    function _hearsAppeals() private view returns (bool) {
        return msg.sender == appealAuthority || msg.sender == owner();
    }

    function _notHalted() private view {
        if (halted) revert Halted();
    }

    /// @dev A deadline that works against the miner, moved past the last halt.
    function _afterHalt(uint64 deadline) private view returns (uint64) {
        if (resumedAt == 0) return deadline;
        uint64 earliest = uint64(resumedAt + _params.appealWindow);
        return deadline > earliest ? deadline : earliest;
    }

    function _appealOpen(Dispute storage d) private view returns (bool) {
        return halted || block.timestamp < (d.verdict == Verdict.Fraud ? _afterHalt(d.executableAt) : d.executableAt);
    }

    // ---------------------------------------------------------------- opening

    /// @inheritdoc IDisputeManager
    function openDispute(bytes32 workId, uint32 turnIndex, Claim claim, uint256 bond)
        external
        nonReentrant
        returns (bytes32 disputeId)
    {
        if (claim == Claim.FailedAudit) revert ClaimReserved();
        IProofRegistry.Proof memory p = _openWork(workId, turnIndex);
        bool buyer = _isBuyer(p, msg.sender);
        _displace(workId, p, buyer, false);

        uint256 expected = _params.challengeBond;
        if (buyer && !freeDisputeUsed[workId]) {
            freeDisputeUsed[workId] = true;
            expected = 0;
        } else if (verifierRegistry.isActiveVerifier(msg.sender)) {
            expected = 0;
        }
        if (bond != expected) revert WrongBond(expected);
        if (bond > 0) token.safeTransferFrom(msg.sender, address(this), bond);
        disputeId = _open(workId, turnIndex, claim, bond, msg.sender, p);
    }

    function _isBuyer(IProofRegistry.Proof memory p, address account) private pure returns (bool) {
        return account == p.agent || account == p.signer;
    }

    /// @dev Closes the dispute that is open on the work if the newcomer comes before it, otherwise reverts. Never touches a
    /// signed fraud finding or a failed audit. The earlier challenger gets its bond back unless it had already lost.
    function _displace(bytes32 workId, IProofRegistry.Proof memory p, bool buyer, bool audit) private {
        bytes32 active = activeDisputeOf[workId];
        if (active == bytes32(0)) return;
        Dispute storage d = _disputes[active];
        bool fraudPending = d.verdict == Verdict.Fraud; // cleared or replaced whenever a verdict falls away
        bool byBuyer = _isBuyer(p, d.challenger);
        if (
            d.claim == Claim.FailedAudit || (fraudPending && !_progress[active].silent)
                || (!audit && (!buyer || byBuyer))
        ) revert DisputeAlreadyActive(active);
        if (d.status == DisputeStatus.VerdictPending && !fraudPending) {
            _executeFrivolous(active, d);
        } else {
            if (fraudPending) _unsuspend(d.miner);
            if (byBuyer && d.bond == 0) freeDisputeUsed[workId] = false;
            _closeWithoutFault(active, d);
        }
    }

    /// @dev Loads a work that may still be challenged.
    function _openWork(bytes32 workId, uint32 turnIndex) private view returns (IProofRegistry.Proof memory p) {
        p = proofRegistry.proofOf(workId);
        if (p.submittedAt == 0) revert UnknownWork();
        if (fraudProven[workId]) revert WorkClosed();
        if (block.timestamp > p.challengeDeadline) revert ChallengeWindowOver();
        if (turnIndex >= p.result.turns) revert BadTurn();
    }

    function _open(
        bytes32 workId,
        uint32 turnIndex,
        Claim claim,
        uint256 bond,
        address challenger,
        IProofRegistry.Proof memory p
    ) private returns (bytes32 disputeId) {
        disputeId = keccak256(abi.encode(block.chainid, address(this), workId, _nonce++));
        activeDisputeOf[workId] = disputeId;
        uint64 deadline = _responseDeadline();
        Dispute storage d = _disputes[disputeId];
        d.workId = workId;
        d.challenger = challenger;
        d.miner = p.miner;
        d.agent = p.agent;
        d.turnIndex = turnIndex;
        d.claim = claim;
        d.status = DisputeStatus.AwaitingResponse;
        d.bond = bond;
        d.openedAt = uint64(block.timestamp);
        d.deadline = deadline;
        d.evidenceHash = p.result.evidenceHash;
        _progress[disputeId].bountyBps = uint16(_params.challengerBountyBps);
        totalBonds += bond;
        emit DisputeOpened(disputeId, workId, challenger, p.miner, turnIndex, claim, bond, deadline);

        if (!p.isChannel) {
            (, SessionStatus status,,,,) = sessionEscrow.sessionOf(workId);
            if (status == SessionStatus.Submitted) sessionEscrow.settleForDispute(workId);
        }
        minerRegistry.freeze(p.miner);
        _setEarningFrozen(workId, true);
        evidenceStore.request(workId);
    }

    function _responseDeadline() private view returns (uint64) {
        return uint64(block.timestamp + _params.responseDeadline);
    }

    /// @dev Work cleared early may already be paid out, and a channel can settle at zero: then there is nothing to hold.
    function _setEarningFrozen(bytes32 workId, bool frozen) private {
        (address miner,,,,, bool isFrozen, bool withdrawn, bool refunded) = earningsVault.earningOf(workId);
        if (miner != address(0) && !withdrawn && !refunded && isFrozen != frozen) {
            earningsVault.setFrozen(workId, frozen);
        }
    }

    // ---------------------------------------------------------------- response

    /// @inheritdoc IDisputeManager
    /// @dev Late answers count. Until a timeout is recorded nothing has been decided, and a verdict that rests on silence
    /// alone falls away when the miner answers inside the appeal window. The fingerprint bytes are not sent on-chain: a long
    /// turn would not fit into one transaction. The entry fixes their hash, and the bytes are in the evidence bundle.
    function respond(
        bytes32 disputeId,
        TranscriptEntry calldata entry,
        bytes32[] calldata merkleProof,
        bytes calldata signature
    ) external nonReentrant {
        Dispute storage d = _disputes[disputeId];
        Progress storage g = _progress[disputeId];
        bool late = d.status == DisputeStatus.VerdictPending && g.silent && _appealOpen(d);
        if (!late && d.status != DisputeStatus.AwaitingResponse) revert WrongStatus(d.status);
        if (
            entry.sessionId != d.workId || entry.turnIndex != d.turnIndex
                || !proofRegistry.verifyEntry(d.workId, entry, merkleProof)
        ) revert BadEntry();
        if (!SigCheck.isValid(d.miner, leafDigest(keccak256(abi.encode(entry))), signature)) revert BadSignature();
        if (late) {
            g.silent = false;
            d.verdict = Verdict.None;
            d.executableAt = 0;
            _unsuspend(d.miner);
        }
        _awaitVerdict(d);
        emit DisputeResponded(disputeId, d.turnIndex, entry.fingerprintHash);
    }

    function _awaitVerdict(Dispute storage d) private {
        d.status = DisputeStatus.AwaitingVerdict;
        d.deadline = uint64(block.timestamp + VERDICT_TIMEOUT);
    }

    // ---------------------------------------------------------------- bisection

    /// @inheritdoc IDisputeManager
    /// @dev For disagreement about the transcript itself. The challenger may start it for any claim about a turn; the
    /// miner only when the claim is BadTranscript, because the other claims already name the turn and forcing the
    /// challenger into timed moves would be an escape route. Never available against a failed audit (the pool cannot
    /// answer) or for missing evidence.
    function startBisection(bytes32 disputeId) external nonReentrant {
        Dispute storage d = _in(disputeId, DisputeStatus.AwaitingResponse);
        if (block.timestamp > d.deadline) revert DeadlinePassed(d.deadline);
        if (msg.sender != d.miner && msg.sender != d.challenger) revert Unauthorized(msg.sender);
        Progress storage g = _progress[disputeId];
        uint32 turns = proofRegistry.proofOf(d.workId).result.turns;
        if (
            g.bisected || turns < 2 || d.claim == Claim.FailedAudit || d.claim == Claim.EvidenceUnavailable
                || (msg.sender != d.challenger && d.claim != Claim.BadTranscript)
        ) revert BisectionNotAllowed();
        g.bisected = true;
        d.status = DisputeStatus.Bisecting;
        d.lo = 0;
        d.hi = turns;
        d.deadline = _responseDeadline();
        emit BisectionStarted(disputeId, 0, turns, d.deadline);
    }

    /// @inheritdoc IDisputeManager
    /// @dev Miner moves first, then the challenger, each with its own deadline. Equal commitments mean the first `mid`
    /// turns are agreed and the search continues above; different ones continue below. The contract does not check the
    /// commitments against the recorded root: they are public, anyone can recompute them from the evidence, and a false
    /// one is grounds for the quorum to rule against whoever posted it. Late moves count until a timeout is recorded.
    function bisect(bytes32 disputeId, bytes32 midCommitment) external nonReentrant {
        Dispute storage d = _in(disputeId, DisputeStatus.Bisecting);
        if (midCommitment == bytes32(0)) revert EmptyCommitment();
        Progress storage g = _progress[disputeId];
        uint32 mid = d.lo + (d.hi - d.lo) / 2;
        bytes32 minerMid = g.minerMid;
        if (msg.sender != (minerMid == bytes32(0) ? d.miner : d.challenger)) revert NotYourMove();
        emit BisectionMove(disputeId, msg.sender, mid, midCommitment);
        d.deadline = _responseDeadline();
        if (minerMid == bytes32(0)) {
            g.minerMid = midCommitment;
            return;
        }
        g.minerMid = bytes32(0);
        if (minerMid == midCommitment) d.lo = mid;
        else d.hi = mid;
        if (d.hi - d.lo == 1) {
            d.turnIndex = d.lo;
            d.status = DisputeStatus.AwaitingResponse;
        }
        emit BisectionNarrowed(disputeId, d.lo, d.hi, d.deadline);
    }

    // ---------------------------------------------------------------- verdicts

    /// @inheritdoc IDisputeManager
    /// @dev Possible during a bisection too: the quorum recomputes everything from the evidence and does not have to wait for
    /// two parties who may be playing for time.
    function resolve(
        bytes32 disputeId,
        Verdict verdict,
        bytes32 evidenceHash,
        string calldata reason,
        bytes[] calldata signatures
    ) external nonReentrant {
        Dispute storage d = _disputes[disputeId];
        if (d.status != DisputeStatus.AwaitingVerdict && d.status != DisputeStatus.Bisecting) revert WrongStatus(d.status);
        _checkVerdict(verdict, evidenceHash);
        _requireQuorum(
            VerdictData({
                disputeId: disputeId,
                workId: d.workId,
                turnIndex: d.turnIndex,
                verdict: uint8(verdict),
                round: ROUND_VERDICT,
                evidenceHash: evidenceHash,
                reasonHash: _reasonHash(reason)
            }),
            signatures
        );
        _postVerdict(disputeId, d, verdict, evidenceHash, reason, verifierRegistry.isOperatorAdjudicated());
    }

    /// @inheritdoc IDisputeManager
    /// @dev A silent miner gets a pending fraud verdict. A silent challenger only loses its say: the quorum rules on the
    /// evidence, so an accomplice cannot end a dispute in the miner's favour by walking away.
    function resolveTimeout(bytes32 disputeId) external nonReentrant {
        Dispute storage d = _disputes[disputeId];
        DisputeStatus status = d.status;
        if (
            status != DisputeStatus.AwaitingResponse && status != DisputeStatus.Bisecting
                && status != DisputeStatus.AwaitingVerdict
        ) revert WrongStatus(status);
        if (status == DisputeStatus.AwaitingVerdict) {
            // Never while halted, or a long halt would let every open case lapse.
            _notHalted();
            uint64 deadline = _afterHalt(d.deadline);
            if (block.timestamp <= deadline) revert DeadlineNotReached(deadline);
            _closeWithoutFault(disputeId, d);
            return;
        }
        if (block.timestamp <= d.deadline) revert DeadlineNotReached(d.deadline);
        if (status == DisputeStatus.Bisecting && _progress[disputeId].minerMid != bytes32(0)) {
            _awaitVerdict(d);
            emit BisectionAbandoned(disputeId, d.deadline);
        } else {
            _postVerdict(disputeId, d, Verdict.Fraud, d.evidenceHash, "Miner missed a response deadline", false);
            _progress[disputeId].silent = true;
        }
    }

    /// @inheritdoc IDisputeManager
    /// @dev The statement must belong to this dispute: opening one clears any earlier statement (EvidenceStore.request).
    function resolveUnavailable(bytes32 disputeId) external nonReentrant {
        Dispute storage d = _disputes[disputeId];
        DisputeStatus status = d.status;
        if (
            status != DisputeStatus.AwaitingResponse && status != DisputeStatus.Bisecting
                && status != DisputeStatus.AwaitingVerdict
        ) revert WrongStatus(status);
        if (!evidenceStore.isUnavailable(d.workId)) revert EvidenceNotUnavailable();
        _postVerdict(
            disputeId,
            d,
            Verdict.Fraud,
            d.evidenceHash,
            "Matching evidence was not served by the deadline",
            verifierRegistry.isOperatorAdjudicated()
        );
    }

    /// @inheritdoc IDisputeManager
    /// @dev What `verdict` asks for:
    ///  - Frivolous acquits. The appeal authority or the owner can always do this alone; more than 2/3 of the verifiers can
    ///    too. An acquittal is final.
    ///  - None sends an acquittal back for a new ruling, once. Appeal authority or owner, operator phase only.
    ///  - Fraud convicts, once, only by more than 2/3 of the verifiers, and starts a fresh appeal window in which the miner
    ///    can still be acquitted.
    function overturn(
        bytes32 disputeId,
        Verdict verdict,
        bytes32 evidenceHash,
        string calldata reason,
        bytes[] calldata signatures
    ) external nonReentrant {
        Dispute storage d = _in(disputeId, DisputeStatus.VerdictPending);
        if (!_appealOpen(d)) revert DeadlinePassed(d.executableAt);
        if (verdict == d.verdict || (verdict == Verdict.None && d.verdict == Verdict.Fraud)) revert BadVerdict();
        if (evidenceHash == bytes32(0)) revert MissingEvidence();
        bytes32 reasonHash = _reasonHash(reason);
        bool operatorPhase = verifierRegistry.isOperatorAdjudicated();
        if (verdict == Verdict.Fraud ? operatorPhase : verdict == Verdict.None && !operatorPhase) revert BadVerdict();
        if (verdict == Verdict.Fraud || !_hearsAppeals()) {
            if (operatorPhase) revert Unauthorized(msg.sender);
            bytes32 digest = verdictDigest(
                VerdictData({
                    disputeId: disputeId,
                    workId: d.workId,
                    turnIndex: d.turnIndex,
                    verdict: uint8(verdict),
                    round: ROUND_APPEAL,
                    evidenceHash: evidenceHash,
                    reasonHash: reasonHash
                })
            );
            if (!verifierRegistry.checkFullSet(digest, signatures)) revert QuorumNotReached();
        }
        if (verdict == Verdict.Frivolous) {
            _acquit(disputeId, d, evidenceHash, reason);
            return;
        }
        Progress storage g = _progress[disputeId];
        if (g.overturned) revert AlreadyOverturned();
        g.overturned = true;
        d.verdict = verdict;
        d.evidenceHash = evidenceHash;
        emit VerdictOverturned(disputeId, verdict, evidenceHash, reason);
        if (verdict == Verdict.None) {
            d.executableAt = 0;
            _awaitVerdict(d);
        } else {
            _notHalted();
            g.independent = true;
            d.executableAt = uint64(block.timestamp + _params.appealWindow);
            _suspend(d.miner);
        }
    }

    /// @notice Acquits in every listed dispute with a pending fraud verdict and skips the rest. For cleaning up after a leaked
    /// operator key, together with `haltVerdicts`.
    function acquitMany(bytes32[] calldata disputeIds, bytes32 evidenceHash, string calldata reason) external nonReentrant {
        if (!_hearsAppeals()) revert Unauthorized(msg.sender);
        if (evidenceHash == bytes32(0)) revert MissingEvidence();
        _reasonHash(reason);
        for (uint256 i; i < disputeIds.length; ++i) {
            Dispute storage d = _disputes[disputeIds[i]];
            if (d.status == DisputeStatus.VerdictPending && d.verdict == Verdict.Fraud && _appealOpen(d)) {
                _acquit(disputeIds[i], d, evidenceHash, reason);
            }
        }
    }

    function _acquit(bytes32 disputeId, Dispute storage d, bytes32 evidenceHash, string calldata reason) private {
        Progress storage g = _progress[disputeId];
        g.overturned = true;
        g.silent = false;
        d.verdict = Verdict.Frivolous;
        d.evidenceHash = evidenceHash;
        emit VerdictOverturned(disputeId, Verdict.Frivolous, evidenceHash, reason);
        _unsuspend(d.miner);
    }

    function _postVerdict(
        bytes32 disputeId,
        Dispute storage d,
        Verdict verdict,
        bytes32 evidenceHash,
        string memory reason,
        bool operatorAdjudicated
    ) private {
        d.status = DisputeStatus.VerdictPending;
        d.verdict = verdict;
        d.evidenceHash = evidenceHash;
        uint64 executableAt = uint64(block.timestamp + _params.appealWindow);
        d.executableAt = executableAt;
        _progress[disputeId].independent = !verifierRegistry.isOperatorAdjudicated();
        emit VerdictPosted(disputeId, verdict, evidenceHash, reason, executableAt, operatorAdjudicated);
        if (verdict == Verdict.Fraud) {
            _notHalted();
            _suspend(d.miner);
        }
    }

    function _suspend(address miner) private {
        if (++pendingFraud[miner] == 1) minerRegistry.setSuspended(miner, true);
    }

    function _unsuspend(address miner) private {
        if (--pendingFraud[miner] == 0) minerRegistry.setSuspended(miner, false);
    }

    // ---------------------------------------------------------------- execution

    /// @inheritdoc IDisputeManager
    function execute(bytes32 disputeId) external nonReentrant {
        Dispute storage d = _in(disputeId, DisputeStatus.VerdictPending);
        bool fraud = d.verdict == Verdict.Fraud;
        uint64 at = fraud ? _afterHalt(d.executableAt) : d.executableAt;
        if (block.timestamp < at) revert DeadlineNotReached(at);
        if (fraud) _executeFraud(disputeId, d);
        else _executeFrivolous(disputeId, d);
    }

    /// @dev Order of claims on the slashed stake: the agent's refund up to what it paid, then the bounty, then the
    /// audit pool. If the stake is already gone (an earlier fraud on other work), the agent gets the held share only.
    /// There is no bounty for verdicts of the operator phase, where one company picks the verdict and the parameters.
    function _executeFraud(bytes32 disputeId, Dispute storage d) private {
        _notHalted();
        Progress storage g = _progress[disputeId];
        (bytes32 workId, address miner, address challenger, uint256 bond) = (d.workId, d.miner, d.challenger, d.bond);
        _close(d);
        fraudProven[workId] = true;

        uint256 slashed = minerRegistry.slashAll(miner, workId, address(this));
        (uint256 refunded, uint256 extra) = _refundAgent(workId, slashed);
        uint256 bounty;
        if (g.independent && challenger != address(auditPool)) {
            bounty = (slashed * g.bountyBps) / BPS;
            if (bounty > slashed - extra) bounty = slashed - extra;
        }
        emit DisputeResolved(disputeId, workId, Verdict.Fraud, slashed, refunded, bounty);

        _depositToPool(slashed - extra - bounty);
        _payChallenger(challenger, bond + bounty);
        minerRegistry.unfreeze(miner);
        _unsuspend(miner);
    }

    function _refundAgent(bytes32 workId, uint256 slashed) private returns (uint256 refunded, uint256 extra) {
        (address miner,, uint256 gross, uint256 held,,, bool withdrawn, bool alreadyRefunded) =
            earningsVault.earningOf(workId);
        if (miner == address(0) || gross == 0 || alreadyRefunded) return (0, 0);
        uint256 missing = withdrawn ? gross : gross - held;
        extra = missing < slashed ? missing : slashed;
        if (extra > 0) token.safeTransfer(address(earningsVault), extra);
        refunded = earningsVault.refund(workId, extra);
    }

    /// @dev The lost bond goes to the audit pool, not to the miner: a miner that disputes itself has to pay for it.
    function _executeFrivolous(bytes32 disputeId, Dispute storage d) private {
        (bytes32 workId, uint256 bond) = (d.workId, d.bond);
        _close(d);
        emit DisputeResolved(disputeId, workId, Verdict.Frivolous, 0, 0, 0);
        minerRegistry.unfreeze(d.miner);
        _setEarningFrozen(workId, false);
        _depositToPool(bond);
    }

    function _closeWithoutFault(bytes32 disputeId, Dispute storage d) private {
        (bytes32 workId, address challenger, uint256 bond) = (d.workId, d.challenger, d.bond);
        _close(d);
        emit DisputeResolved(disputeId, workId, Verdict.None, 0, 0, 0);
        minerRegistry.unfreeze(d.miner);
        _setEarningFrozen(workId, false);
        _payChallenger(challenger, bond);
    }

    function _close(Dispute storage d) private {
        d.status = DisputeStatus.Resolved;
        delete activeDisputeOf[d.workId];
        totalBonds -= d.bond;
    }

    function _payChallenger(address challenger, uint256 amount) private {
        if (amount == 0) return;
        if (challenger == address(auditPool)) _depositToPool(amount);
        else token.safeTransfer(challenger, amount);
    }

    function _depositToPool(uint256 amount) private {
        if (amount == 0) return;
        token.forceApprove(address(auditPool), amount);
        auditPool.deposit(amount);
    }

    // ---------------------------------------------------------------- audits

    /// @inheritdoc IDisputeManager
    /// @dev One report per (work, turn). A failed report replaces an open dispute on the work, except a pending fraud verdict
    /// or an earlier failed audit; then it can be sent again once that one is over.
    function reportAudit(
        bytes32 workId,
        uint32 turnIndex,
        bool pass,
        bytes32 evidenceHash,
        string calldata reason,
        bytes[] calldata signatures
    ) external nonReentrant {
        IProofRegistry.Proof memory p = _openWork(workId, turnIndex);
        bytes32 id = auditId(workId, turnIndex);
        if (auditReported[id]) revert AlreadyReported();
        auditReported[id] = true;
        Verdict verdict = pass ? Verdict.Frivolous : Verdict.Fraud;
        _checkVerdict(verdict, evidenceHash);
        address[] memory signers = _requireQuorum(
            VerdictData({
                disputeId: id,
                workId: workId,
                turnIndex: turnIndex,
                verdict: uint8(verdict),
                round: ROUND_AUDIT,
                evidenceHash: evidenceHash,
                reasonHash: _reasonHash(reason)
            }),
            signatures
        );
        emit AuditReported(workId, turnIndex, pass, evidenceHash, reason, verifierRegistry.isOperatorAdjudicated());
        auditPool.payVerdictFee(workId, signers);
        if (!pass) {
            bytes32 active = activeDisputeOf[workId];
            Dispute storage d = _disputes[active];
            if (active != bytes32(0) && d.claim != Claim.FailedAudit && _progress[active].silent) {
                // The miner is already running out of time. Keep that clock, but it now has to answer for the audited turn.
                d.claim = Claim.FailedAudit;
                d.turnIndex = turnIndex;
                return;
            }
            _displace(workId, p, false, true);
            uint256 bond = auditPool.postBond(workId, _params.challengeBond);
            _open(workId, turnIndex, Claim.FailedAudit, bond, address(auditPool), p);
        }
    }

    /// @inheritdoc IDisputeManager
    /// @dev Releases the payment hold only. The work stays challengeable until its window ends, and the stake covers it. Not
    /// for channels: they lock no exposure, so a refund after an early payout could use up stake that other buyers rely on.
    function clearEarly(bytes32 workId, bytes32 evidenceHash, string calldata reason, bytes[] calldata signatures)
        external
        nonReentrant
    {
        if (_openWork(workId, 0).isChannel) revert ChannelWork();
        if (cleared[workId]) revert AlreadyCleared();
        if (activeDisputeOf[workId] != bytes32(0)) revert DisputeAlreadyActive(activeDisputeOf[workId]);
        cleared[workId] = true;
        _requireQuorum(
            VerdictData({
                disputeId: auditId(workId, 0),
                workId: workId,
                turnIndex: 0,
                verdict: uint8(Verdict.Frivolous),
                round: ROUND_CLEAR,
                evidenceHash: evidenceHash,
                reasonHash: _reasonHash(reason)
            }),
            signatures
        );
        earningsVault.clear(workId);
    }

    // ---------------------------------------------------------------- helpers and views

    function _in(bytes32 disputeId, DisputeStatus expected) private view returns (Dispute storage d) {
        d = _disputes[disputeId];
        if (d.status != expected) revert WrongStatus(d.status);
    }

    function _checkVerdict(Verdict verdict, bytes32 evidenceHash) private pure {
        if (verdict == Verdict.None) revert BadVerdict();
        if (verdict == Verdict.Fraud && evidenceHash == bytes32(0)) revert MissingEvidence();
    }

    function _reasonHash(string calldata reason) private pure returns (bytes32) {
        uint256 length = bytes(reason).length;
        if (length == 0 || length > MAX_REASON_BYTES) revert BadReason();
        return keccak256(bytes(reason));
    }

    function _requireQuorum(VerdictData memory v, bytes[] calldata signatures)
        private
        view
        returns (address[] memory signers)
    {
        _notHalted();
        bool ok;
        (ok, signers) = verifierRegistry.checkQuorum(verdictDigest(v), signatures);
        if (!ok) revert QuorumNotReached();
    }

    /// @notice `disputeId` used in signed audit reports and clearances.
    function auditId(bytes32 workId, uint32 turnIndex) public pure returns (bytes32) {
        return keccak256(abi.encode("audit", workId, turnIndex));
    }

    /// @inheritdoc IDisputeManager
    function verdictDigest(VerdictData memory v) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(VERDICT_TYPEHASH, v)));
    }

    /// @inheritdoc IDisputeManager
    function leafDigest(bytes32 leaf) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(LEAF_TYPEHASH, leaf)));
    }

    /// @inheritdoc IDisputeManager
    function disputeOf(bytes32 disputeId) external view returns (Dispute memory) {
        return _disputes[disputeId];
    }

    function progressOf(bytes32 disputeId) external view returns (Progress memory) {
        return _progress[disputeId];
    }

    /// @inheritdoc IDisputeManager
    function challengeBond() external view returns (uint256) {
        return _params.challengeBond;
    }

    function getParams() external view returns (Params memory) {
        return _params;
    }
}
