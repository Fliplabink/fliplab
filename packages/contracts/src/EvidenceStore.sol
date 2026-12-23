// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import {IOperatorVerifier} from "./ProofRegistry.sol";
import "./interfaces/IInference.sol";

/// @title EvidenceStore
/// @notice Commitments to evidence bundles (sha256 content ids) and statements about their availability.
/// The bundles themselves are never on-chain.
contract EvidenceStore is IEvidenceStore, Wired, Bounded, EIP712 {
    struct Params {
        uint256 evidenceDeadline;
    }

    struct Evidence {
        bytes32 evidenceHash;
        address miner;
        uint64 deadline;
        bool unavailable;
    }

    bytes32 public constant UNAVAILABLE_TYPEHASH = keccak256("Unavailable(bytes32 workId,uint64 deadline)");
    uint256 public constant EVIDENCE_DEADLINE_LOWER = 30 minutes;
    uint256 public constant EVIDENCE_DEADLINE_UPPER = 2 days;

    IVerifierRegistry public immutable verifierRegistry;
    Params private _params;
    address public proofRegistry;
    address public disputeManager;

    mapping(bytes32 => Evidence) private _evidence;
    mapping(bytes32 => mapping(address => bool)) public attestedBy;

    event ParamsUpdated(Params params);

    error AlreadyCommitted();
    error UnknownWork();
    error AlreadyAttested();
    error NotRequested();
    error DeadlineNotReached(uint64 deadline);
    error AlreadyUnavailable();
    error QuorumNotReached();

    constructor(address owner_, IVerifierRegistry verifierRegistry_, Params memory params_)
        Wired(owner_)
        EIP712("infer/evidence/v1", "1")
    {
        verifierRegistry = IVerifierRegistry(_nonZero(address(verifierRegistry_)));
        _setParams(params_);
    }

    function wire(address proofRegistry_, address disputeManager_) external onlyOwner onlyOnce {
        proofRegistry = _nonZero(proofRegistry_);
        disputeManager = _nonZero(disputeManager_);
    }

    function setParams(Params calldata params_) external onlyOwner {
        _setParams(params_);
    }

    function _setParams(Params memory p) private {
        _bound("evidenceDeadline", p.evidenceDeadline, EVIDENCE_DEADLINE_LOWER, EVIDENCE_DEADLINE_UPPER);
        _params = p;
        emit ParamsUpdated(p);
    }

    /// @inheritdoc IEvidenceStore
    function commit(bytes32 workId, bytes32 evidenceHash, address miner) external {
        if (msg.sender != proofRegistry) revert Unauthorized(msg.sender);
        Evidence storage e = _evidence[workId];
        if (e.miner != address(0)) revert AlreadyCommitted();
        e.evidenceHash = evidenceHash;
        e.miner = _nonZero(miner);
        emit EvidenceCommitted(workId, evidenceHash, miner);
    }

    /// @inheritdoc IEvidenceStore
    function attestAvailable(bytes32 workId) external {
        if (!verifierRegistry.isActiveVerifier(msg.sender) && msg.sender != IOperatorVerifier(address(verifierRegistry)).operatorVerifier()) {
            revert Unauthorized(msg.sender);
        }
        if (_evidence[workId].miner == address(0)) revert UnknownWork();
        if (attestedBy[workId][msg.sender]) revert AlreadyAttested();
        attestedBy[workId][msg.sender] = true;
        emit EvidenceAttested(workId, msg.sender);
    }

    /// @inheritdoc IEvidenceStore
    /// @dev Every dispute starts its own request: a fresh deadline, and an earlier "unavailable" statement no longer counts.
    function request(bytes32 workId) external {
        if (msg.sender != disputeManager) revert Unauthorized(msg.sender);
        Evidence storage e = _evidence[workId];
        if (e.miner == address(0)) revert UnknownWork();
        e.unavailable = false;
        e.deadline = uint64(block.timestamp + _params.evidenceDeadline);
        emit EvidenceRequested(workId, e.deadline);
    }

    /// @inheritdoc IEvidenceStore
    function attestUnavailable(bytes32 workId, bytes[] calldata signatures) external {
        Evidence storage e = _evidence[workId];
        if (e.deadline == 0) revert NotRequested();
        if (e.unavailable) revert AlreadyUnavailable();
        if (block.timestamp <= e.deadline) revert DeadlineNotReached(e.deadline);
        (bool ok,) = verifierRegistry.checkQuorum(evidenceDigest(workId), signatures);
        if (!ok) revert QuorumNotReached();
        e.unavailable = true;
        emit EvidenceUnavailable(workId);
    }

    // ---------------------------------------------------------------- views

    function getParams() external view returns (Params memory) {
        return _params;
    }

    function evidenceDigest(bytes32 workId) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(UNAVAILABLE_TYPEHASH, workId, _evidence[workId].deadline)));
    }

    function evidenceHashOf(bytes32 workId) external view returns (bytes32) {
        return _evidence[workId].evidenceHash;
    }

    function isUnavailable(bytes32 workId) external view returns (bool) {
        return _evidence[workId].unavailable;
    }

    function deadlineOf(bytes32 workId) external view returns (uint64) {
        return _evidence[workId].deadline;
    }
}
