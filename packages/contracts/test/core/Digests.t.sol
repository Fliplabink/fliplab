// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";

/// Rebuilds each EIP-712 digest from the wording of SPEC section 4.
contract DigestsTest is CoreBase {
    function typed(string memory name, address c, bytes32 h) internal view returns (bytes32) {
        bytes32 dom = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)), keccak256("1"), block.chainid, c
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", dom, h));
    }

    function test_session_result() public view {
        WorkResult memory r = result(3);
        bytes32 t = keccak256(
            "SessionResult(bytes32 sessionId,bytes32 transcriptRoot,bytes32 fingerprintCommitment,bytes32 evidenceHash,uint32 turns,uint64 inputTokens,uint64 outputTokens,uint256 flopsUsed)"
        );
        bytes32 id = keccak256("s");
        assertEq(se.resultDigest(id, r), typed("infer/session/v1", address(se), keccak256(abi.encode(t, id, r))));
    }

    function test_channel_state_and_close() public view {
        bytes32 id = keccak256("c");
        ChannelState memory s = state(id, 4, 5, 6);
        bytes32 t = keccak256("ChannelState(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 transcriptRoot,uint32 turnCount)");
        assertEq(cc.stateDigest(s), typed("infer/channel/v1", address(cc), keccak256(abi.encode(t, s))));
        t = keccak256("ChannelClose(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 resultHash)");
        assertEq(
            cc.closeDigest(id, 4, 5, result(6)),
            typed("infer/channel/v1", address(cc), keccak256(abi.encode(t, id, uint256(4), uint256(5), keccak256(abi.encode(result(6))))))
        );
    }
}
