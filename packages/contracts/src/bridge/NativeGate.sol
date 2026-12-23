// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {BridgeBase} from "./BridgeBase.sol";

/// @title Bridge gate on our chain
/// @notice Holds the native coins that stand for tokens not swapped yet. It is part of the first block, funded with a
/// tenth of the token's supply less everything locked before the start, so coins here and tokens there always add up.
/// @dev Block rewards are native coins without a token behind them. `backed` keeps them from leaving at the expense of
/// people who swapped: no more can leave than has come in.
contract NativeGate is BridgeBase {
    struct Exit {
        address from;
        address to;
        uint256 amount;
    }

    Exit[] private _exits;
    mapping(bytes32 digest => mapping(address signer => bytes)) private _signatures;

    /// @notice Coins outside this gate that have tokens in the vault behind them.
    uint256 public backed;
    /// @notice The key a validator uses for the bridge. The operator's own address if none is set.
    mapping(address operator => address key) public bridgeKey;

    event BridgeKeySet(address indexed operator, address indexed key);
    event SignatureShared(bytes32 indexed digest, address indexed signer);

    error NotBacked(uint256 backed);
    error OnlySigner();
    error InGenesis(uint256 id);
    error PaymentFailed();

    /// @notice Locks with a lower number were paid in the first block.
    uint256 public immutable firstOpenId;

    constructor(
        address guardian_,
        uint256 dailyLimit_,
        uint256 minAmount_,
        uint256 genesisCount_,
        uint256 genesisTotal_,
        address[] memory signers_,
        uint256[] memory powers_
    ) EIP712("infer/native-gate/v1", "1") BridgeBase(guardian_, dailyLimit_, minAmount_) {
        firstOpenId = genesisCount_;
        backed = genesisTotal_;
        _setSigners(signers_, powers_);
    }

    /// @notice Sends coins back to Robinhood Chain, where `to` gets ten tokens for each.
    function exit(address to) external payable returns (uint256 id) {
        if (msg.value > dailyLimit) revert AboveLimit(dailyLimit);
        if (msg.value > backed) revert NotBacked(backed);
        backed -= msg.value;
        _exits.push(Exit({from: msg.sender, to: to, amount: msg.value}));
        return _sent(to, msg.value);
    }

    /// @notice Validators publish their signatures here, for both ends. Anyone can collect them and finish a transfer.
    function shareSignature(bytes32 digest, bytes calldata signature) external {
        address signer = ECDSA.recover(digest, signature);
        if (powerOf[signer] == 0) revert OnlySigner();
        if (_signatures[digest][signer].length != 0) return;
        _signatures[digest][signer] = signature;
        emit SignatureShared(digest, signer);
    }

    /// @notice What the present signers have signed for a message, in the order `release` and `setSigners` want.
    function signaturesFor(bytes32 digest) external view returns (bytes[] memory list, uint256 power) {
        (address[] memory all,) = this.signers();
        list = new bytes[](all.length);
        uint256 n;
        for (uint256 i; i < all.length; ++i) {
            bytes memory s = _signatures[digest][all[i]];
            if (s.length == 0) continue;
            list[n++] = s;
            power += powerOf[all[i]];
        }
        assembly ("memory-safe") {
            mstore(list, n)
        }
    }

    function hasShared(bytes32 digest, address signer) external view returns (bool) {
        return _signatures[digest][signer].length != 0;
    }

    /// @notice Exits from `start` on, at most `count`.
    function exits(uint256 start, uint256 count) external view returns (Exit[] memory page) {
        uint256 end = start + count > _exits.length ? _exits.length : start + count;
        if (start >= end) return page;
        page = new Exit[](end - start);
        for (uint256 i; i < page.length; ++i) {
            page[i] = _exits[start + i];
        }
    }

    /// @notice A validator's operator address may name a separate key, so that the operator key can stay offline.
    function setBridgeKey(address key) external {
        bridgeKey[msg.sender] = key;
        emit BridgeKeySet(msg.sender, key);
    }

    function _payOut(uint256 id, address to, uint256 amount) internal override {
        if (id < firstOpenId) revert InGenesis(id);
        backed += amount;
        (bool ok,) = to.call{value: amount, gas: 50_000}("");
        if (!ok) revert PaymentFailed();
    }
}
