// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title Wired
/// @notice Base for contracts that need peer addresses which only exist after their own deployment.
/// Each child exposes one external `wire(...)` marked `onlyOwner onlyOnce`. Because it runs a single time,
/// governance can never swap in another dispute manager, vault or escrow later.
abstract contract Wired is Ownable2Step {
    bool public wired;

    event WiringCompleted();

    error AlreadyWired();
    error ZeroAddress();
    error Unauthorized(address caller);

    constructor(address owner_) Ownable(owner_) {}

    modifier onlyOnce() {
        if (wired) revert AlreadyWired();
        wired = true;
        _;
        emit WiringCompleted();
    }

    function _nonZero(address a) internal pure returns (address) {
        if (a == address(0)) revert ZeroAddress();
        return a;
    }
}
