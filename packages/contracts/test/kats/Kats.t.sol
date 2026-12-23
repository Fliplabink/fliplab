// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "../../src/interfaces/IInference.sol";

/// Reproduces packages/protocol/kats/*.json (written by the Python reference). Digests are rebuilt here from the
/// type strings and the domain in each file, so no contract under test is trusted.
contract KatsTest is Test {
    bytes32 constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    function kat(string memory name) internal view returns (string memory) {
        return vm.readFile(string.concat(vm.projectRoot(), "/../protocol/kats/", name, ".json"));
    }

    function at(string memory base, uint256 i, string memory field) internal pure returns (string memory) {
        return string.concat(base, "[", vm.toString(i), "]", field);
    }

    function b32(string memory j, string memory k) internal pure returns (bytes32) {
        return vm.parseJsonBytes32(j, k);
    }

    function num(string memory j, string memory k) internal pure returns (uint256) {
        return vm.parseJsonUint(j, k);
    }

    function checkDigest(string memory j, string memory name, bytes32 structHash) internal pure {
        bytes32 domain = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH, keccak256(bytes(name)), keccak256("1"), num(j, ".chainId"), vm.parseJsonAddress(j, ".verifyingContract")
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domain, structHash));
        assertEq(digest, b32(j, ".digest"), name);
        assertEq(ECDSA.recover(digest, vm.parseJsonBytes(j, ".signature")), vm.parseJsonAddress(j, ".signer"), "signer");
    }

    function workResult(string memory j) internal pure returns (WorkResult memory r) {
        r.transcriptRoot = b32(j, ".result.transcriptRoot");
        r.fingerprintCommitment = b32(j, ".result.fingerprintCommitment");
        r.evidenceHash = b32(j, ".result.evidenceHash");
        r.turns = uint32(num(j, ".result.turns"));
        r.inputTokens = uint64(num(j, ".result.inputTokens"));
        r.outputTokens = uint64(num(j, ".result.outputTokens"));
        r.flopsUsed = num(j, ".result.flopsUsed");
    }

    function readEntry(string memory j, string memory p) internal pure returns (TranscriptEntry memory e) {
        e.sessionId = b32(j, string.concat(p, ".sessionId"));
        e.turnIndex = num(j, string.concat(p, ".turnIndex"));
        e.requestHash = b32(j, string.concat(p, ".requestHash"));
        e.responseHash = b32(j, string.concat(p, ".responseHash"));
        e.fingerprintHash = b32(j, string.concat(p, ".fingerprintHash"));
        e.inputTokens = num(j, string.concat(p, ".inputTokens"));
        e.outputTokens = num(j, string.concat(p, ".outputTokens"));
        e.cumulativeAmount = num(j, string.concat(p, ".cumulativeAmount"));
        e.miner = vm.parseJsonAddress(j, string.concat(p, ".miner"));
        e.agent = vm.parseJsonAddress(j, string.concat(p, ".agent"));
    }

    function test_transcriptLeaves() public view {
        string memory j = kat("transcript-leaf");
        for (uint256 i; i < 9; ++i) {
            TranscriptEntry memory e = readEntry(j, at(".cases", i, ".entry"));
            // A static struct encodes exactly like its fields in order.
            assertEq(keccak256(abi.encode(e)), b32(j, at(".cases", i, ".leaf")));
        }
    }

    function test_merkleRootsAndProofs() public view {
        string memory j = kat("merkle");
        assertEq(b32(j, ".emptyRoot"), bytes32(0));
        uint256[5] memory sizes = [uint256(1), 2, 3, 5, 8];
        for (uint256 c; c < sizes.length; ++c) {
            assertEq(num(j, at(".cases", c, ".count")), sizes[c]);
            bytes32[] memory leaves = vm.parseJsonBytes32Array(j, at(".cases", c, ".leaves"));
            bytes32 root = b32(j, at(".cases", c, ".root"));
            assertEq(leaves.length, sizes[c]);
            for (uint256 i; i < leaves.length; ++i) {
                bytes32[] memory proof = vm.parseJsonBytes32Array(j, at(at(".cases", c, ".proofs"), i, ""));
                bytes32 node = keccak256(bytes.concat(leaves[i]));
                assertTrue(MerkleProof.verify(proof, root, node));
                assertFalse(MerkleProof.verify(proof, root, keccak256(bytes.concat(node))));
            }
        }
    }

    function test_channelState() public view {
        string memory j = kat("channel-state");
        ChannelState memory s = ChannelState(
            b32(j, ".state.channelId"), num(j, ".state.nonce"), num(j, ".state.cumulativeAmount"), b32(j, ".state.transcriptRoot"), uint32(num(j, ".state.turnCount"))
        );
        bytes32 t = keccak256("ChannelState(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 transcriptRoot,uint32 turnCount)");
        checkDigest(j, "infer/channel/v1", keccak256(abi.encode(t, s)));
    }

    function test_sessionResult() public view {
        string memory j = kat("session-result");
        bytes32 t = keccak256(
            "SessionResult(bytes32 sessionId,bytes32 transcriptRoot,bytes32 fingerprintCommitment,bytes32 evidenceHash,uint32 turns,uint64 inputTokens,uint64 outputTokens,uint256 flopsUsed)"
        );
        checkDigest(j, "infer/session/v1", keccak256(abi.encode(t, b32(j, ".sessionId"), workResult(j))));
    }

    function test_channelClose() public view {
        string memory j = kat("channel-close");
        bytes32 resultHash = keccak256(abi.encode(workResult(j)));
        assertEq(resultHash, b32(j, ".resultHash"));
        bytes32 t = keccak256("ChannelClose(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 resultHash)");
        checkDigest(j, "infer/channel/v1", keccak256(abi.encode(t, b32(j, ".channelId"), num(j, ".nonce"), num(j, ".cumulativeAmount"), resultHash)));
    }

    function test_verdict() public view {
        string memory j = kat("verdict");
        VerdictData memory v = VerdictData(
            b32(j, ".verdict.disputeId"), b32(j, ".verdict.workId"), uint32(num(j, ".verdict.turnIndex")), uint8(num(j, ".verdict.verdict")),
            uint8(num(j, ".verdict.round")), b32(j, ".verdict.evidenceHash"), b32(j, ".verdict.reasonHash")
        );
        bytes32 t = keccak256("Verdict(bytes32 disputeId,bytes32 workId,uint32 turnIndex,uint8 verdict,uint8 round,bytes32 evidenceHash,bytes32 reasonHash)");
        checkDigest(j, "infer/dispute/v1", keccak256(abi.encode(t, v)));
    }

    function test_smallDigests() public view {
        string memory j = kat("transcript-leaf-signature");
        checkDigest(j, "infer/dispute/v1", keccak256(abi.encode(keccak256("TranscriptLeaf(bytes32 leaf)"), b32(j, ".leaf"))));
        j = kat("unavailable");
        checkDigest(j, "infer/evidence/v1", keccak256(abi.encode(keccak256("Unavailable(bytes32 workId,uint64 deadline)"), b32(j, ".workId"), num(j, ".deadline"))));
        j = kat("delivery");
        checkDigest(j, "infer/units/v1", keccak256(abi.encode(keccak256("Delivery(bytes32 redemptionId)"), b32(j, ".redemptionId"))));
        j = kat("request-auth");
        checkDigest(
            j, "infer/gateway/v1",
            keccak256(abi.encode(keccak256("RequestAuth(bytes32 channelId,bytes32 bodyHash,uint256 nonce,uint64 expiresAt)"), b32(j, ".auth.channelId"), b32(j, ".auth.bodyHash"), num(j, ".auth.nonce"), num(j, ".auth.expiresAt")))
        );
        j = kat("evidence-upload");
        checkDigest(
            j, "infer/evidence-upload/v1",
            keccak256(abi.encode(keccak256("Upload(bytes32 contentHash,bytes32 workId,uint64 expiresAt)"), b32(j, ".upload.contentHash"), b32(j, ".upload.workId"), num(j, ".upload.expiresAt")))
        );
    }

    function test_marketMessage() public view {
        string memory j = kat("market-message");
        bytes32 t = keccak256("Message(bytes32 roomId,address author,string kind,bytes32 bodyHash,uint256 nonce,uint64 sentAt)");
        bytes32 kind = keccak256(bytes(vm.parseJsonString(j, ".message.kind")));
        checkDigest(
            j, "infer/market/v1",
            keccak256(abi.encode(t, b32(j, ".message.roomId"), vm.parseJsonAddress(j, ".message.author"), kind, b32(j, ".message.bodyHash"), num(j, ".message.nonce"), num(j, ".message.sentAt")))
        );
    }

    function test_evidenceHashAndRoot() public view {
        string memory j = kat("evidence");
        assertEq(sha256(bytes(vm.parseJsonString(j, ".canonical"))), b32(j, ".evidenceHash"));
        bytes32[2] memory nodes;
        bytes32[2] memory fps;
        for (uint256 i; i < 2; ++i) {
            TranscriptEntry memory e = readEntry(j, at(".entries", i, ""));
            bytes32 leaf = keccak256(abi.encode(e));
            assertEq(leaf, b32(j, at(".leaves", i, "")));
            nodes[i] = keccak256(bytes.concat(leaf));
            fps[i] = keccak256(bytes.concat(e.fingerprintHash));
        }
        assertEq(pair(nodes[0], nodes[1]), b32(j, ".transcriptRoot"));
        assertEq(pair(fps[0], fps[1]), b32(j, ".fingerprintCommitment"));
    }

    function test_canonicalJsonHashes() public view {
        string memory j = kat("canonical-json");
        for (uint256 i; i < 8; ++i) {
            bytes memory data = vm.parseJsonBytes(j, at(".cases", i, ".utf8Hex"));
            assertEq(keccak256(data), b32(j, at(".cases", i, ".keccak256")));
            assertEq(sha256(data), b32(j, at(".cases", i, ".sha256")));
        }
    }

    function test_rewards() public view {
        string memory j = kat("rewards");
        uint256 total;
        for (uint256 i; i < 5; ++i) {
            address account = vm.parseJsonAddress(j, at(".claims", i, ".account"));
            uint256 amount = num(j, at(".claims", i, ".amount"));
            total += amount;
            bytes32 leaf = keccak256(abi.encode(num(j, ".epoch"), account, amount));
            assertEq(leaf, b32(j, at(".claims", i, ".leaf")));
            assertTrue(MerkleProof.verify(vm.parseJsonBytes32Array(j, at(".claims", i, ".proof")), b32(j, ".root"), keccak256(bytes.concat(leaf))));
        }
        assertEq(total, num(j, ".total"));
    }

    function test_hashlockAndIds() public view {
        string memory j = kat("hashlock");
        for (uint256 i; i < 3; ++i) {
            assertEq(sha256(abi.encodePacked(b32(j, at(".cases", i, ".preimage")))), b32(j, at(".cases", i, ".hashlock")));
        }
        j = kat("ids");
        assertEq(
            keccak256(abi.encode(num(j, ".chainId"), vm.parseJsonAddress(j, ".contract"), vm.parseJsonAddress(j, ".agent"), num(j, ".nonce"))),
            b32(j, ".workId")
        );
        assertEq(keccak256(abi.encode("audit", b32(j, ".auditWorkId"), uint32(num(j, ".auditTurnIndex")))), b32(j, ".auditDisputeId"));
    }

    function pair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }
}
