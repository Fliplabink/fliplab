// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title SigCheck
/// @notice ECDSA first, then ERC-1271. Key-holding accounts that also carry delegated code (EIP-7702)
/// therefore keep working even when that code has no ERC-1271 support.
library SigCheck {
    function isValid(address signer, bytes32 digest, bytes memory signature) internal view returns (bool) {
        if (signer == address(0)) return false;
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == signer) return true;
        return signer.code.length != 0 && SignatureChecker.isValidERC1271SignatureNow(signer, digest, signature);
    }

    /// @notice ECDSA only. For signatures that must stay valid: a contract can change its ERC-1271 answer at any time.
    function isValidKey(address signer, bytes32 digest, bytes memory signature) internal pure returns (bool) {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        return signer != address(0) && err == ECDSA.RecoverError.NoError && recovered == signer;
    }

    /// @notice Whether the account can have a private key: no code, or only an EIP-7702 delegation (0xef0100 || address).
    function isKeyAccount(address account) internal view returns (bool) {
        bytes memory code = account.code;
        return code.length == 0 || (code.length == 23 && bytes3(code) == 0xef0100);
    }
}
