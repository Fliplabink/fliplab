// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {SigCheck} from "./base/SigCheck.sol";
import "./interfaces/IInference.sol";

/// @title MinerAccount
/// @notice A miner whose stake belongs to one wallet and whose work is done by another key. The owner alone can take stake and
/// earnings out, always to itself. The mining key can only call the functions in `allowed`. It can send a buyer's
/// money back for work that is not recorded yet, as every miner can. It can send nothing to itself.
/// @dev The account is the miner in every contract, so it signs through ERC-1271. A stolen mining key cannot take the stake, but
/// it can do false work in this miner's name, which can cost the stake. The owner replaces the key with `setOperator`.
contract MinerAccount is IERC1271, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    MinerAccounts public immutable factory;
    IERC20 public immutable token;
    IMinerRegistry public immutable registry;
    ISessionEscrow public immutable escrow;
    IComputeChannel public immutable channel;
    IDisputeManager public immutable disputes;

    address public owner;
    address public operator;
    /// @notice Keys that were the mining key at some time. For readers of old signatures only: they have no rights here.
    mapping(address key => bool) public wasOperator;
    /// @notice Whether the mining key may register the miner with the tokens here. The owner allows it once for each stake.
    bool public stakeWaiting;

    event OperatorChanged(address indexed operator);
    event PaidOut(address indexed owner, uint256 amount);

    error OnlyOwner();
    error OnlyOperator();
    error OnlyFactory();
    error BadOperator();
    error NotAllowed(address target, bytes4 selector);
    error StakeIsWaiting();
    error NoStakeWaiting();
    error AlreadyRegistered(MinerState state);
    error StakeTooLow(uint256 have, uint256 need);
    error AlreadyEarned(bytes32 channelId);
    error UseWithdraw();

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != operator) revert OnlyOperator();
        _;
    }

    /// @dev Only the factory's constructor makes this, as the code that all accounts share.
    constructor(IERC20 token_, IMinerRegistry registry_, ISessionEscrow escrow_, IComputeChannel channel_, IDisputeManager disputes_) {
        factory = MinerAccounts(msg.sender);
        (token, registry, escrow, channel, disputes) = (token_, registry_, escrow_, channel_, disputes_);
    }

    /// @dev The factory calls it in the transaction that makes the account. The shared code itself belongs to nobody.
    function init(address owner_, address operator_) external {
        if (msg.sender != address(factory) || owner != address(0)) revert OnlyFactory();
        owner = owner_;
        stakeWaiting = true;
        _setOperator(operator_);
    }

    // ---------------------------------------------------------------- owner

    /// @notice Replaces the mining key. The old one can do nothing from this moment. Zero stops all work.
    function setOperator(address operator_) external onlyOwner {
        factory.moveOperator(operator, operator_);
        _setOperator(operator_);
    }

    /// @notice Adds to the stake of a registered miner. The owner approves this account first.
    function addStake(uint256 amount) external onlyOwner nonReentrant {
        token.safeTransferFrom(msg.sender, address(this), amount);
        token.forceApprove(address(registry), amount);
        registry.addStake(amount);
    }

    /// @notice Stakes again after the last stake was taken out. The owner approves this account first. The mining key registers then.
    function restake(uint256 amount) external onlyOwner nonReentrant {
        MinerState state = registry.stateOf(address(this));
        if (state != MinerState.None) revert AlreadyRegistered(state);
        token.safeTransferFrom(msg.sender, address(this), amount);
        (uint256 have, uint256 need) = (token.balanceOf(address(this)), registry.requiredStake(0));
        if (have < need) revert StakeTooLow(have, need);
        stakeWaiting = true;
    }

    /// @notice Stops new work and starts the waiting time.
    function requestUnstake() external onlyOwner {
        registry.requestUnstake();
    }

    /// @notice Stops new work and, if no job is in its challenge window and no dispute is open, pays the stake and everything else
    /// to the owner at once. Otherwise it only stops new work: call it again, or `withdraw`, when that is over.
    /// @param giveBack Open channels to give back to their buyers, with all the money in them. Anyone can open a channel with a
    /// miner, and an open one keeps the stake here. Channels that are not open, or have an amount posted, are left alone.
    function leave(bytes32[] calldata giveBack) external onlyOwner nonReentrant {
        if (registry.stateOf(address(this)) == MinerState.Active) registry.requestUnstake();
        for (uint256 i; i < giveBack.length; ++i) {
            (,, address miner,,,, ChannelStatus status,, uint256 earned,) = channel.channelOf(giveBack[i]);
            if (miner == address(this) && status == ChannelStatus.Open && earned == 0) channel.releaseByMiner(giveBack[i]);
        }
        if (registry.stateOf(address(this)) == MinerState.Unstaking) {
            if (registry.activeWorkOf(address(this)) != 0 || registry.isFrozen(address(this)) || registry.isSuspended(address(this))) return;
            registry.withdrawStake();
        }
        stakeWaiting = false;
        _payOwner();
    }

    /// @notice After the waiting time: stake and everything else to the owner. Before a registration: the tokens that wait here.
    function withdraw() external onlyOwner nonReentrant {
        stakeWaiting = false;
        if (registry.stateOf(address(this)) == MinerState.Unstaking) registry.withdrawStake();
        _payOwner();
    }

    /// @notice Other tokens that somebody sent here by mistake, to the owner.
    function withdrawOther(IERC20 other) external onlyOwner nonReentrant {
        if (other == token) revert UseWithdraw();
        other.safeTransfer(owner, other.balanceOf(address(this)));
    }

    // ---------------------------------------------------------------- anyone

    /// @notice Sends earnings to the owner. Anyone may call it, because they can go nowhere else.
    function payOut() external nonReentrant {
        if (stakeWaiting) revert StakeIsWaiting();
        _payOwner();
    }

    // ---------------------------------------------------------------- mining key

    /// @notice Registers this miner with all tokens that wait here as its stake.
    function register(string calldata endpoint, ModelListing[] calldata models, uint256 capacityGn) external onlyOperator nonReentrant {
        if (!stakeWaiting) revert NoStakeWaiting();
        stakeWaiting = false;
        uint256 stake = token.balanceOf(address(this));
        token.forceApprove(address(registry), stake);
        registry.register(endpoint, models, Tier.SOFT, capacityGn, stake);
    }

    /// @notice One of the calls that a miner's daily work consists of.
    function execute(address target, bytes calldata data) external onlyOperator nonReentrant returns (bytes memory result) {
        // Only the first four bytes count: they name the function.
        // forge-lint: disable-next-line(unsafe-typecast)
        bytes4 selector = bytes4(data);
        if (!allowed(target, selector)) revert NotAllowed(target, selector);
        // Once an amount is posted, giving the channel back would give the owner's earnings away.
        if (target == address(channel) && selector == IComputeChannel.releaseByMiner.selector) {
            bytes32 id = abi.decode(data[4:], (bytes32));
            (,,,,,,,, uint256 earned,) = channel.channelOf(id);
            if (earned != 0) revert AlreadyEarned(id);
        }
        bool ok;
        (ok, result) = target.call(data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(result, 32), mload(result))
            }
        }
    }

    /// @notice The whole list of what the mining key can call. It is part of the code and cannot grow.
    function allowed(address target, bytes4 s) public view returns (bool) {
        if (target == address(registry)) {
            return s == IMinerRegistry.updateMiner.selector || s == IMinerRegistry.setModel.selector
                || s == IMinerRegistry.removeModel.selector || s == IMinerRegistry.heartbeat.selector;
        }
        if (target == address(escrow)) {
            return s == ISessionEscrow.accept.selector || s == ISessionEscrow.submitResult.selector || s == ISessionEscrow.releaseByMiner.selector;
        }
        if (target == address(channel)) {
            return s == IComputeChannel.closeCooperative.selector || s == IComputeChannel.closeByMiner.selector
                || s == IComputeChannel.challengeClose.selector || s == IComputeChannel.releaseByMiner.selector;
        }
        if (target == address(disputes)) {
            return s == IDisputeManager.respond.selector || s == IDisputeManager.startBisection.selector || s == IDisputeManager.bisect.selector;
        }
        return false;
    }

    /// @inheritdoc IERC1271
    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4) {
        return SigCheck.isValidKey(operator, hash, signature) ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }

    // ---------------------------------------------------------------- internals

    function _setOperator(address operator_) private {
        if (operator_ == owner || !SigCheck.isKeyAccount(operator_)) revert BadOperator();
        operator = operator_;
        if (operator_ != address(0)) wasOperator[operator_] = true;
        emit OperatorChanged(operator_);
    }

    function _payOwner() private {
        uint256 amount = token.balanceOf(address(this));
        if (amount == 0) return;
        emit PaidOut(owner, amount);
        token.safeTransfer(owner, amount);
    }
}

/// @title MinerAccounts
/// @notice Makes the accounts. It holds nothing, has no owner and cannot be changed.
contract MinerAccounts is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    address public immutable implementation;
    IERC20 public immutable token;
    IMinerRegistry public immutable registry;

    /// @notice Owner of an account made here. Zero for every other address.
    mapping(address account => address) public ownerOf;
    /// @notice The account in which `owner` has authorized `operator`. A stranger's account never appears under your wallet.
    mapping(address owner => mapping(address operator => address)) public accountOf;
    mapping(address owner => address[]) private _accounts;

    event AccountOpened(address indexed owner, address indexed operator, address account, uint256 stake);
    event OperatorMoved(address indexed account, address indexed from, address indexed to);

    error NotAnAccount();
    error BadOperator();
    error OperatorInUse(address account);
    error StakeTooLow(uint256 have, uint256 need);
    error GasNotSent();

    constructor(IERC20 token_, IMinerRegistry registry_, ISessionEscrow escrow_, IComputeChannel channel_, IDisputeManager disputes_) {
        (token, registry) = (token_, registry_);
        implementation = address(new MinerAccount(token_, registry_, escrow_, channel_, disputes_));
    }

    /// @notice Makes an account of the caller, moves the stake into it and sends the ETH of this call to the mining key for its
    /// network fees. The mining key registers the miner afterwards. Until then the owner can take everything back at once.
    function open(address operator, uint256 stake) external payable nonReentrant returns (address account) {
        if (operator == address(0)) revert BadOperator();
        _free(msg.sender, operator);
        uint256 need = registry.requiredStake(0);
        if (stake < need) revert StakeTooLow(stake, need);
        account = Clones.clone(implementation);
        ownerOf[account] = msg.sender;
        accountOf[msg.sender][operator] = account;
        _accounts[msg.sender].push(account);
        emit AccountOpened(msg.sender, operator, account, stake);
        MinerAccount(account).init(msg.sender, operator);
        token.safeTransferFrom(msg.sender, account, stake);
        if (msg.value != 0) {
            (bool ok,) = operator.call{value: msg.value}("");
            if (!ok) revert GasNotSent();
        }
    }

    /// @dev An account reports its new mining key, so that the program with that key finds the account.
    function moveOperator(address from, address to) external {
        address owner = ownerOf[msg.sender];
        if (owner == address(0)) revert NotAnAccount();
        delete accountOf[owner][from];
        if (to != address(0)) {
            _free(owner, to);
            accountOf[owner][to] = msg.sender;
        }
        emit OperatorMoved(msg.sender, from, to);
    }

    function accountsOf(address owner) external view returns (address[] memory) {
        return _accounts[owner];
    }

    function _free(address owner, address operator) private view {
        address used = accountOf[owner][operator];
        if (used != address(0)) revert OperatorInUse(used);
    }
}
