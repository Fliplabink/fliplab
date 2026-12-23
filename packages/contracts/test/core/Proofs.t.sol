// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";
import {Hashes} from "@openzeppelin/contracts/utils/cryptography/Hashes.sol";

contract ProofsTest is CoreBase {
    bytes32 constant W = keccak256("work");

    function rec(bytes32 id, WorkResult memory r) internal {
        vm.prank(address(se));
        pr.record(id, r, miner, agent, agent, true, false);
    }

    function test_record() public {
        assertFalse(pr.exists(W));
        assertEq(pr.challengeDeadlineOf(W), 0);
        rec(W, result(3));
        assertTrue(pr.exists(W));
        IProofRegistry.Proof memory p = pr.proofOf(W);
        assertEq(p.result.turns, 3);
        assertEq(p.miner, miner);
        assertEq(p.challengeDeadline, T0 + 7 days);
        assertTrue(p.coSigned);
        assertEq(es.evidenceHashOf(W), keccak256("evidence"));
        vm.prank(gov);
        pr.setParams(ProofRegistry.Params(1 days));
        assertEq(pr.challengeDeadlineOf(W), T0 + 7 days); // fixed at record time
        vm.prank(address(cc));
        vm.expectRevert(ProofRegistry.AlreadyRecorded.selector);
        pr.record(W, result(1), miner, agent, agent, true, true);
    }

    function test_record_reverts() public {
        vm.expectRevert(unauthorized(address(this)));
        pr.record(W, result(1), miner, agent, agent, true, false);
        for (uint256 i; i < 4; ++i) {
            WorkResult memory r = result(1);
            if (i == 0) r.turns = 0;
            if (i == 1) r.transcriptRoot = 0;
            if (i == 2) r.fingerprintCommitment = 0;
            if (i == 3) r.evidenceHash = 0;
            vm.prank(address(se));
            vm.expectRevert(ProofRegistry.BadResult.selector);
            pr.record(W, r, miner, agent, agent, true, false);
        }
    }

    function entry(uint256 i) internal view returns (TranscriptEntry memory) {
        return TranscriptEntry(W, i, keccak256("q"), keccak256("a"), keccak256("f"), 1, 2, 3, miner, agent);
    }

    function node(uint256 i) internal view returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(entry(i)))));
    }

    function test_verifyEntry() public {
        // three leaves, the odd one is promoted
        WorkResult memory r = result(3);
        bytes32 n01 = Hashes.commutativeKeccak256(node(0), node(1));
        r.transcriptRoot = Hashes.commutativeKeccak256(n01, node(2));
        rec(W, r);
        bytes32[] memory p = new bytes32[](1);
        p[0] = n01;
        assertTrue(pr.verifyEntry(W, entry(2), p));
        assertFalse(pr.verifyEntry(keccak256("x"), entry(2), p));
        assertFalse(pr.verifyEntry(W, entry(1), p));
        assertFalse(pr.verifyEntry(W, entry(3), p));
        TranscriptEntry memory e = entry(2);
        e.miner = stranger;
        assertFalse(pr.verifyEntry(W, e, p));
        e = entry(2);
        e.cumulativeAmount++;
        assertFalse(pr.verifyEntry(W, e, p));
        p = new bytes32[](2);
        p[0] = node(1);
        p[1] = node(2);
        assertTrue(pr.verifyEntry(W, entry(0), p));
    }

    function test_anchorBatch() public {
        bytes32[] memory roots = new bytes32[](3);
        for (uint256 i; i < 3; ++i) roots[i] = bytes32(i + 1);
        bytes32 h = Hashes.commutativeKeccak256(
            Hashes.commutativeKeccak256(keccak256(abi.encode(roots[0])), keccak256(abi.encode(roots[1]))), keccak256(abi.encode(roots[2]))
        );
        vm.expectRevert(unauthorized(address(this)));
        pr.anchorBatch(roots, h);
        vm.startPrank(operator);
        vm.expectRevert(ProofRegistry.BadBatch.selector);
        pr.anchorBatch(roots, keccak256("no"));
        vm.expectRevert(ProofRegistry.BadBatch.selector);
        pr.anchorBatch(new bytes32[](0), h);
        vm.expectRevert(ProofRegistry.BadBatch.selector);
        pr.anchorBatch(new bytes32[](257), h);
        vm.expectRevert(ProofRegistry.BadBatch.selector);
        pr.anchorBatch(new bytes32[](2), h);
        pr.anchorBatch(roots, h);
        assertEq(pr.batchAnchoredAt(h), T0);
        vm.expectRevert(ProofRegistry.AlreadyAnchored.selector);
        pr.anchorBatch(roots, h);
    }

    function test_evidence_flow() public {
        vm.expectRevert(unauthorized(address(this)));
        es.commit(W, bytes32("h"), miner);
        rec(W, result(1));
        vm.prank(address(pr));
        vm.expectRevert(EvidenceStore.AlreadyCommitted.selector);
        es.commit(W, bytes32("h"), miner);

        vm.expectRevert(unauthorized(address(this)));
        es.attestAvailable(W);
        vm.startPrank(operator);
        vm.expectRevert(EvidenceStore.UnknownWork.selector);
        es.attestAvailable(keccak256("x"));
        es.attestAvailable(W);
        vm.expectRevert(EvidenceStore.AlreadyAttested.selector);
        es.attestAvailable(W);
        vm.stopPrank();

        bytes[] memory s = new bytes[](1);
        vm.expectRevert(EvidenceStore.NotRequested.selector);
        es.attestUnavailable(W, s);
        vm.expectRevert(unauthorized(address(this)));
        es.request(W);
        vm.startPrank(address(dm));
        vm.expectRevert(EvidenceStore.UnknownWork.selector);
        es.request(keccak256("x"));
        es.request(W);
        vm.stopPrank();
        assertEq(es.deadlineOf(W), T0 + 2 hours);
        s[0] = sign(operatorKey, es.evidenceDigest(W));
        vm.warp(T0 + 2 hours);
        vm.expectRevert(abi.encodeWithSelector(EvidenceStore.DeadlineNotReached.selector, T0 + 2 hours));
        es.attestUnavailable(W, s);
        vm.warp(T0 + 2 hours + 1);
        bytes[] memory bad = new bytes[](1);
        bad[0] = sign(agentKey, es.evidenceDigest(W));
        vm.expectRevert(EvidenceStore.QuorumNotReached.selector);
        es.attestUnavailable(W, bad);
        uint256 snap = vm.snapshotState();
        es.attestUnavailable(W, s);
        assertTrue(es.isUnavailable(W));
        vm.expectRevert(EvidenceStore.AlreadyUnavailable.selector);
        es.attestUnavailable(W, s);
        vm.prank(address(dm));
        es.request(W); // the next dispute starts afresh: an old statement does not decide it
        assertFalse(es.isUnavailable(W));
        assertEq(es.deadlineOf(W), T0 + 4 hours + 1);
        // a second request invalidates statements about the first deadline
        vm.revertToState(snap);
        vm.prank(address(dm));
        es.request(W);
        vm.warp(block.timestamp + 3 hours);
        vm.expectRevert(EvidenceStore.QuorumNotReached.selector);
        es.attestUnavailable(W, s);
    }

    function test_evidence_digest_matches_spec() public view {
        bytes32 dom = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("infer/evidence/v1"), keccak256("1"), block.chainid, address(es)
            )
        );
        bytes32 h = keccak256(abi.encode(keccak256("Unavailable(bytes32 workId,uint64 deadline)"), W, uint64(0)));
        assertEq(es.evidenceDigest(W), keccak256(abi.encodePacked("\x19\x01", dom, h)));
    }
}
