// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

interface IAcceptOwnership {
    function acceptOwnership() external;
}

/// @title Timelock that owns every configurable contract
/// @notice Proposers are the governance multisig. There is no admin account: roles change only through the timelock itself.
/// The delay can never fall below 24 hours, except on the local chain 31337.
contract InferenceGovernor is TimelockController {
    uint256 public constant MIN_DELAY_FLOOR = 24 hours;
    uint256 private constant LOCAL_CHAIN_ID = 31337;

    error DelayBelowFloor(uint256 delay, uint256 floor);

    constructor(uint256 minDelay, address[] memory proposers, address[] memory executors)
        TimelockController(minDelay, proposers, executors, address(0))
    {
        if (minDelay < delayFloor()) revert DelayBelowFloor(minDelay, delayFloor());
    }

    function delayFloor() public view returns (uint256) {
        return block.chainid == LOCAL_CHAIN_ID ? 0 : MIN_DELAY_FLOOR;
    }

    /// @dev `updateDelay` cannot be wrapped (it is external in OpenZeppelin), so the floor is enforced where the delay is read.
    function getMinDelay() public view override returns (uint256) {
        uint256 stored = super.getMinDelay();
        uint256 floor = delayFloor();
        return stored < floor ? floor : stored;
    }

    /// @notice Finishes two-step ownership transfers to this timelock.
    /// @dev Open to anyone: a contract only accepts this call if its current owner already nominated the timelock,
    /// and the fixed, argument-free selector cannot do anything else in this protocol.
    function acceptOwnershipOf(address[] calldata targets) external {
        for (uint256 i; i < targets.length; ++i) {
            IAcceptOwnership(targets[i]).acceptOwnership();
        }
    }
}
