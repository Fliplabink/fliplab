// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import {PausableNew} from "./base/PausableNew.sol";
import {SigCheck} from "./base/SigCheck.sol";
import "./interfaces/IInference.sol";

/// @title SessionEscrow
/// @notice Flat-fee sessions. The fee sits here from request to settlement or refund; the owner has no way to move it.
/// Time limits are copied into the session when they start to matter, so a parameter change never affects running work.
contract SessionEscrow is ISessionEscrow, PausableNew, Bounded, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 confirmWindow;
        uint256 submitGrace;
    }

    struct Session {
        SessionRequest req;
        SessionStatus status;
        address miner;
        address signer;
        bool viaVault;
        uint32 splitVersion; // payment split fixed at acceptance
        uint64 acceptedAt;
        uint64 submitBy;
        uint64 submittedAt;
        uint64 confirmBy;
    }

    bytes32 public constant SESSION_RESULT_TYPEHASH = keccak256(
        "SessionResult(bytes32 sessionId,bytes32 transcriptRoot,bytes32 fingerprintCommitment,bytes32 evidenceHash,uint32 turns,uint64 inputTokens,uint64 outputTokens,uint256 flopsUsed)"
    );
    uint256 public constant CONFIRM_WINDOW_LOWER = 10 minutes;
    uint256 public constant CONFIRM_WINDOW_UPPER = 7 days;
    uint256 public constant SUBMIT_GRACE_LOWER = 1 minutes;
    uint256 public constant SUBMIT_GRACE_UPPER = 1 days;

    IERC20 public immutable token;
    IMinerRegistry public immutable minerRegistry;
    IProofRegistry public immutable proofRegistry;
    IEarningsVault public immutable earningsVault;
    Params private _params;
    address public disputeManager;
    address public spendVault;

    mapping(bytes32 => Session) private _sessions;
    /// Next nonce per agent; the sessionId is derived from it (SPEC section 1).
    mapping(address => uint256) public nonces;

    event ParamsUpdated(Params params);

    error BadRequest();
    error WrongStatus(SessionStatus status);
    error AcceptDeadlinePassed();
    error NotPreferredMiner();
    error ModelNotServed();
    error HardTierRequired();
    error SubmissionLate(uint64 submitBy);
    error BadResult();
    error InvalidSignature();
    error NotTimedOut();
    error ConfirmWindowOpen(uint64 confirmBy);

    constructor(
        address owner_,
        address guardian_,
        IERC20 token_,
        IMinerRegistry minerRegistry_,
        IProofRegistry proofRegistry_,
        IEarningsVault earningsVault_,
        Params memory params_
    ) Wired(owner_) PausableNew(guardian_) EIP712("infer/session/v1", "1") {
        token = IERC20(_nonZero(address(token_)));
        minerRegistry = IMinerRegistry(_nonZero(address(minerRegistry_)));
        proofRegistry = IProofRegistry(_nonZero(address(proofRegistry_)));
        earningsVault = IEarningsVault(_nonZero(address(earningsVault_)));
        _setParams(params_);
    }

    // ---------------------------------------------------------------- admin

    function wire(address disputeManager_, address spendVault_) external onlyOwner onlyOnce {
        disputeManager = _nonZero(disputeManager_);
        spendVault = _nonZero(spendVault_);
    }

    function setParams(Params calldata params_) external onlyOwner {
        _setParams(params_);
    }

    function _setParams(Params memory p) private {
        _bound("confirmWindow", p.confirmWindow, CONFIRM_WINDOW_LOWER, CONFIRM_WINDOW_UPPER);
        _bound("submitGrace", p.submitGrace, SUBMIT_GRACE_LOWER, SUBMIT_GRACE_UPPER);
        _params = p;
        emit ParamsUpdated(p);
    }

    // ---------------------------------------------------------------- request

    /// @inheritdoc ISessionEscrow
    function postRequest(SessionRequest calldata req) external nonReentrant whenNewAllowed returns (bytes32 sessionId) {
        if (req.agent != msg.sender) revert Unauthorized(msg.sender);
        return _post(req, msg.sender, false);
    }

    /// @inheritdoc ISessionEscrow
    function postRequestFor(SessionRequest calldata req, address signer) external nonReentrant whenNewAllowed returns (bytes32 sessionId) {
        if (msg.sender != spendVault) revert Unauthorized(msg.sender);
        _nonZero(req.agent);
        return _post(req, _nonZero(signer), true);
    }

    function _post(SessionRequest calldata req, address signer, bool viaVault) private returns (bytes32 sessionId) {
        if (
            req.modelHash == 0 || req.fee == 0 || req.maxLatencyMs == 0 || req.requestCommitment == 0
                || req.acceptDeadline <= block.timestamp
        ) revert BadRequest();
        sessionId = keccak256(abi.encode(block.chainid, address(this), req.agent, nonces[req.agent]++));
        Session storage s = _sessions[sessionId];
        s.req = req;
        s.status = SessionStatus.Requested;
        s.signer = signer;
        s.viaVault = viaVault;
        emit SessionRequested(
            sessionId, req.agent, req.preferredMiner, req.modelHash, req.maxLatencyMs, req.flops, req.confidential, req.fee,
            req.acceptDeadline, req.requestCommitment
        );
        token.safeTransferFrom(msg.sender, address(this), req.fee);
    }

    /// @inheritdoc ISessionEscrow
    function cancel(bytes32 sessionId) external nonReentrant {
        Session storage s = _sessions[sessionId];
        _requireStatus(s, SessionStatus.Requested);
        _requireBuyer(s);
        s.status = SessionStatus.Cancelled;
        emit SessionCancelled(sessionId);
        _refund(s);
    }

    // ---------------------------------------------------------------- miner

    /// @inheritdoc ISessionEscrow
    function accept(bytes32 sessionId) external nonReentrant whenNewAllowed {
        Session storage s = _sessions[sessionId];
        _requireStatus(s, SessionStatus.Requested);
        SessionRequest storage r = s.req;
        if (block.timestamp > r.acceptDeadline) revert AcceptDeadlinePassed();
        if (r.preferredMiner != address(0) && r.preferredMiner != msg.sender) revert NotPreferredMiner();
        if (!minerRegistry.servesModel(msg.sender, r.modelHash)) revert ModelNotServed();
        if (r.confidential && minerRegistry.tierOf(msg.sender) != Tier.HARD) revert HardTierRequired();

        s.status = SessionStatus.Accepted;
        s.miner = msg.sender;
        s.acceptedAt = uint64(block.timestamp);
        s.submitBy = uint64(block.timestamp + (uint256(r.maxLatencyMs) + 999) / 1000 + _params.submitGrace);
        s.splitVersion = earningsVault.splitVersion();
        emit SessionAccepted(sessionId, msg.sender, uint64(block.timestamp));
        minerRegistry.openWork(msg.sender, r.fee);
    }

    /// @inheritdoc ISessionEscrow
    /// @dev For a miner that cannot serve, above all when the buyer never delivered the prompt. The buyer gets everything back.
    function releaseByMiner(bytes32 sessionId) external nonReentrant {
        Session storage s = _sessions[sessionId];
        _requireStatus(s, SessionStatus.Accepted);
        if (msg.sender != s.miner) revert Unauthorized(msg.sender);
        if (block.timestamp > s.submitBy) revert SubmissionLate(s.submitBy); // from here on it is a missed deadline
        s.status = SessionStatus.Refunded;
        emit SessionTimedOut(sessionId, false, s.req.fee);
        minerRegistry.closeWork(s.miner, s.req.fee);
        _refund(s);
    }

    /// @inheritdoc ISessionEscrow
    /// @dev The miner's signature is always required. Only the parties may submit, so nobody can strip `agentSig` in transit.
    /// A late result still counts until somebody called `timeout`: an outage alone must not turn served work into a fault.
    function submitResult(bytes32 sessionId, WorkResult calldata result, bytes calldata agentSig, bytes calldata minerSig)
        external
        nonReentrant
    {
        Session storage s = _sessions[sessionId];
        _requireStatus(s, SessionStatus.Accepted);
        if (msg.sender != s.miner) _requireBuyer(s);
        if (result.turns == 0 || result.transcriptRoot == 0 || result.fingerprintCommitment == 0 || result.evidenceHash == 0) {
            revert BadResult();
        }
        bytes32 digest = resultDigest(sessionId, result);
        if (!SigCheck.isValid(s.miner, digest, minerSig)) revert InvalidSignature();
        bool coSigned = agentSig.length != 0;
        if (coSigned && !SigCheck.isValid(s.signer, digest, agentSig) && !SigCheck.isValid(s.req.agent, digest, agentSig)) {
            revert InvalidSignature();
        }
        s.status = SessionStatus.Submitted;
        s.submittedAt = uint64(block.timestamp);
        s.confirmBy = uint64(block.timestamp + _params.confirmWindow);
        emit SessionSubmitted(sessionId, s.miner, result.transcriptRoot, coSigned);
        proofRegistry.record(sessionId, result, s.miner, s.req.agent, s.signer, coSigned, false);
    }

    // ---------------------------------------------------------------- settlement

    /// @inheritdoc ISessionEscrow
    function confirm(bytes32 sessionId) external nonReentrant {
        Session storage s = _sessions[sessionId];
        _requireStatus(s, SessionStatus.Submitted);
        _requireBuyer(s);
        emit SessionConfirmed(sessionId);
        _settle(sessionId, s);
    }

    /// @inheritdoc ISessionEscrow
    /// @dev A dispute settles the session at once, so `Submitted` here also means undisputed.
    function finalize(bytes32 sessionId) external nonReentrant {
        Session storage s = _sessions[sessionId];
        _requireStatus(s, SessionStatus.Submitted);
        if (block.timestamp <= s.confirmBy) revert ConfirmWindowOpen(s.confirmBy);
        _settle(sessionId, s);
    }

    /// @inheritdoc ISessionEscrow
    /// @dev No-op when the session is already settled.
    function settleForDispute(bytes32 sessionId) external nonReentrant {
        if (msg.sender != disputeManager) revert Unauthorized(msg.sender);
        Session storage s = _sessions[sessionId];
        if (s.status == SessionStatus.Settled) return;
        _requireStatus(s, SessionStatus.Submitted);
        _settle(sessionId, s);
    }

    function _settle(bytes32 sessionId, Session storage s) private {
        s.status = SessionStatus.Settled;
        uint256 fee = s.req.fee;
        address agent = s.req.agent;
        token.forceApprove(address(earningsVault), fee);
        (uint256 minerShare, uint256 auditShare, uint256 networkShare) =
            earningsVault.split(sessionId, s.miner, agent, s.viaVault ? spendVault : agent, s.signer, fee, fee, s.splitVersion);
        emit SessionSettled(sessionId, minerShare, auditShare, networkShare);
    }

    /// @inheritdoc ISessionEscrow
    function timeout(bytes32 sessionId) external nonReentrant {
        Session storage s = _sessions[sessionId];
        bool minerFault;
        if (s.status == SessionStatus.Requested) {
            if (block.timestamp <= s.req.acceptDeadline) revert NotTimedOut();
        } else if (s.status == SessionStatus.Accepted) {
            if (block.timestamp <= s.submitBy) revert NotTimedOut();
            minerFault = true;
        } else {
            revert WrongStatus(s.status);
        }
        s.status = SessionStatus.Refunded;
        emit SessionTimedOut(sessionId, minerFault, s.req.fee);
        if (minerFault) {
            minerRegistry.slashLiveness(s.miner, sessionId, s.req.fee);
            minerRegistry.closeWork(s.miner, s.req.fee);
        }
        _refund(s);
    }

    function _refund(Session storage s) private {
        uint256 fee = s.req.fee;
        if (s.viaVault) {
            token.safeTransfer(spendVault, fee);
            ISpendVault(spendVault).creditRefund(s.req.agent, s.signer, fee);
        } else {
            token.safeTransfer(s.req.agent, fee);
        }
    }

    // ---------------------------------------------------------------- views

    function getParams() external view returns (Params memory) {
        return _params;
    }

    /// @inheritdoc ISessionEscrow
    function resultDigest(bytes32 sessionId, WorkResult calldata r) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    SESSION_RESULT_TYPEHASH, sessionId, r.transcriptRoot, r.fingerprintCommitment, r.evidenceHash, r.turns,
                    r.inputTokens, r.outputTokens, r.flopsUsed
                )
            )
        );
    }

    /// @inheritdoc ISessionEscrow
    function sessionOf(bytes32 sessionId)
        external
        view
        returns (SessionRequest memory req, SessionStatus status, address miner, address signer, uint64 acceptedAt, uint64 submittedAt)
    {
        Session storage s = _sessions[sessionId];
        return (s.req, s.status, s.miner, s.signer, s.acceptedAt, s.submittedAt);
    }

    /// @notice Last moment for the miner to submit, and for the buyer to confirm or dispute before anyone may finalize. 0 = not started.
    function deadlinesOf(bytes32 sessionId) external view returns (uint64 submitBy, uint64 confirmBy) {
        Session storage s = _sessions[sessionId];
        return (s.submitBy, s.confirmBy);
    }

    function _requireStatus(Session storage s, SessionStatus want) private view {
        if (s.status != want) revert WrongStatus(s.status);
    }

    function _requireBuyer(Session storage s) private view {
        if (msg.sender != s.req.agent && msg.sender != s.signer) revert Unauthorized(msg.sender);
    }
}
