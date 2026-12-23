// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import "./interfaces/IInference.sol";

/// @title EarningsVault
/// @notice The single place where payments are split. It holds the miner's share until the challenge window
/// has passed (or a verifier quorum cleared the work early) so that a buyer refund always has funds behind it.
/// Held money has two exits only: the miner of that work, or the buyer of that work.
contract EarningsVault is IEarningsVault, Wired, Bounded, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 minerBps;
        uint256 auditBps;
        uint256 networkBps;
    }

    struct Earning {
        address miner;
        uint64 windowEnd;     // challenge deadline of the recorded proof
        bool frozen;
        address agent;
        uint64 releasableAt;
        bool withdrawn;
        address payer;
        bool refunded;
        bool workClosed;
        address signer;
        uint256 gross;
        uint256 held;
        uint256 exposure;
    }

    uint256 public constant BPS = 10_000;
    uint256 public constant MINER_BPS_LOWER = 7_000;
    uint256 public constant MINER_BPS_UPPER = 9_500;

    IERC20 public immutable token;
    IMinerRegistry public immutable minerRegistry;
    IProofRegistry public immutable proofRegistry;
    /// @notice Every split that was ever set. Work keeps the version that applied when it was opened or accepted.
    Params[] private _splits;

    address public sessionEscrow;
    address public computeChannel;
    address public disputeManager;
    IVerifierRegistry public verifierRegistry;
    IAuditPool public auditPool;
    address public spendVault;

    /// Sum of all held miner shares; the token balance never drops below it.
    uint256 public totalHeld;
    mapping(bytes32 => Earning) private _earnings;

    event ParamsUpdated(Params params);
    event ExposureReleased(bytes32 indexed workId, address indexed miner, uint256 exposure);

    error SplitMustSumTo10000();
    error AlreadySplit();
    error UnknownWork();
    error ZeroAmount();
    error NotReleasable();
    error AlreadyRefunded();
    error AlreadyReleased();
    error ExtraNotReceived();

    constructor(address owner_, IERC20 token_, IMinerRegistry minerRegistry_, IProofRegistry proofRegistry_, Params memory params_)
        Wired(owner_)
    {
        token = IERC20(_nonZero(address(token_)));
        minerRegistry = IMinerRegistry(_nonZero(address(minerRegistry_)));
        proofRegistry = IProofRegistry(_nonZero(address(proofRegistry_)));
        _setParams(params_);
    }

    // ---------------------------------------------------------------- admin

    function wire(
        address sessionEscrow_,
        address computeChannel_,
        address disputeManager_,
        address verifierRegistry_,
        address auditPool_,
        address spendVault_
    ) external onlyOwner onlyOnce {
        sessionEscrow = _nonZero(sessionEscrow_);
        computeChannel = _nonZero(computeChannel_);
        disputeManager = _nonZero(disputeManager_);
        verifierRegistry = IVerifierRegistry(_nonZero(verifierRegistry_));
        auditPool = IAuditPool(_nonZero(auditPool_));
        spendVault = _nonZero(spendVault_);
    }

    /// @notice Applies to channels opened and sessions accepted afterwards. Running work keeps the split it started with.
    function setParams(Params calldata params_) external onlyOwner {
        _setParams(params_);
    }

    function _setParams(Params memory p) private {
        _bound("minerBps", p.minerBps, MINER_BPS_LOWER, MINER_BPS_UPPER);
        _bound("auditBps", p.auditBps, 0, BPS - MINER_BPS_LOWER);
        _bound("networkBps", p.networkBps, 0, BPS - MINER_BPS_LOWER);
        if (p.minerBps + p.auditBps + p.networkBps != BPS) revert SplitMustSumTo10000();
        _splits.push(p);
        emit ParamsUpdated(p);
    }

    modifier onlyDisputeManager() {
        if (msg.sender != disputeManager) revert Unauthorized(msg.sender);
        _;
    }

    // ---------------------------------------------------------------- split

    /// @inheritdoc IEarningsVault
    /// @dev Work without a recorded proof cannot be disputed, so its share is releasable at once.
    function split(bytes32 workId, address miner, address agent, address payer, address signer, uint256 amount, uint256 exposure, uint32 version)
        external
        nonReentrant
        returns (uint256 minerShare, uint256 auditShare, uint256 networkShare)
    {
        if (msg.sender != sessionEscrow && msg.sender != computeChannel) revert Unauthorized(msg.sender);
        if (amount == 0) revert ZeroAmount();
        Earning storage e = _earnings[workId];
        if (e.miner != address(0)) revert AlreadySplit();

        Params memory p = _splits[version];
        auditShare = (amount * p.auditBps) / BPS;
        networkShare = (amount * p.networkBps) / BPS;
        minerShare = amount - auditShare - networkShare;

        uint64 deadline = proofRegistry.challengeDeadlineOf(workId);
        e.miner = miner;
        e.agent = agent;
        e.payer = payer;
        e.signer = signer;
        e.gross = amount;
        e.held = minerShare;
        e.exposure = exposure;
        e.windowEnd = deadline;
        e.releasableAt = deadline == 0 ? uint64(block.timestamp) : deadline;
        totalHeld += minerShare;
        emit PaymentSplit(workId, miner, agent, amount, minerShare, auditShare, networkShare, e.releasableAt);

        token.safeTransferFrom(msg.sender, address(this), amount);
        if (auditShare != 0) {
            token.forceApprove(address(auditPool), auditShare);
            auditPool.deposit(auditShare);
        }
        if (networkShare != 0) {
            token.forceApprove(address(verifierRegistry), networkShare);
            verifierRegistry.notifyFees(networkShare);
        }
    }

    // ---------------------------------------------------------------- release

    /// @inheritdoc IEarningsVault
    function withdraw(bytes32 workId) external nonReentrant {
        if (!isWithdrawable(workId)) revert NotReleasable();
        _withdraw(workId);
    }

    /// @inheritdoc IEarningsVault
    /// @dev Entries that are not withdrawable right now are skipped, so one of them cannot block the batch.
    function withdrawMany(bytes32[] calldata workIds) external nonReentrant {
        for (uint256 i; i < workIds.length; ++i) {
            if (isWithdrawable(workIds[i])) _withdraw(workIds[i]);
        }
    }

    function _withdraw(bytes32 workId) private {
        Earning storage e = _earnings[workId];
        uint256 amount = e.held;
        e.held = 0;
        e.withdrawn = true;
        totalHeld -= amount;
        emit EarningsWithdrawn(workId, e.miner, amount);
        if (!e.workClosed && block.timestamp > e.windowEnd) _closeWork(workId, e);
        token.safeTransfer(e.miner, amount);
    }

    /// @inheritdoc IEarningsVault
    /// @dev Early clearance pays the miner sooner but keeps the work open here until the window ends,
    /// so stake can never leave while the recorded work is still inside its challenge window.
    function releaseExposure(bytes32 workId) external nonReentrant {
        Earning storage e = _known(workId);
        if (e.workClosed) revert AlreadyReleased();
        if (e.frozen || block.timestamp <= e.windowEnd) revert NotReleasable();
        _closeWork(workId, e);
    }

    function _closeWork(bytes32 workId, Earning storage e) private {
        e.workClosed = true;
        emit ExposureReleased(workId, e.miner, e.exposure);
        minerRegistry.closeWork(e.miner, e.exposure);
    }

    // ---------------------------------------------------------------- disputes

    /// @inheritdoc IEarningsVault
    function setFrozen(bytes32 workId, bool frozen) external onlyDisputeManager {
        _known(workId).frozen = frozen;
        emit EarningsFrozen(workId, frozen);
    }

    /// @inheritdoc IEarningsVault
    function clear(bytes32 workId) external onlyDisputeManager {
        Earning storage e = _known(workId);
        if (e.releasableAt > block.timestamp) e.releasableAt = uint64(block.timestamp);
        emit EarningsCleared(workId);
    }

    /// @inheritdoc IEarningsVault
    function refund(bytes32 workId, uint256 extra) external onlyDisputeManager nonReentrant returns (uint256 refunded) {
        Earning storage e = _known(workId);
        if (e.refunded) revert AlreadyRefunded();
        if (token.balanceOf(address(this)) < totalHeld + extra) revert ExtraNotReceived();
        refunded = e.held + extra;
        totalHeld -= e.held;
        e.held = 0;
        e.refunded = true;
        e.frozen = false;
        emit EarningsRefunded(workId, e.agent, refunded);
        if (!e.workClosed) _closeWork(workId, e);
        if (refunded == 0) return 0;
        if (e.payer == spendVault) {
            token.safeTransfer(spendVault, refunded);
            ISpendVault(spendVault).creditRefund(e.agent, e.signer, refunded);
        } else {
            token.safeTransfer(e.agent, refunded);
        }
    }

    // ---------------------------------------------------------------- views

    function getParams() external view returns (Params memory) {
        return _splits[_splits.length - 1];
    }

    /// @inheritdoc IEarningsVault
    function splitVersion() external view returns (uint32) {
        return uint32(_splits.length - 1);
    }

    function splitAt(uint32 version) external view returns (Params memory) {
        return _splits[version];
    }

    // solhint-disable-next-line func-name-mixedcase
    function MINER_BPS() external view returns (uint256) {
        return _splits[_splits.length - 1].minerBps;
    }

    function isWithdrawable(bytes32 workId) public view returns (bool) {
        Earning storage e = _earnings[workId];
        if (e.miner == address(0) || e.withdrawn || e.refunded || e.frozen) return false;
        // Strictly after an unmodified deadline: a dispute may still be opened in the deadline second itself.
        return e.releasableAt == e.windowEnd ? block.timestamp > e.windowEnd : block.timestamp >= e.releasableAt;
    }

    /// @inheritdoc IEarningsVault
    function earningOf(bytes32 workId)
        external
        view
        returns (address miner, address agent, uint256 gross, uint256 held, uint64 releasableAt, bool frozen, bool withdrawn, bool refunded)
    {
        Earning storage e = _earnings[workId];
        return (e.miner, e.agent, e.gross, e.held, e.releasableAt, e.frozen, e.withdrawn, e.refunded);
    }

    /// @notice Fields not covered by the shared interface.
    function workOf(bytes32 workId)
        external
        view
        returns (address payer, address signer, uint256 exposure, uint64 windowEnd, bool workClosed)
    {
        Earning storage e = _earnings[workId];
        return (e.payer, e.signer, e.exposure, e.windowEnd, e.workClosed);
    }

    function _known(bytes32 workId) private view returns (Earning storage e) {
        e = _earnings[workId];
        if (e.miner == address(0)) revert UnknownWork();
    }
}
