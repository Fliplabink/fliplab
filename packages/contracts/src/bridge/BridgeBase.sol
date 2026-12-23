// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title One end of the bridge
/// @notice Both ends hold coins and number what comes in. An end pays out what came in at the other end once signers with
/// more than two thirds of the voting power have signed for it. The signers are the validators of our chain.
/// @dev What is trusted: more than two thirds of the signers' power can take everything an end holds, at the speed of the
/// daily limit. The guardian can stop payouts for three days at a time, never take anything and never stop them for good.
abstract contract BridgeBase is EIP712, ReentrancyGuard {
    bytes32 public constant RELEASE_TYPEHASH = keccak256("Release(uint256 id,address to,uint256 amount)");
    bytes32 public constant SIGNERS_TYPEHASH =
        keccak256("SetSigners(uint256 epoch,address[] signers,uint256[] powers)");
    bytes32 public constant SETTINGS_TYPEHASH =
        keccak256("SetSettings(uint256 nonce,address guardian,uint256 dailyLimit)");
    uint256 public constant MAX_SIGNERS = 100;
    uint256 public constant MAX_POWER = type(uint96).max;
    uint256 public constant PAUSE_LENGTH = 3 days;
    /// @dev Between two pauses, so that a stolen guardian key cannot hold the bridge shut.
    uint256 public constant PAUSE_COOLDOWN = 4 days;

    address[] private _signers;
    mapping(address signer => uint256) public powerOf;
    uint256 public totalPower;
    /// @notice Goes up by one with every change of the signers.
    uint256 public signerEpoch;
    uint256 public settingsNonce;

    /// @notice Transfers that came in here. The next one gets this number.
    uint256 public sentCount;
    /// @notice Transfers from the other end that were paid out here.
    mapping(uint256 id => bool) public released;

    uint256 public immutable minAmount;
    /// @notice Most that can be paid out in a day, and most that one transfer can move.
    uint256 public dailyLimit;
    uint256 private _room;
    uint64 private _roomAt;

    address public guardian;
    uint64 public pausedUntil;

    event Sent(uint256 indexed id, address indexed from, address indexed to, uint256 amount);
    event Released(uint256 indexed id, address indexed to, uint256 amount);
    event SignersSet(uint256 indexed epoch, address[] signers, uint256[] powers);
    event SettingsSet(address guardian, uint256 dailyLimit);
    event Paused(uint64 until);
    event Unpaused();

    error BadSigners();
    error BadEpoch();
    error NotEnoughPower(uint256 signed, uint256 total);
    error SignaturesOutOfOrder();
    error AlreadyReleased(uint256 id);
    error BelowMinimum(uint256 minimum);
    error AboveLimit(uint256 limit);
    error LimitReached(uint256 room);
    error IsPaused(uint64 until);
    error OnlyGuardian();
    error PausedRecently();
    error ZeroRecipient();
    error BadLimit();

    constructor(address guardian_, uint256 dailyLimit_, uint256 minAmount_) {
        if (minAmount_ == 0) revert BelowMinimum(1);
        minAmount = minAmount_;
        _setSettings(guardian_, dailyLimit_);
        _room = dailyLimit_;
        _roomAt = uint64(block.timestamp);
    }

    // --- signers ---

    function signers() external view returns (address[] memory list, uint256[] memory powers) {
        list = _signers;
        powers = new uint256[](list.length);
        for (uint256 i; i < list.length; ++i) {
            powers[i] = powerOf[list[i]];
        }
    }

    function signersDigest(uint256 epoch, address[] calldata list, uint256[] calldata powers)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    SIGNERS_TYPEHASH, epoch, keccak256(abi.encodePacked(list)), keccak256(abi.encodePacked(powers))
                )
            )
        );
    }

    /// @notice Hands over to new signers. The present ones have to sign for it.
    function setSigners(uint256 epoch, address[] calldata list, uint256[] calldata powers, bytes[] calldata signatures)
        external
    {
        if (epoch != signerEpoch + 1) revert BadEpoch();
        _requirePower(signersDigest(epoch, list, powers), signatures);
        _setSigners(list, powers);
    }

    /// @dev Ascending addresses, which also rules out doubles.
    function _setSigners(address[] memory list, uint256[] memory powers) internal {
        if (list.length == 0 || list.length > MAX_SIGNERS || list.length != powers.length) revert BadSigners();
        for (uint256 i; i < _signers.length; ++i) {
            delete powerOf[_signers[i]];
        }
        uint256 total;
        address last;
        for (uint256 i; i < list.length; ++i) {
            if (list[i] <= last || powers[i] == 0 || powers[i] > MAX_POWER) revert BadSigners();
            last = list[i];
            powerOf[last] = powers[i];
            total += powers[i];
        }
        _signers = list;
        totalPower = total;
        emit SignersSet(++signerEpoch, list, powers);
    }

    /// @dev Signatures ordered by signer address, so that none counts twice. Fails while no signers are set.
    function _requirePower(bytes32 digest, bytes[] calldata signatures) internal view {
        uint256 signed;
        address last;
        for (uint256 i; i < signatures.length; ++i) {
            address signer = ECDSA.recover(digest, signatures[i]);
            if (signer <= last) revert SignaturesOutOfOrder();
            last = signer;
            signed += powerOf[signer];
        }
        if (signed * 3 <= totalPower * 2) revert NotEnoughPower(signed, totalPower);
    }

    // --- settings and pause ---

    function settingsDigest(uint256 nonce, address guardian_, uint256 dailyLimit_) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(SETTINGS_TYPEHASH, nonce, guardian_, dailyLimit_)));
    }

    /// @notice The signers may replace the guardian, remove it (zero address) or change the limit. This also ends a pause.
    function setSettings(address guardian_, uint256 dailyLimit_, bytes[] calldata signatures) external {
        _requirePower(settingsDigest(settingsNonce++, guardian_, dailyLimit_), signatures);
        _refill();
        _setSettings(guardian_, dailyLimit_);
        if (_room > dailyLimit_) _room = dailyLimit_;
        if (pausedUntil > block.timestamp) {
            pausedUntil = uint64(block.timestamp);
            emit Unpaused();
        }
    }

    function _setSettings(address guardian_, uint256 dailyLimit_) private {
        if (dailyLimit_ < minAmount || dailyLimit_ > type(uint128).max) revert BadLimit();
        guardian = guardian_;
        dailyLimit = dailyLimit_;
        emit SettingsSet(guardian_, dailyLimit_);
    }

    /// @notice Stops payouts at this end for three days.
    function pause() external {
        if (msg.sender != guardian) revert OnlyGuardian();
        if (pausedUntil != 0 && block.timestamp < pausedUntil + PAUSE_COOLDOWN) revert PausedRecently();
        pausedUntil = uint64(block.timestamp + PAUSE_LENGTH);
        emit Paused(pausedUntil);
    }

    function unpause() external {
        if (msg.sender != guardian) revert OnlyGuardian();
        if (pausedUntil > block.timestamp) pausedUntil = uint64(block.timestamp);
        emit Unpaused();
    }

    // --- transfers ---

    /// @dev Called by an end when coins have come in.
    function _sent(address to, uint256 amount) internal returns (uint256 id) {
        if (to == address(0) || to == address(this)) revert ZeroRecipient();
        if (amount < minAmount) revert BelowMinimum(minAmount);
        id = sentCount++;
        emit Sent(id, msg.sender, to, amount);
    }

    function releaseDigest(uint256 id, address to, uint256 amount) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(RELEASE_TYPEHASH, id, to, amount)));
    }

    /// @notice How much can be paid out right now. It fills up again over a day.
    function room() public view returns (uint256) {
        uint256 grown = _room + (dailyLimit * (block.timestamp - _roomAt)) / 1 days;
        return grown > dailyLimit ? dailyLimit : grown;
    }

    function _refill() private {
        _room = room();
        _roomAt = uint64(block.timestamp);
    }

    /// @notice Pays out a transfer that came in at the other end. Anyone may send the signatures.
    function release(uint256 id, address to, uint256 amount, bytes[] calldata signatures) external nonReentrant {
        if (block.timestamp < pausedUntil) revert IsPaused(pausedUntil);
        if (released[id]) revert AlreadyReleased(id);
        _requirePower(releaseDigest(id, to, amount), signatures);
        released[id] = true;
        _refill();
        if (amount > _room) revert LimitReached(_room);
        _room -= amount;
        emit Released(id, to, amount);
        _payOut(id, to, amount);
    }

    function _payOut(uint256 id, address to, uint256 amount) internal virtual;
}
