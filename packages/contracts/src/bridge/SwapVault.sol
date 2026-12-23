// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {BridgeBase} from "./BridgeBase.sol";

/// @title Swap vault on Robinhood Chain
/// @notice Before our chain starts, holders lock tokens here and get one native coin for every ten in its first block.
/// Afterwards the vault is this side of the bridge, in both directions, at the same fixed rate.
/// @dev Tokens are counted only where they move. Every amount that is stored, signed or limited here is in coins.
/// @dev 1. Collecting: anyone locks, and takes back at any time.
///      2. The owner names the first signers. They can start 48 hours later at the earliest, and refunds stay possible.
///      3. `open()`: refunds end, the list of locks is final and goes into the first block. The owner has no power left.
/// If that has not happened by `openBy`, it never can, and refunds stay possible for good.
contract SwapVault is BridgeBase {
    using SafeERC20 for IERC20;

    struct Lock {
        address from;
        address to;
        uint256 amount; // in coins
        bool refunded;
    }

    /// @notice Tokens of this chain for one coin of ours. Nobody can change it.
    uint256 public constant TOKENS_PER_COIN = 10;
    uint256 public constant OPEN_DELAY = 48 hours;
    /// @dev Fewer than four validators cannot lose one and go on.
    uint256 public constant MIN_FIRST_SIGNERS = 4;

    IERC20 public immutable token;
    address public immutable owner;
    uint64 public immutable openBy;

    Lock[] private _locks;
    /// @notice What is held for the other side, in coins. The tokens are ten times as many.
    uint256 public totalLocked;

    bool public opened;
    /// @notice Set by `open()`. Locks with a lower number are in the first block of our chain, all others use the bridge.
    uint256 public genesisCount;
    uint256 public genesisTotal;

    uint64 public openableAt;
    address[] private _firstSigners;
    uint256[] private _firstPowers;

    event Refunded(uint256 indexed id, address indexed to, uint256 amount);
    event OpeningProposed(uint64 openableAt, address[] signers, uint256[] powers);
    event Opened(uint256 genesisCount, uint256 genesisTotal);

    error OnlyOwner();
    error OnlyLocker();
    error AlreadyOpen();
    error NotOpen();
    error TooLate();
    error TooEarly();
    error NotProposed();
    error AlreadyRefunded();
    error WrongAmountReceived();
    error NotDivisible();
    error ZeroAddress();
    error BadDeadline();

    constructor(
        IERC20 token_,
        address owner_,
        address guardian_,
        uint64 openBy_,
        uint256 dailyLimit_,
        uint256 minAmount_
    ) EIP712("infer/swap-vault/v1", "1") BridgeBase(guardian_, dailyLimit_, minAmount_) {
        if (address(token_) == address(0) || owner_ == address(0)) revert ZeroAddress();
        if (openBy_ < block.timestamp + 7 days || openBy_ > block.timestamp + 730 days) revert BadDeadline();
        token = token_;
        owner = owner_;
        openBy = openBy_;
    }

    /// @notice Locks `tokens` for `to`, who gets a tenth as many coins on our chain. Only use an address whose key you hold there: a normal wallet has the
    /// same address on both chains, an exchange or a contract wallet may not.
    function lock(address to, uint256 tokens) external nonReentrant returns (uint256 id) {
        if (tokens % TOKENS_PER_COIN != 0) revert NotDivisible();
        uint256 amount = tokens / TOKENS_PER_COIN;
        if (opened) {
            if (amount > dailyLimit) revert AboveLimit(dailyLimit);
        } else if (block.timestamp >= openBy) {
            revert TooLate();
        }
        id = _sent(to, amount);
        _locks.push(Lock({from: msg.sender, to: to, amount: amount, refunded: false}));
        totalLocked += amount;
        uint256 before = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), tokens);
        if (token.balanceOf(address(this)) != before + tokens) revert WrongAmountReceived();
    }

    /// @notice Takes a lock back. Possible until the vault opens.
    function refund(uint256 id) external nonReentrant {
        if (opened) revert AlreadyOpen();
        Lock storage l = _locks[id];
        if (msg.sender != l.from) revert OnlyLocker();
        if (l.refunded) revert AlreadyRefunded();
        l.refunded = true;
        totalLocked -= l.amount;
        emit Refunded(id, l.from, l.amount);
        token.safeTransfer(l.from, l.amount * TOKENS_PER_COIN);
    }

    /// @notice Names the first signers. Calling it again starts the 48 hours again.
    function proposeOpening(address[] calldata list, uint256[] calldata powers) external {
        if (msg.sender != owner) revert OnlyOwner();
        if (opened) revert AlreadyOpen();
        if (list.length < MIN_FIRST_SIGNERS || list.length != powers.length || list.length > MAX_SIGNERS) {
            revert BadSigners();
        }
        openableAt = uint64(block.timestamp + OPEN_DELAY);
        if (openableAt >= openBy) revert TooLate();
        _firstSigners = list;
        _firstPowers = powers;
        emit OpeningProposed(openableAt, list, powers);
    }

    /// @notice Ends the refunds and fixes the swap list. Anyone may call it once the 48 hours are over.
    function open() external {
        if (opened) revert AlreadyOpen();
        if (openableAt == 0) revert NotProposed();
        if (block.timestamp < openableAt) revert TooEarly();
        if (block.timestamp >= openBy) revert TooLate();
        opened = true;
        genesisCount = sentCount;
        genesisTotal = totalLocked;
        _setSigners(_firstSigners, _firstPowers);
        emit Opened(genesisCount, genesisTotal);
    }

    function _payOut(uint256, address to, uint256 amount) internal override {
        if (!opened) revert NotOpen();
        totalLocked -= amount;
        token.safeTransfer(to, amount * TOKENS_PER_COIN);
    }

    // --- views ---

    /// @notice Locks from `start` on, at most `count`. The first block is built from this list.
    function locks(uint256 start, uint256 count) external view returns (Lock[] memory page) {
        uint256 end = start + count > _locks.length ? _locks.length : start + count;
        if (start >= end) return page;
        page = new Lock[](end - start);
        for (uint256 i; i < page.length; ++i) {
            page[i] = _locks[start + i];
        }
    }

    function proposedSigners() external view returns (address[] memory, uint256[] memory) {
        return (_firstSigners, _firstPowers);
    }
}
