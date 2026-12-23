// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Wired} from "./base/Wired.sol";
import {IRewardReserve, IStakingPool} from "./interfaces/IInference.sol";

/// @title Funded reward reserve
/// @notice Pays rewards only from tokens somebody transferred in. It cannot create tokens and has no withdrawal path
/// for its owner.
/// @dev Schedule: the daily rate halves every 730 days, five times, and then stays at 1/32 of the era-0 rate.
/// `release()` moves whatever the schedule made due since the last call. If the reserve holds less than that, only the
/// balance is released and the shortfall is dropped: it is NOT owed later. With no stakers, the staker share simply
/// stays in the reserve.
contract RewardReserve is IRewardReserve, Wired, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 dailyRelease0;
        uint256 rootChallengeWindow;
    }

    struct Rate {
        uint64 from; // timestamp this era-0 rate applies from
        uint256 dailyRelease0;
        uint256 base; // cumulative schedule at `from`
    }

    struct Root {
        bytes32 root;
        uint256 total;
        uint256 paid;
        uint64 claimableAt;
        bool cancelled;
    }

    uint256 public constant ERA_LENGTH = 730 days;
    uint256 public constant ERA_HALVINGS = 5;
    uint256 public constant EPOCH_LENGTH = 1 days;
    uint256 public constant STAKER_BPS = 500;
    uint256 public constant MIN_ROOT_WINDOW = 1 hours;
    uint256 public constant MAX_ROOT_WINDOW = 14 days;
    uint256 public constant MAX_URI_BYTES = 512;
    uint256 public constant MAX_RATE_CHANGES = 64;

    IERC20 public immutable token;
    uint64 public immutable startTime;
    /// @notice Hard ceiling for the era-0 daily rate: 0.1% of the fixed token supply.
    uint256 public immutable maxDailyRelease;

    IStakingPool public stakingPool;
    address public guardian;
    address public rewardSigner;
    uint256 public rootChallengeWindow;

    Rate[] private _rates;
    mapping(uint256 epoch => Root) private _roots;
    /// @inheritdoc IRewardReserve
    mapping(uint256 epoch => mapping(address account => bool)) public claimed;

    uint256 public scheduleReleased; // cumulative schedule already consumed by release()
    /// @inheritdoc IRewardReserve
    uint256 public totalReleased;
    /// @inheritdoc IRewardReserve
    uint256 public epochBudget;
    uint256 public owedToRoots; // assigned to live roots and not claimed yet

    event DailyReleaseSet(uint256 dailyRelease0, uint64 from);
    event RootChallengeWindowSet(uint256 rootChallengeWindow);
    event RewardSignerSet(address indexed rewardSigner);
    event GuardianSet(address indexed guardian);

    error ZeroAmount();
    error OutOfBounds();
    error OnlyRewardSigner();
    error OnlyOwnerOrGuardian();
    error EpochNotFinished();
    error RootExists();
    error NoRoot();
    error BadRoot();
    error OverBudget(uint256 total, uint256 budget);
    error ChallengeWindowOver();
    error NotClaimableYet();
    error RootIsCancelled();
    error AlreadyClaimed();
    error BadProof();
    error EmptyReason();

    constructor(
        address owner_,
        address guardian_,
        address token_,
        address rewardSigner_,
        uint64 startTime_,
        Params memory p
    ) Wired(owner_) {
        if (token_ == address(0) || rewardSigner_ == address(0)) revert ZeroAddress();
        token = IERC20(token_);
        startTime = startTime_;
        maxDailyRelease = IERC20(token_).totalSupply() / 1000;
        guardian = guardian_;
        rewardSigner = rewardSigner_;
        emit GuardianSet(guardian_);
        emit RewardSignerSet(rewardSigner_);
        if (p.dailyRelease0 == 0 || p.dailyRelease0 > maxDailyRelease) revert OutOfBounds();
        _rates.push(Rate({from: startTime_, dailyRelease0: p.dailyRelease0, base: 0}));
        emit DailyReleaseSet(p.dailyRelease0, startTime_);
        _setRootWindow(p.rootChallengeWindow);
        // Tokens cannot be claimed for time that passed before this contract existed.
        scheduleReleased = scheduledUpTo(block.timestamp);
    }

    function wire(address stakingPool_) external onlyOwner onlyOnce {
        stakingPool = IStakingPool(_nonZero(stakingPool_));
    }

    // --- governance, bounded ---

    /// @notice Changes the era-0 rate from now on. What the schedule already made due is released first at the old
    /// rate. One change can at most double or halve the rate, and never exceed `maxDailyRelease`.
    function setDailyRelease0(uint256 newRate) external onlyOwner nonReentrant {
        _release();
        uint256 count = _rates.length;
        Rate storage last = _rates[count - 1];
        uint256 old = last.dailyRelease0;
        if (newRate == 0 || newRate > maxDailyRelease || newRate > old * 2 || newRate < old / 2) revert OutOfBounds();
        if (count >= MAX_RATE_CHANGES) revert OutOfBounds();
        if (block.timestamp <= last.from) {
            last.dailyRelease0 = newRate;
        } else {
            _rates.push(
                Rate({from: uint64(block.timestamp), dailyRelease0: newRate, base: scheduledUpTo(block.timestamp)})
            );
        }
        emit DailyReleaseSet(newRate, _rates[_rates.length - 1].from);
    }

    /// @notice Applies to roots posted afterwards.
    function setRootChallengeWindow(uint256 window) external onlyOwner {
        _setRootWindow(window);
    }

    function _setRootWindow(uint256 window) private {
        if (window < MIN_ROOT_WINDOW || window > MAX_ROOT_WINDOW) revert OutOfBounds();
        rootChallengeWindow = window;
        emit RootChallengeWindowSet(window);
    }

    function setRewardSigner(address signer) external onlyOwner {
        rewardSigner = _nonZero(signer);
        emit RewardSignerSet(signer);
    }

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    // --- funding and release ---

    /// @inheritdoc IRewardReserve
    function fund(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        emit ReserveFunded(msg.sender, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @inheritdoc IRewardReserve
    function release() external nonReentrant returns (uint256 released) {
        return _release();
    }

    function _release() private returns (uint256 released) {
        uint256 scheduled = scheduledUpTo(block.timestamp);
        uint256 due = scheduled - scheduleReleased;
        if (due == 0) return 0;
        scheduleReleased = scheduled;

        uint256 available = reserveBalance();
        uint256 amount = due < available ? due : available;
        if (amount == 0) return 0;

        uint256 toStakers = (amount * STAKER_BPS) / 10_000;
        uint256 toEpochs = amount - toStakers;
        IStakingPool pool = stakingPool;
        if (address(pool) == address(0) || pool.totalStaked() == 0) toStakers = 0;

        released = toStakers + toEpochs;
        totalReleased += released;
        epochBudget += toEpochs;
        emit Released(released, toStakers, toEpochs, currentEra());
        if (toStakers > 0) {
            token.forceApprove(address(pool), toStakers);
            pool.notifyReward(toStakers);
        }
    }

    // --- epoch roots ---

    /// @inheritdoc IRewardReserve
    /// @dev A cancelled epoch may be posted again. A wrong root can never pay out more than its own `total`.
    function postRoot(uint256 epoch, bytes32 root, uint256 total, string calldata uri) external nonReentrant {
        if (msg.sender != rewardSigner) revert OnlyRewardSigner();
        if (epoch >= currentEpoch()) revert EpochNotFinished();
        Root storage r = _roots[epoch];
        if (r.root != bytes32(0) && !r.cancelled) revert RootExists();
        if (root == bytes32(0) || bytes(uri).length > MAX_URI_BYTES) revert BadRoot();
        if (total == 0) revert ZeroAmount();
        if (total > epochBudget) revert OverBudget(total, epochBudget);
        epochBudget -= total;
        owedToRoots += total;
        uint64 claimableAt = uint64(block.timestamp + rootChallengeWindow);
        _roots[epoch] = Root({root: root, total: total, paid: 0, claimableAt: claimableAt, cancelled: false});
        emit RootPosted(epoch, root, total, uri, claimableAt);
    }

    /// @inheritdoc IRewardReserve
    function cancelRoot(uint256 epoch, string calldata reason) external {
        if (msg.sender != owner() && msg.sender != guardian) revert OnlyOwnerOrGuardian();
        if (bytes(reason).length == 0) revert EmptyReason();
        Root storage r = _roots[epoch];
        if (r.root == bytes32(0)) revert NoRoot();
        if (r.cancelled) revert RootIsCancelled();
        if (block.timestamp >= r.claimableAt) revert ChallengeWindowOver();
        r.cancelled = true;
        owedToRoots -= r.total;
        epochBudget += r.total;
        emit RootCancelled(epoch, reason);
    }

    /// @inheritdoc IRewardReserve
    /// @dev Callable by anyone; the reward always goes to `account`.
    function claim(uint256 epoch, address account, uint256 amount, bytes32[] calldata proof) external nonReentrant {
        Root storage r = _roots[epoch];
        if (r.root == bytes32(0)) revert NoRoot();
        if (r.cancelled) revert RootIsCancelled();
        if (block.timestamp < r.claimableAt) revert NotClaimableYet();
        if (claimed[epoch][account]) revert AlreadyClaimed();
        bytes32 node = keccak256(bytes.concat(keccak256(abi.encode(epoch, account, amount))));
        if (!MerkleProof.verifyCalldata(proof, r.root, node)) revert BadProof();
        if (r.paid + amount > r.total) revert OverBudget(r.paid + amount, r.total);
        claimed[epoch][account] = true;
        r.paid += amount;
        owedToRoots -= amount;
        emit RewardPaid(epoch, account, amount);
        token.safeTransfer(account, amount);
    }

    // --- views ---

    /// @inheritdoc IRewardReserve
    function reserveBalance() public view returns (uint256) {
        return token.balanceOf(address(this)) - epochBudget - owedToRoots;
    }

    /// @inheritdoc IRewardReserve
    function currentEra() public view returns (uint256) {
        return block.timestamp <= startTime ? 0 : (block.timestamp - startTime) / ERA_LENGTH;
    }

    /// @inheritdoc IRewardReserve
    function currentDailyRelease() external view returns (uint256) {
        if (block.timestamp < startTime) return 0;
        uint256 era = currentEra();
        return _rates[_rates.length - 1].dailyRelease0 >> (era < ERA_HALVINGS ? era : ERA_HALVINGS);
    }

    /// @inheritdoc IRewardReserve
    function currentEpoch() public view returns (uint256) {
        return block.timestamp <= startTime ? 0 : (block.timestamp - startTime) / EPOCH_LENGTH;
    }

    /// @inheritdoc IRewardReserve
    function scheduledUpTo(uint256 timestamp) public view returns (uint256) {
        if (timestamp <= startTime) return 0;
        uint256 i = _rates.length - 1;
        while (_rates[i].from > timestamp) --i; // _rates[0].from == startTime < timestamp
        Rate storage r = _rates[i];
        uint256 weight = _weight(timestamp - startTime) - _weight(r.from - startTime);
        return r.base + (r.dailyRelease0 * weight) / (1 days << ERA_HALVINGS);
    }

    /// @dev Seconds elapsed, each weighted by 32, 16, 8, 4, 2 and then 1 depending on its era. Exact integer maths.
    function _weight(uint256 elapsed) private pure returns (uint256 w) {
        for (uint256 era; era < ERA_HALVINGS; ++era) {
            uint256 multiplier = 1 << (ERA_HALVINGS - era);
            if (elapsed <= ERA_LENGTH) return w + elapsed * multiplier;
            w += ERA_LENGTH * multiplier;
            elapsed -= ERA_LENGTH;
        }
        return w + elapsed;
    }

    /// @inheritdoc IRewardReserve
    function rootOf(uint256 epoch)
        external
        view
        returns (bytes32 root, uint256 total, uint64 claimableAt, bool cancelled)
    {
        Root storage r = _roots[epoch];
        return (r.root, r.total, r.claimableAt, r.cancelled);
    }
}
