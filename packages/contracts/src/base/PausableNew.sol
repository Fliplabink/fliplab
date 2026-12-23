// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Wired} from "./Wired.sol";

/// @title PausableNew
/// @notice Emergency stop for NEW work only. Refunds, closes, settlements and withdrawals never use this modifier.
/// The guardian can only stop; restarting needs the owner (governance).
abstract contract PausableNew is Wired {
    address public guardian;
    bool public newPaused;

    event GuardianSet(address indexed guardian);
    event NewWorkPaused(address indexed by);
    event NewWorkUnpaused(address indexed by);

    error NewWorkIsPaused();

    constructor(address guardian_) {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    modifier whenNewAllowed() {
        if (newPaused) revert NewWorkIsPaused();
        _;
    }

    /// @param guardian_ address(0) removes the guardian; the owner can still pause.
    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function pauseNew() external {
        if (msg.sender != guardian && msg.sender != owner()) revert Unauthorized(msg.sender);
        newPaused = true;
        emit NewWorkPaused(msg.sender);
    }

    function unpauseNew() external onlyOwner {
        newPaused = false;
        emit NewWorkUnpaused(msg.sender);
    }
}
