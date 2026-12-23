// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IHashlockEscrow} from "./interfaces/IInference.sol";

/// @title Hash time-locked token deals
/// @notice No owner, no pause, no upgrade. The token allowlist is fixed at deployment.
/// @dev A hash lock on one chain does not by itself make a swap across two chains atomic.
contract HashlockEscrow is IHashlockEscrow, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant MIN_TIMEOUT = 10 minutes;
    uint64 public constant MAX_TIMEOUT = 30 days;

    /// Impostor token: 18-decimal contract using the WBTC symbol.
    address public constant DENIED_WBTC = 0x6a45E05B82FE3cA90e92a8b6801E27d38F41D101;
    /// Empty bridge-derived cbBTC, confusable with the live one.
    address public constant DENIED_CBBTC = 0xd3FCec4E6C6bF5D7369A912Dd52AB810F9b266d1;

    uint8 internal constant LOCKED = 1;
    uint8 internal constant CLAIMED = 2;
    uint8 internal constant REFUNDED = 3;

    struct LockData {
        address sender;
        uint64 timeout;
        uint8 state;
        address recipient;
        address token;
        uint256 amount;
        bytes32 hashlock;
    }

    mapping(address token => bool) private _allowed;
    mapping(bytes32 id => LockData) private _locks;
    uint256 public nonce;

    event TokenAllowed(address indexed token);

    error TokenDenied(address token);
    error TokenNotAllowed(address token);
    error NotAContract(address token);
    error ZeroAmount();
    error BadRecipient();
    error BadHashlock();
    error BadTimeout();
    error TransferDelta(uint256 expected, uint256 received);
    error NotLocked();
    error WrongPreimage();
    error TimedOut();
    error NotTimedOut();

    constructor(address[] memory allowedTokens) {
        for (uint256 i; i < allowedTokens.length; ++i) {
            address t = allowedTokens[i];
            if (_denied(t)) revert TokenDenied(t);
            if (t.code.length == 0) revert NotAContract(t);
            _allowed[t] = true;
            emit TokenAllowed(t);
        }
    }

    function _denied(address t) private pure returns (bool) {
        return t == DENIED_WBTC || t == DENIED_CBBTC;
    }

    /// @inheritdoc IHashlockEscrow
    function isAllowed(address token) public view returns (bool) {
        return _allowed[token] && !_denied(token);
    }

    /// @inheritdoc IHashlockEscrow
    function lock(address token, uint256 amount, address recipient, bytes32 hashlock, uint64 timeout)
        external
        nonReentrant
        returns (bytes32 id)
    {
        if (_denied(token)) revert TokenDenied(token);
        if (!_allowed[token]) revert TokenNotAllowed(token);
        if (amount == 0) revert ZeroAmount();
        if (recipient == address(0) || recipient == address(this)) revert BadRecipient();
        if (hashlock == bytes32(0)) revert BadHashlock();
        if (timeout < block.timestamp + MIN_TIMEOUT || timeout > block.timestamp + MAX_TIMEOUT) revert BadTimeout();

        id = keccak256(abi.encode(block.chainid, address(this), msg.sender, nonce++));
        _locks[id] = LockData({
            sender: msg.sender,
            timeout: timeout,
            state: LOCKED,
            recipient: recipient,
            token: token,
            amount: amount,
            hashlock: hashlock
        });
        emit Locked(id, msg.sender, recipient, token, amount, hashlock, timeout);

        uint256 beforeBalance = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - beforeBalance;
        if (received != amount) revert TransferDelta(amount, received);
    }

    /// @inheritdoc IHashlockEscrow
    /// @dev Anyone may submit the preimage (a relayer, for example); the recipient is always the one paid.
    function claim(bytes32 id, bytes32 preimage) external nonReentrant {
        LockData storage l = _locks[id];
        if (l.state != LOCKED) revert NotLocked();
        if (block.timestamp >= l.timeout) revert TimedOut();
        if (sha256(abi.encodePacked(preimage)) != l.hashlock) revert WrongPreimage();
        l.state = CLAIMED;
        emit Claimed(id, preimage);
        IERC20(l.token).safeTransfer(l.recipient, l.amount);
    }

    /// @inheritdoc IHashlockEscrow
    function refund(bytes32 id) external nonReentrant {
        LockData storage l = _locks[id];
        if (l.state != LOCKED) revert NotLocked();
        if (block.timestamp < l.timeout) revert NotTimedOut();
        l.state = REFUNDED;
        emit Refunded(id);
        IERC20(l.token).safeTransfer(l.sender, l.amount);
    }

    /// @inheritdoc IHashlockEscrow
    function lockOf(bytes32 id)
        external
        view
        returns (address sender, address recipient, address token, uint256 amount, bytes32 hashlock, uint64 timeout, uint8 state)
    {
        LockData storage l = _locks[id];
        return (l.sender, l.recipient, l.token, l.amount, l.hashlock, l.timeout, l.state);
    }
}
