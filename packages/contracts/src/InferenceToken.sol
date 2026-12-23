// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title InferenceToken
/// @notice Fixed-supply ERC-20 with EIP-2612 permits. The whole supply is created in the constructor;
/// there is no later mint, no burn, no pause, no blocklist and no owner.
contract InferenceToken is ERC20, ERC20Permit {
    error BadAllocation();

    constructor(string memory name_, string memory symbol_, address[] memory recipients, uint256[] memory amounts)
        ERC20(name_, symbol_)
        ERC20Permit(name_)
    {
        if (recipients.length == 0 || recipients.length != amounts.length) revert BadAllocation();
        for (uint256 i; i < recipients.length; ++i) {
            if (amounts[i] == 0) revert BadAllocation();
            _mint(recipients[i], amounts[i]);
        }
    }
}
