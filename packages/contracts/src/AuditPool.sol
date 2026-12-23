// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import {IAuditPool, IRewardReserve, IVerifierRegistry} from "./interfaces/IInference.sol";

/// @dev Precompile at 0x64 on Arbitrum-based chains, where block.number is the settlement layer's block number.
interface IArbSys {
    function arbBlockNumber() external view returns (uint256);
    function arbBlockHash(uint256 blockNumber) external view returns (bytes32);
}

interface IOperatorVerifier {
    function operatorVerifier() external view returns (address);
}

/// @title Audit funding and sampling seeds
/// @notice Holds the 1% audit share of every payment plus slashed stake, pays a flat fee per audited work, posts bonds
/// for failed audits, and fixes the random seed that decides which work gets audited.
/// @dev Sampling seed of an epoch: the auditor commits keccak256(secret) at the start, anyone then stores the hash of a
/// block that did not exist at commit time, and the secret is revealed after the epoch ends.
/// Limits, stated plainly: the auditor knows the seed during the epoch and could refuse to reveal it; a sequencer
/// colluding with the auditor could influence the anchor block. A missing reveal is visible forever as a fallback seed.
/// Seeds that lost one of these protections are flagged `weak`.
contract AuditPool is IAuditPool, Wired, Bounded, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 perVerdictFee;
        uint256 epochLength;
        uint256 commitGrace;
        uint256 revealGrace;
        uint256 anchorBlocks;
    }

    struct Epoch {
        bytes32 commitment;
        bytes32 anchorHash;
        bytes32 seed;
        address committer;
        uint64 commitBlock;
        uint64 anchorBlock; // block whose hash gets stored
        bool weak;
    }

    uint256 public constant MAX_FEE = 1_000e18;
    uint256 private constant BLOCKHASH_RANGE = 256;
    IArbSys private constant ARB_SYS = IArbSys(address(0x64));

    IERC20 public immutable token;
    /// @notice Fixed for good, because every epoch number depends on it.
    uint256 public immutable epochLength;
    uint256 public perVerdictFee;
    uint256 public commitGrace;
    uint256 public revealGrace;
    uint256 public anchorBlocks;

    address public disputeManager;
    IVerifierRegistry public verifierRegistry;
    IRewardReserve public rewardReserve;

    mapping(uint256 epoch => Epoch) private _epochs;
    mapping(bytes32 workId => bool) public feePaid;

    event ParamsSet(uint256 perVerdictFee, uint256 commitGrace, uint256 revealGrace, uint256 anchorBlocks);
    event EpochAnchored(uint256 indexed epoch, uint256 anchorBlock, bytes32 anchorHash, bool weak);
    event EpochReanchored(uint256 indexed epoch, uint256 newAnchorBlock);

    event SurplusReleased(uint256 amount);

    error ZeroAmount();
    error ExceedsHalf(uint256 amount, uint256 max);
    error OnlyDisputeManager();
    error OnlyVerifier();
    error EpochLengthFixed();
    error NotInCommitWindow();
    error AlreadyCommitted();
    error EmptyCommitment();
    error NotCommitted();
    error AlreadyAnchored();
    error AnchorNotReady(uint256 anchorBlock);
    error NotAnchored();
    error NotInRevealWindow();
    error SeedAlreadySet();
    error WrongSecret();
    error RevealWindowOpen();

    constructor(address owner_, address token_, Params memory p) Wired(owner_) {
        token = IERC20(_nonZero(token_));
        _bound("epochLength", p.epochLength, 10 minutes, 7 days);
        epochLength = p.epochLength;
        _setParams(p);
    }

    modifier onlyDisputeManager() {
        if (msg.sender != disputeManager) revert OnlyDisputeManager();
        _;
    }

    function wire(address disputeManager_, address verifierRegistry_, address rewardReserve_) external onlyOwner onlyOnce {
        disputeManager = _nonZero(disputeManager_);
        verifierRegistry = IVerifierRegistry(_nonZero(verifierRegistry_));
        rewardReserve = IRewardReserve(_nonZero(rewardReserve_));
    }

    /// @notice `epochLength` must repeat the deployed value; it cannot change.
    function setParams(Params calldata p) external onlyOwner {
        if (p.epochLength != epochLength) revert EpochLengthFixed();
        _setParams(p);
    }

    function _setParams(Params memory p) private {
        _bound("perVerdictFee", p.perVerdictFee, 0, MAX_FEE);
        _bound("commitGrace", p.commitGrace, 1 minutes, p.epochLength / 2);
        _bound("revealGrace", p.revealGrace, 1 minutes, 7 days);
        _bound("anchorBlocks", p.anchorBlocks, 1, 10_000);
        perVerdictFee = p.perVerdictFee;
        commitGrace = p.commitGrace;
        revealGrace = p.revealGrace;
        anchorBlocks = p.anchorBlocks;
        emit ParamsSet(p.perVerdictFee, p.commitGrace, p.revealGrace, p.anchorBlocks);
    }

    // --- funds ---

    /// @inheritdoc IAuditPool
    /// @dev Plain transfers count too; the pool always works from its token balance.
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        emit AuditFunded(msg.sender, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @inheritdoc IAuditPool
    /// @dev Splits one flat fee between the signers. Quietly does nothing if the work already earned a fee or the pool
    /// is empty, so an audit report never fails for lack of money.
    function payVerdictFee(bytes32 workId, address[] calldata signers) external onlyDisputeManager nonReentrant {
        if (feePaid[workId] || signers.length == 0) return;
        uint256 available = token.balanceOf(address(this));
        uint256 fee = perVerdictFee < available ? perVerdictFee : available;
        uint256 share = fee / signers.length;
        if (share == 0) return;
        feePaid[workId] = true;
        for (uint256 i; i < signers.length; ++i) {
            emit VerdictFeePaid(workId, signers[i], share);
            token.safeTransfer(signers[i], share);
        }
    }

    /// @inheritdoc IAuditPool
    function postBond(bytes32 workId, uint256 amount) external onlyDisputeManager nonReentrant returns (uint256 posted) {
        uint256 available = token.balanceOf(address(this));
        posted = amount < available ? amount : available;
        emit AuditBondPosted(workId, posted);
        if (posted > 0) token.safeTransfer(msg.sender, posted);
    }

    /// @notice Moves money the audits do not need into the reward reserve, whose schedule is fixed. The only other place this
    /// pool's money can go. At most half of the balance per call, and the owner is the timelock, so every step is announced.
    /// @dev Not to the verifiers: slashed stake ends up here, and whoever rules on a slash must not earn from it.
    function releaseSurplus(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 max = token.balanceOf(address(this)) / 2;
        if (amount > max) revert ExceedsHalf(amount, max);
        emit SurplusReleased(amount);
        token.forceApprove(address(rewardReserve), amount);
        rewardReserve.fund(amount);
    }

    // --- sampling seed ---

    /// @inheritdoc IAuditPool
    /// @dev One commitment per epoch, first one counts. The committer must be an active verifier or the operator.
    /// `commitment` = keccak256(secret) over the 32 raw bytes.
    function commitEpoch(uint256 epoch, bytes32 commitment) external {
        if (!_isVerifier(msg.sender)) revert OnlyVerifier();
        uint256 start = epoch * epochLength;
        if (block.timestamp < start || block.timestamp > start + commitGrace) revert NotInCommitWindow();
        if (commitment == bytes32(0)) revert EmptyCommitment();
        Epoch storage e = _epochs[epoch];
        if (e.commitment != bytes32(0)) revert AlreadyCommitted();
        uint256 current = _blockNumber();
        e.commitment = commitment;
        e.committer = msg.sender;
        e.commitBlock = uint64(current);
        e.anchorBlock = uint64(current + anchorBlocks);
        emit EpochCommitted(epoch, commitment, current);
    }

    /// @inheritdoc IAuditPool
    /// @dev Only the last 256 block hashes are readable, which on a fast chain is well under a minute. If nobody called
    /// in time, this call picks a new block further ahead instead, marks the epoch weak, and must be repeated.
    function anchorEpoch(uint256 epoch) external {
        Epoch storage e = _epochs[epoch];
        if (e.commitment == bytes32(0)) revert NotCommitted();
        if (e.seed != bytes32(0)) revert SeedAlreadySet();
        if (e.anchorHash != bytes32(0)) revert AlreadyAnchored();
        uint256 current = _blockNumber();
        uint256 target = e.anchorBlock;
        if (current <= target) revert AnchorNotReady(target);
        bytes32 hash = current - target < BLOCKHASH_RANGE ? _blockHash(target) : bytes32(0);
        if (hash == bytes32(0)) {
            e.anchorBlock = uint64(current + anchorBlocks);
            e.weak = true;
            emit EpochReanchored(epoch, e.anchorBlock);
            return;
        }
        e.anchorHash = hash;
        emit EpochAnchored(epoch, target, hash, e.weak);
    }

    /// @inheritdoc IAuditPool
    function revealEpoch(uint256 epoch, bytes32 secret) external {
        Epoch storage e = _epochs[epoch];
        if (e.commitment == bytes32(0)) revert NotCommitted();
        if (e.seed != bytes32(0)) revert SeedAlreadySet();
        uint256 end = (epoch + 1) * epochLength;
        if (block.timestamp < end || block.timestamp > end + revealGrace) revert NotInRevealWindow();
        if (keccak256(abi.encodePacked(secret)) != e.commitment) revert WrongSecret();
        if (e.anchorHash == bytes32(0)) revert NotAnchored();
        bytes32 seed = keccak256(abi.encode(secret, e.anchorHash, epoch));
        e.seed = seed;
        emit EpochRevealed(epoch, secret, seed);
    }

    /// @inheritdoc IAuditPool
    /// @dev The caller picks the block when no anchor was stored, so this seed can be steered and is always `weak`.
    function fallbackEpoch(uint256 epoch) external {
        Epoch storage e = _epochs[epoch];
        if (e.seed != bytes32(0)) revert SeedAlreadySet();
        if (block.timestamp <= (epoch + 1) * epochLength + revealGrace) revert RevealWindowOpen();
        bytes32 hash = e.anchorHash != bytes32(0) ? e.anchorHash : _blockHash(_blockNumber() - 1);
        bytes32 seed = keccak256(abi.encode(bytes32(0), hash, epoch));
        e.seed = seed;
        e.weak = true;
        emit EpochFallback(epoch, seed);
    }

    /// @inheritdoc IAuditPool
    function seedOf(uint256 epoch) external view returns (bytes32 seed, bool weak) {
        Epoch storage e = _epochs[epoch];
        return (e.seed, e.weak);
    }

    /// @inheritdoc IAuditPool
    function epochAt(uint256 timestamp) external view returns (uint256) {
        return timestamp / epochLength;
    }

    function epochOf(uint256 epoch) external view returns (Epoch memory) {
        return _epochs[epoch];
    }

    /// @notice Block number of this chain, as used by commitEpoch and anchorEpoch.
    function chainBlockNumber() external view returns (uint256) {
        return _blockNumber();
    }

    function _isVerifier(address account) private view returns (bool) {
        return verifierRegistry.isActiveVerifier(account)
            || account == IOperatorVerifier(address(verifierRegistry)).operatorVerifier();
    }

    function _blockNumber() private view returns (uint256) {
        (bool ok, bytes memory data) = address(ARB_SYS).staticcall(abi.encodeCall(IArbSys.arbBlockNumber, ()));
        return ok && data.length == 32 ? abi.decode(data, (uint256)) : block.number;
    }

    function _blockHash(uint256 number) private view returns (bytes32) {
        (bool ok, bytes memory data) = address(ARB_SYS).staticcall(abi.encodeCall(IArbSys.arbBlockHash, (number)));
        return ok && data.length == 32 ? abi.decode(data, (bytes32)) : blockhash(number);
    }
}
