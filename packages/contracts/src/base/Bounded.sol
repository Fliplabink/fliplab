// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title Bounded
/// @notice Range check used by every governable parameter.
abstract contract Bounded {
    error ParamOutOfBounds(bytes32 name, uint256 value, uint256 min, uint256 max);

    function _bound(bytes32 name, uint256 value, uint256 min, uint256 max) internal pure {
        if (value < min || value > max) revert ParamOutOfBounds(name, value, min, max);
    }
}
