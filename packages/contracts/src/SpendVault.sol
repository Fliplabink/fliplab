// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Wired} from "./base/Wired.sol";
import "./interfaces/IInference.sol";

/// @title SpendVault
/// @notice A buyer deposits here and gives session keys narrow spending rights. A key can only turn the deposit into
/// channels and sessions inside its limits; it can never withdraw. Refunds return to the buyer's balance.
///
/// Accounting per (owner, delegate):
/// - `totalBudget` caps cumulative spending net of refunds. It is not reset by `setDelegate`: raise it to extend a key.
/// - `perDayCap` counts gross spending per UTC day (`block.timestamp / 1 days`); refunds do not give it back.
/// - `perChannelCap` covers a channel's opening deposit plus its top-ups, and each session fee.
contract SpendVault is ISpendVault, Wired, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    struct Delegate {
        Limits limits;
        bool enabled;
        uint32 listVersion; // allow-lists of older versions are ignored
        uint64 day;
        uint256 spent;
        uint256 spentToday;
    }

    bytes32 public constant REQUEST_AUTH_TYPEHASH =
        keccak256("RequestAuth(bytes32 channelId,bytes32 bodyHash,uint256 nonce,uint64 expiresAt)");
    uint256 public constant MAX_LIST = 100;

    IERC20 public immutable token;
    ISessionEscrow public immutable sessionEscrow;
    IComputeChannel public immutable computeChannel;
    address public earningsVault;

    /// Sum of all owner balances; the token balance never drops below it.
    uint256 public totalBalances;
    mapping(address => uint256) private _balances;
    mapping(address => mapping(address => Delegate)) private _delegates;
    mapping(bytes32 => bool) private _allowed; // keccak256(owner, delegate, listVersion, kind, value)
    /// Funds a channel received through this vault (deposit plus top-ups).
    mapping(bytes32 => uint256) public channelFunded;

    error ZeroAmount();
    error InsufficientBalance(uint256 have, uint256 need);
    error ListTooLong();
    error BadExpiry();
    error DelegateNotActive();
    error MinerNotAllowed(address miner);
    error ModelNotAllowed(bytes32 modelHash);
    error OverTotalBudget(uint256 wouldBe, uint256 max);
    error OverDayCap(uint256 wouldBe, uint256 max);
    error OverChannelCap(uint256 wouldBe, uint256 max);
    error NotDelegateChannel();
    error RefundNotReceived();

    constructor(address owner_, IERC20 token_, ISessionEscrow sessionEscrow_, IComputeChannel computeChannel_)
        Wired(owner_)
        EIP712("infer/gateway/v1", "1")
    {
        token = IERC20(_nonZero(address(token_)));
        sessionEscrow = ISessionEscrow(_nonZero(address(sessionEscrow_)));
        computeChannel = IComputeChannel(_nonZero(address(computeChannel_)));
    }

    function wire(address earningsVault_) external onlyOwner onlyOnce {
        earningsVault = _nonZero(earningsVault_);
    }

    // ---------------------------------------------------------------- owner of funds

    /// @inheritdoc ISpendVault
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _balances[msg.sender] += amount;
        totalBalances += amount;
        emit Deposited(msg.sender, amount);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @inheritdoc ISpendVault
    function withdraw(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        _debit(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    /// @inheritdoc ISpendVault
    /// @dev Replaces limits and both allow-lists. A limit of 0 allows nothing.
    function setDelegate(address delegate, Limits calldata limits, address[] calldata miners, bytes32[] calldata models) external {
        _nonZero(delegate);
        if (limits.expiry <= block.timestamp) revert BadExpiry();
        if (miners.length > MAX_LIST || models.length > MAX_LIST) revert ListTooLong();
        Delegate storage d = _delegates[msg.sender][delegate];
        uint32 version = ++d.listVersion;
        d.limits = limits;
        d.enabled = true;
        for (uint256 i; i < miners.length; ++i) {
            _allowed[_minerKey(msg.sender, delegate, version, miners[i])] = true;
        }
        for (uint256 i; i < models.length; ++i) {
            _allowed[_modelKey(msg.sender, delegate, version, models[i])] = true;
        }
        emit DelegateSet(
            msg.sender, delegate, limits.totalBudget, limits.perChannelCap, limits.perDayCap, limits.expiry, limits.anyMiner,
            limits.anyModel
        );
    }

    /// @inheritdoc ISpendVault
    /// @dev Channels already open keep their signer; the owner can end them with ComputeChannel.closeByAgent.
    function revokeDelegate(address delegate) external {
        Delegate storage d = _delegates[msg.sender][delegate];
        if (!d.enabled) revert DelegateNotActive();
        d.enabled = false;
        emit DelegateRevoked(msg.sender, delegate);
    }

    // ---------------------------------------------------------------- delegate

    /// @inheritdoc ISpendVault
    /// @dev The channel may not outlive the delegate's own expiry.
    function openChannel(address owner_, address miner, bytes32 modelHash, uint256 deposit_, uint64 expiry)
        external
        nonReentrant
        returns (bytes32 channelId)
    {
        Delegate storage d = _activeDelegate(owner_);
        if (expiry > d.limits.expiry) revert BadExpiry();
        _checkLists(owner_, d, miner, modelHash);
        _checkChannelCap(d, deposit_);
        _spend(owner_, d, deposit_);
        token.forceApprove(address(computeChannel), deposit_);
        channelId = computeChannel.openChannelFor(owner_, msg.sender, miner, modelHash, deposit_, expiry);
        channelFunded[channelId] = deposit_;
        emit DelegateSpent(owner_, msg.sender, channelId, deposit_);
    }

    /// @inheritdoc ISpendVault
    function topUpChannel(address owner_, bytes32 channelId, uint256 amount) external nonReentrant {
        Delegate storage d = _activeDelegate(owner_);
        uint256 funded = channelFunded[channelId];
        (address agent, address signer, address miner, bytes32 modelHash,,,,,,) = computeChannel.channelOf(channelId);
        if (funded == 0 || agent != owner_ || signer != msg.sender) revert NotDelegateChannel();
        _checkLists(owner_, d, miner, modelHash);
        _checkChannelCap(d, funded + amount);
        _spend(owner_, d, amount);
        channelFunded[channelId] = funded + amount;
        emit DelegateSpent(owner_, msg.sender, channelId, amount);
        token.forceApprove(address(computeChannel), amount);
        computeChannel.topUp(channelId, amount);
    }

    /// @inheritdoc ISpendVault
    /// @dev With a miner allow-list the request must name one of its miners, otherwise anybody could accept it.
    function postRequest(address owner_, SessionRequest calldata req) external nonReentrant returns (bytes32 sessionId) {
        if (req.agent != owner_) revert Unauthorized(req.agent);
        Delegate storage d = _activeDelegate(owner_);
        if (req.acceptDeadline > d.limits.expiry) revert BadExpiry();
        _checkLists(owner_, d, req.preferredMiner, req.modelHash);
        _checkChannelCap(d, req.fee);
        _spend(owner_, d, req.fee);
        token.forceApprove(address(sessionEscrow), req.fee);
        sessionId = sessionEscrow.postRequestFor(req, msg.sender);
        emit DelegateSpent(owner_, msg.sender, sessionId, req.fee);
    }

    // ---------------------------------------------------------------- refunds

    /// @inheritdoc ISpendVault
    function creditRefund(address owner_, address delegate, uint256 amount) external {
        if (msg.sender != address(sessionEscrow) && msg.sender != address(computeChannel) && msg.sender != earningsVault) {
            revert Unauthorized(msg.sender);
        }
        if (token.balanceOf(address(this)) < totalBalances + amount) revert RefundNotReceived();
        _balances[owner_] += amount;
        totalBalances += amount;
        Delegate storage d = _delegates[owner_][delegate];
        d.spent = d.spent > amount ? d.spent - amount : 0;
        emit RefundCredited(owner_, delegate, amount);
    }

    // ---------------------------------------------------------------- views

    function balanceOf(address owner_) external view returns (uint256) {
        return _balances[owner_];
    }

    /// @inheritdoc ISpendVault
    function limitsOf(address owner_, address delegate) external view returns (Limits memory limits, uint256 spent, uint256 spentToday) {
        Delegate storage d = _delegates[owner_][delegate];
        return (d.limits, d.spent, _spentToday(d));
    }

    /// @inheritdoc ISpendVault
    /// @dev What the delegate could spend right now: the smallest of budget left, day cap left and the owner's balance.
    function remaining(address owner_, address delegate) external view returns (uint256 left) {
        Delegate storage d = _delegates[owner_][delegate];
        if (!_isActive(d)) return 0;
        left = _sub(d.limits.totalBudget, d.spent);
        uint256 dayLeft = _sub(d.limits.perDayCap, _spentToday(d));
        if (dayLeft < left) left = dayLeft;
        if (_balances[owner_] < left) left = _balances[owner_];
    }

    function isDelegateActive(address owner_, address delegate) external view returns (bool) {
        return _isActive(_delegates[owner_][delegate]);
    }

    function isMinerAllowed(address owner_, address delegate, address miner) external view returns (bool) {
        Delegate storage d = _delegates[owner_][delegate];
        return d.limits.anyMiner || _allowed[_minerKey(owner_, delegate, d.listVersion, miner)];
    }

    function isModelAllowed(address owner_, address delegate, bytes32 modelHash) external view returns (bool) {
        Delegate storage d = _delegates[owner_][delegate];
        return d.limits.anyModel || _allowed[_modelKey(owner_, delegate, d.listVersion, modelHash)];
    }

    /// @notice Digest of the off-chain request authorisation checked by gateways and miners (SPEC section 4).
    function requestAuthDigest(bytes32 channelId, bytes32 bodyHash, uint256 nonce, uint64 expiresAt) external view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(REQUEST_AUTH_TYPEHASH, channelId, bodyHash, nonce, expiresAt)));
    }

    // ---------------------------------------------------------------- internals

    function _debit(address owner_, uint256 amount) private {
        uint256 have = _balances[owner_];
        if (have < amount) revert InsufficientBalance(have, amount);
        _balances[owner_] = have - amount;
        totalBalances -= amount;
    }

    function _spend(address owner_, Delegate storage d, uint256 amount) private {
        if (amount == 0) revert ZeroAmount();
        uint256 total = d.spent + amount;
        if (total > d.limits.totalBudget) revert OverTotalBudget(total, d.limits.totalBudget);
        uint256 today = _spentToday(d) + amount;
        if (today > d.limits.perDayCap) revert OverDayCap(today, d.limits.perDayCap);
        d.spent = total;
        d.spentToday = today;
        d.day = uint64(block.timestamp / 1 days);
        _debit(owner_, amount);
    }

    function _checkChannelCap(Delegate storage d, uint256 amount) private view {
        if (amount > d.limits.perChannelCap) revert OverChannelCap(amount, d.limits.perChannelCap);
    }

    function _checkLists(address owner_, Delegate storage d, address miner, bytes32 modelHash) private view {
        if (!d.limits.anyMiner && !_allowed[_minerKey(owner_, msg.sender, d.listVersion, miner)]) revert MinerNotAllowed(miner);
        if (!d.limits.anyModel && !_allowed[_modelKey(owner_, msg.sender, d.listVersion, modelHash)]) revert ModelNotAllowed(modelHash);
    }

    function _activeDelegate(address owner_) private view returns (Delegate storage d) {
        d = _delegates[owner_][msg.sender];
        if (!_isActive(d)) revert DelegateNotActive();
    }

    function _isActive(Delegate storage d) private view returns (bool) {
        return d.enabled && block.timestamp < d.limits.expiry;
    }

    function _spentToday(Delegate storage d) private view returns (uint256) {
        return d.day == block.timestamp / 1 days ? d.spentToday : 0;
    }

    function _minerKey(address owner_, address delegate, uint32 version, address miner) private pure returns (bytes32) {
        return keccak256(abi.encode("miner", owner_, delegate, version, miner));
    }

    function _modelKey(address owner_, address delegate, uint32 version, bytes32 modelHash) private pure returns (bytes32) {
        return keccak256(abi.encode("model", owner_, delegate, version, modelHash));
    }

    function _sub(uint256 a, uint256 b) private pure returns (uint256) {
        return a > b ? a - b : 0;
    }
}
