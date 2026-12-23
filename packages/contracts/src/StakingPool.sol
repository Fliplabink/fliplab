// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Wired} from "./base/Wired.sol";
import {IStakingPool} from "./interfaces/IInference.sol";

/// @title Staking for the staker share of reserve releases
/// @notice Reward-per-share accounting. Stake here is never slashed and cannot be delegated.
/// @dev Rewards arrive in lumps whenever RewardReserve.release() runs, and are shared by whoever is staked at that
/// moment. The unstake delay is what makes staking just before a release and leaving just after it unattractive.
contract StakingPool is IStakingPool, Wired, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 stakerUnstakeDelay;
    }

    uint256 public constant MIN_UNSTAKE_DELAY = 1 hours;
    uint256 public constant MAX_UNSTAKE_DELAY = 30 days;
    uint256 private constant PRECISION = 1e27;

    IERC20 public immutable token;
    address public rewardReserve;
    uint256 public stakerUnstakeDelay;

    uint256 public totalStaked;
    uint256 public totalPending;
    uint256 public rewardPerShare;

    struct Account {
        uint256 staked;
        uint256 pending;
        uint256 withdrawableAt;
        uint256 paidPerShare;
        uint256 accrued;
    }

    mapping(address account => Account) private _accounts;

    event ParamsSet(uint256 stakerUnstakeDelay);

    error ZeroAmount();
    error InsufficientStake();
    error NothingPending();
    error StillLocked(uint256 withdrawableAt);
    error OnlyRewardReserve();
    error NoStakers();
    error OutOfBounds();

    constructor(address owner_, address token_, Params memory p) Wired(owner_) {
        token = IERC20(_nonZero(token_));
        _setParams(p);
    }

    function wire(address rewardReserve_) external onlyOwner onlyOnce {
        rewardReserve = _nonZero(rewardReserve_);
    }

    /// @notice Applies to unstake requests made afterwards; a running delay keeps its date.
    function setParams(Params calldata p) external onlyOwner {
        _setParams(p);
    }

    function _setParams(Params memory p) private {
        if (p.stakerUnstakeDelay < MIN_UNSTAKE_DELAY || p.stakerUnstakeDelay > MAX_UNSTAKE_DELAY) revert OutOfBounds();
        stakerUnstakeDelay = p.stakerUnstakeDelay;
        emit ParamsSet(p.stakerUnstakeDelay);
    }

    /// @inheritdoc IStakingPool
    function stake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        Account storage a = _accrue(msg.sender);
        a.staked += amount;
        totalStaked += amount;
        emit Staked(msg.sender, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @inheritdoc IStakingPool
    /// @dev A second request while one is pending is added to it and restarts the delay for the whole pending amount.
    function requestUnstake(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        Account storage a = _accrue(msg.sender);
        if (a.staked < amount) revert InsufficientStake();
        a.staked -= amount;
        totalStaked -= amount;
        a.pending += amount;
        totalPending += amount;
        a.withdrawableAt = block.timestamp + stakerUnstakeDelay;
        emit UnstakeStarted(msg.sender, amount, a.withdrawableAt);
    }

    /// @inheritdoc IStakingPool
    function withdraw() external nonReentrant {
        Account storage a = _accounts[msg.sender];
        uint256 amount = a.pending;
        if (amount == 0) revert NothingPending();
        if (block.timestamp < a.withdrawableAt) revert StillLocked(a.withdrawableAt);
        a.pending = 0;
        a.withdrawableAt = 0;
        totalPending -= amount;
        emit Unstaked(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    /// @inheritdoc IStakingPool
    function claim() external nonReentrant returns (uint256 amount) {
        Account storage a = _accrue(msg.sender);
        amount = a.accrued;
        if (amount == 0) return 0;
        a.accrued = 0;
        emit RewardClaimed(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    /// @inheritdoc IStakingPool
    function notifyReward(uint256 amount) external nonReentrant {
        if (msg.sender != rewardReserve) revert OnlyRewardReserve();
        if (amount == 0) revert ZeroAmount();
        if (totalStaked == 0) revert NoStakers();
        rewardPerShare += (amount * PRECISION) / totalStaked;
        emit RewardAdded(amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    function _accrue(address account) private returns (Account storage a) {
        a = _accounts[account];
        a.accrued = earned(account);
        a.paidPerShare = rewardPerShare;
    }

    /// @inheritdoc IStakingPool
    function earned(address account) public view returns (uint256) {
        Account storage a = _accounts[account];
        return a.accrued + (a.staked * (rewardPerShare - a.paidPerShare)) / PRECISION;
    }

    /// @inheritdoc IStakingPool
    function stakedOf(address account) external view returns (uint256) {
        return _accounts[account].staked;
    }

    /// @inheritdoc IStakingPool
    function pendingUnstakeOf(address account) external view returns (uint256 amount, uint256 withdrawableAt) {
        Account storage a = _accounts[account];
        return (a.pending, a.withdrawableAt);
    }
}
