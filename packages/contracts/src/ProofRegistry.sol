// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {Hashes} from "@openzeppelin/contracts/utils/cryptography/Hashes.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import "./interfaces/IInference.sol";

interface IOperatorVerifier {
    function operatorVerifier() external view returns (address);
}

/// @title ProofRegistry
/// @notice Write-once record of finished work. The challenge deadline is fixed when the record is written.
contract ProofRegistry is IProofRegistry, Wired, Bounded {
    struct Params {
        uint256 challengeWindow;
    }

    uint256 public constant CHALLENGE_WINDOW_LOWER = 1 days;
    uint256 public constant CHALLENGE_WINDOW_UPPER = 30 days;
    uint256 public constant MAX_BATCH = 256;

    IVerifierRegistry public immutable verifierRegistry;
    Params private _params;
    address public sessionEscrow;
    address public computeChannel;
    IEvidenceStore public evidenceStore;

    mapping(bytes32 => Proof) private _proofs;
    mapping(bytes32 => uint64) public batchAnchoredAt;

    event ParamsUpdated(Params params);

    error AlreadyRecorded();
    error BadResult();
    error BadBatch();
    error AlreadyAnchored();

    constructor(address owner_, IVerifierRegistry verifierRegistry_, Params memory params_) Wired(owner_) {
        verifierRegistry = IVerifierRegistry(_nonZero(address(verifierRegistry_)));
        _setParams(params_);
    }

    function wire(address sessionEscrow_, address computeChannel_, address evidenceStore_) external onlyOwner onlyOnce {
        sessionEscrow = _nonZero(sessionEscrow_);
        computeChannel = _nonZero(computeChannel_);
        evidenceStore = IEvidenceStore(_nonZero(evidenceStore_));
    }

    function setParams(Params calldata params_) external onlyOwner {
        _setParams(params_);
    }

    function _setParams(Params memory p) private {
        _bound("challengeWindow", p.challengeWindow, CHALLENGE_WINDOW_LOWER, CHALLENGE_WINDOW_UPPER);
        _params = p;
        emit ParamsUpdated(p);
    }

    /// @inheritdoc IProofRegistry
    function record(bytes32 workId, WorkResult calldata r, address miner, address agent, address signer, bool coSigned, bool isChannel)
        external
    {
        if (msg.sender != sessionEscrow && msg.sender != computeChannel) revert Unauthorized(msg.sender);
        Proof storage p = _proofs[workId];
        if (p.submittedAt != 0) revert AlreadyRecorded();
        if (r.turns == 0 || r.transcriptRoot == 0 || r.fingerprintCommitment == 0 || r.evidenceHash == 0) revert BadResult();
        uint64 deadline = uint64(block.timestamp + _params.challengeWindow);
        p.result = r;
        p.miner = miner;
        p.agent = agent;
        p.signer = signer;
        p.submittedAt = uint64(block.timestamp);
        p.challengeDeadline = deadline;
        p.coSigned = coSigned;
        p.isChannel = isChannel;
        _emitRecorded(workId, p);
        evidenceStore.commit(workId, r.evidenceHash, miner);
    }

    function _emitRecorded(bytes32 workId, Proof storage p) private {
        WorkResult memory r = p.result;
        emit ProofRecorded(
            workId, p.miner, p.agent, r.transcriptRoot, r.fingerprintCommitment, r.evidenceHash, r.turns, r.inputTokens,
            r.outputTokens, r.flopsUsed, p.challengeDeadline, p.coSigned, p.isChannel
        );
    }

    /// @inheritdoc IProofRegistry
    /// @dev `batchRoot` is recomputed here: tree of SPEC section 2 with node = keccak256(root), in the given order.
    function anchorBatch(bytes32[] calldata roots, bytes32 batchRoot) external {
        if (!verifierRegistry.isActiveVerifier(msg.sender) && msg.sender != IOperatorVerifier(address(verifierRegistry)).operatorVerifier()) {
            revert Unauthorized(msg.sender);
        }
        uint256 n = roots.length;
        if (n == 0 || n > MAX_BATCH) revert BadBatch();
        bytes32[] memory level = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            if (roots[i] == 0) revert BadBatch();
            level[i] = keccak256(bytes.concat(roots[i]));
        }
        for (uint256 len = n; len > 1; len = (len + 1) / 2) {
            for (uint256 i; i < len; i += 2) {
                level[i / 2] = i + 1 < len ? Hashes.commutativeKeccak256(level[i], level[i + 1]) : level[i];
            }
        }
        if (level[0] != batchRoot) revert BadBatch();
        if (batchAnchoredAt[batchRoot] != 0) revert AlreadyAnchored();
        batchAnchoredAt[batchRoot] = uint64(block.timestamp);
        emit BatchAnchored(msg.sender, batchRoot, n);
    }

    // ---------------------------------------------------------------- views

    function getParams() external view returns (Params memory) {
        return _params;
    }

    function proofOf(bytes32 workId) external view returns (Proof memory) {
        return _proofs[workId];
    }

    function exists(bytes32 workId) external view returns (bool) {
        return _proofs[workId].submittedAt != 0;
    }

    /// @return 0 when nothing is recorded for `workId`
    function challengeDeadlineOf(bytes32 workId) external view returns (uint64) {
        return _proofs[workId].challengeDeadline;
    }

    /// @inheritdoc IProofRegistry
    function verifyEntry(bytes32 workId, TranscriptEntry calldata entry, bytes32[] calldata proof) external view returns (bool) {
        Proof storage p = _proofs[workId];
        if (p.submittedAt == 0 || entry.sessionId != workId) return false;
        if (entry.miner != p.miner || entry.agent != p.agent || entry.turnIndex >= p.result.turns) return false;
        bytes32 leaf = keccak256(abi.encode(entry));
        return MerkleProof.verifyCalldata(proof, p.result.transcriptRoot, keccak256(bytes.concat(leaf)));
    }
}
