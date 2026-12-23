// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "../../src/interfaces/IInference.sol";
import {Fixture} from "../integration/Fixture.sol";
import {ComputeChannel} from "../../src/ComputeChannel.sol";
import {DisputeManager} from "../../src/DisputeManager.sol";
import {EarningsVault} from "../../src/EarningsVault.sol";
import {SessionEscrow} from "../../src/SessionEscrow.sol";
import {VerifierRegistry} from "../../src/VerifierRegistry.sol";

/// Findings of the trust review (docs/security-review.md, T-1 to T-17). Each test replays the attack and asserts that it fails.
/// T-2, T-4, T-5 and T-8 are the same defects as M-1, M-3, M-2 and M-4 and are tested in Money.t.sol, with additions here.
/// T-15 is about the deployment script: script/Verify.s.sol, test/regression/Verify.t.sol.
contract TrustRegressionTest is Fixture {
    bytes[] none;

    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    // T-1: the buyer never sends the prompt, and every timeout costs the miner a share of its whole stake.

    function _withheld(uint256 n) internal returns (bytes32[] memory ids) {
        SessionRequest memory r = _request(agent, 1);
        ids = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            r.requestCommitment = keccak256(abi.encode("never sent", i));
            vm.prank(agent);
            ids[i] = sessions.postRequest(r);
            vm.prank(miner);
            sessions.accept(ids[i]);
        }
    }

    function test_T1_WithheldPromptsCostAtMostTheFee() public {
        bytes32[] memory ids = _withheld(20);
        vm.warp(_now() + 1 days);
        for (uint256 i; i < ids.length; ++i) {
            sessions.timeout(ids[i]);
        }
        assertEq(STAKE - miners.stakeOf(miner), 20); // 20 base units: one fee each
    }

    function test_T1_MinerHandsTheSessionBackForFree() public {
        uint256 before = token.balanceOf(agent);
        bytes32 id = _withheld(1)[0];
        vm.expectRevert();
        sessions.releaseByMiner(id); // the miner only
        vm.prank(miner);
        sessions.releaseByMiner(id);
        assertEq(token.balanceOf(agent), before);
        assertEq(miners.stakeOf(miner), STAKE);
        assertEq(miners.lockedExposureOf(miner), 0);
        vm.warp(_now() + 1 days);
        vm.expectRevert();
        sessions.timeout(id);
    }

    // T-2: a dispute against oneself keeps the audit away until the window is over.

    function test_T2_SelfDisputeDoesNotStopTheAudit() public {
        Work memory w = _settled(agent, miner, FEE, 2);
        vm.prank(stranger);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        vm.prank(stranger);
        disputes.startBisection(id);
        vm.prank(miner);
        disputes.bisect(id, bytes32(uint256(1)));
        _audit(w.id, 1, false);
        bytes32 d = disputes.activeDisputeOf(w.id);
        assertTrue(d != id);
        vm.warp(_now() + 2 hours + 1);
        disputes.resolveTimeout(d);
        vm.warp(_now() + 48 hours);
        disputes.execute(d);
        assertEq(miners.stakeOf(miner), 0);
    }

    /// The miner lets its own dispute time out to wait for a mild end: the audit takes that clock over.
    function test_T2_AuditTakesOverASilentDispute() public {
        Work memory w = _settled(agent, miner, FEE, 2);
        vm.prank(stranger);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        vm.warp(_now() + 2 hours + 1);
        disputes.resolveTimeout(id);
        _audit(w.id, 1, false);
        IDisputeManager.Dispute memory d = disputes.disputeOf(id);
        assertEq(uint8(d.claim), uint8(Claim.FailedAudit));
        assertEq(d.turnIndex, 1);
        _respond(id, w, 1);
        _resolve(id, Verdict.Fraud);
        assertTrue(miners.isSuspended(miner));
    }

    // T-3: the appeal authority alone turns an acquittal into a conviction.

    function test_T3_AppealAuthorityNeverConvicts() public {
        Work memory w = _settled(agent, miner, FEE, 4);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.BadTranscript, 0);
        _respond(id, w, 0);
        _resolve(id, Verdict.Frivolous);
        address[2] memory who = [multisig, address(governor)];
        for (uint256 i; i < 2; ++i) {
            vm.prank(who[i]);
            vm.expectRevert(DisputeManager.BadVerdict.selector);
            disputes.overturn(id, Verdict.Fraud, bytes32(uint256(1)), "x", none);
        }
        vm.prank(multisig);
        disputes.overturn(id, Verdict.None, bytes32(uint256(1)), "look again", none); // the most it can do
        vm.warp(_now() + 48 hours);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.WrongStatus.selector, DisputeStatus.AwaitingVerdict));
        disputes.execute(id);
        assertEq(miners.stakeOf(miner), STAKE);
    }

    // T-6: one hour offline loses the payment of a whole channel.

    function test_T6_OneHourOutageKeepsTheChannelPayment() public {
        bytes32 c = _openChannel(agent, miner, FEE);
        Work memory w = _transcript(c, miner, agent, 1, FEE);
        ChannelState memory st = _state(w, 1, FEE);
        bytes memory sig = _sign(agentKey, channels.stateDigest(st));
        uint256 before = token.balanceOf(agent);
        vm.prank(agent);
        channels.closeByAgent(c);
        vm.warp(_now() + 1 hours + 1);
        vm.expectRevert();
        channels.finalizeClose(c);
        vm.warp(_now() + 23 hours + 1); // even past the period, while nobody has finalized
        vm.prank(miner);
        channels.challengeClose(st, w.result, sig);
        channels.finalizeClose(c);
        assertEq(token.balanceOf(agent), before);
        ComputeChannel.Params memory p = channels.getParams();
        p.challengePeriod = 1 hours;
        vm.prank(address(governor));
        vm.expectRevert(); // and it cannot be set back to one hour
        channels.setParams(p);
    }

    // T-7: a late answer is refused although nobody has ruled, and the whole stake goes.

    function test_T7_LateAnswerCounts() public {
        Work memory w = _settled(agent, miner, FEE, 1);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        vm.warp(_now() + 2 hours + 1);
        uint256 snap = vm.snapshotState();
        _respond(id, w, 0); // before the timeout is recorded
        assertEq(uint8(disputes.disputeOf(id).status), uint8(DisputeStatus.AwaitingVerdict));
        vm.revertToState(snap);
        disputes.resolveTimeout(id);
        assertTrue(miners.isSuspended(miner));
        vm.warp(_now() + 48 hours - 1); // and until the end of the appeal window after it
        _respond(id, w, 0);
        assertFalse(miners.isSuspended(miner));
        _resolve(id, Verdict.Frivolous);
        vm.warp(_now() + 48 hours);
        disputes.execute(id);
        assertEq(miners.stakeOf(miner), STAKE);
    }

    function test_T7_SignedFraudIsNotUndoneByALateAnswer() public {
        Work memory w = _settled(agent, miner, FEE, 1);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        _respond(id, w, 0);
        _resolve(id, Verdict.Fraud);
        bytes32 leaf = keccak256(abi.encode(w.entries[0]));
        bytes memory sig = _sign(minerKey, disputes.leafDigest(leaf));
        bytes32[] memory proof = _proof(w.leaves, 0);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.WrongStatus.selector, DisputeStatus.VerdictPending));
        disputes.respond(id, w.entries[0], proof, sig);
    }

    function test_T7_LateResultCountsUntilTheTimeout() public {
        vm.prank(agent);
        bytes32 id = sessions.postRequest(_request(agent, FEE));
        vm.prank(miner);
        sessions.accept(id);
        vm.warp(_now() + 1 days);
        Work memory w = _transcript(id, miner, agent, 1, FEE);
        bytes memory sig = _sign(minerKey, sessions.resultDigest(id, w.result));
        vm.prank(miner);
        sessions.submitResult(id, w.result, "", sig);
        vm.expectRevert();
        sessions.timeout(id);
        assertEq(miners.stakeOf(miner), STAKE);
    }

    // T-9: a leaked operator key slashes miners before governance can replace it.

    function test_T9_HaltStopsALeakedOperatorKeyAtOnce() public {
        Work memory w = _settled(agent, miner, FEE, 2);
        _audit(w.id, 0, false);
        bytes32 id = disputes.activeDisputeOf(w.id);
        _respond(id, w, 0);
        _resolve(id, Verdict.Fraud);
        vm.expectRevert();
        disputes.haltVerdicts();
        vm.warp(_now() + 47 hours);
        vm.prank(multisig);
        disputes.haltVerdicts(); // no timelock
        // Nothing new is accepted.
        bytes[] memory sigs = _sigs(operatorKey, _auditDigest(w.id, 1, Verdict.Fraud, 2, "audit"));
        vm.expectRevert(DisputeManager.Halted.selector);
        disputes.reportAudit(w.id, 1, false, keccak256("report"), "audit", sigs);
        _govern(address(verifiers), abi.encodeCall(verifiers.setOperatorVerifier, (makeAddr("newOperator"))));
        vm.expectRevert(DisputeManager.Halted.selector);
        disputes.execute(id);
        // Only the timelock lifts it, and the miner gets a whole appeal window afterwards.
        vm.prank(multisig);
        vm.expectRevert();
        disputes.resumeVerdicts();
        vm.prank(address(governor));
        disputes.resumeVerdicts();
        uint64 at = uint64(_now() + 48 hours);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.DeadlineNotReached.selector, at));
        disputes.execute(id);
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = id;
        vm.prank(multisig);
        disputes.acquitMany(ids, keccak256("leak"), "The operator key had leaked");
        vm.warp(at);
        disputes.execute(id);
        assertEq(miners.stakeOf(miner), STAKE);
        assertFalse(miners.isSuspended(miner));
    }

    // T-10: the answer to a long turn does not fit into a transaction.

    function test_T10_AnswerSizeDoesNotDependOnTheTurn() public {
        Work memory w = _settled(agent, miner, FEE, 64);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 63, Claim.BadFingerprint, 0);
        bytes memory data = abi.encodeCall(
            disputes.respond,
            (id, w.entries[63], _proof(w.leaves, 63), _sign(minerKey, disputes.leafDigest(keccak256(abi.encode(w.entries[63])))))
        );
        assertLt(data.length, 1_000);
        (bool ok,) = address(disputes).call(data);
        assertTrue(ok);
    }

    // T-11: "evidence unavailable" outlives an acquittal and convicts in the next dispute without a new check.

    function test_T11_UnavailabilityEndsWithItsDispute() public {
        Work memory w = _settled(agent, miner, FEE, 1);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        _respond(id, w, 0);
        vm.warp(_now() + 2 hours + 1);
        bytes[] memory old = _sigs(operatorKey, evidence.evidenceDigest(w.id));
        evidence.attestUnavailable(w.id, old);
        _resolve(id, Verdict.Frivolous);
        vm.warp(_now() + 48 hours);
        disputes.execute(id);
        vm.startPrank(stranger);
        bytes32 id2 = disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        vm.expectRevert(DisputeManager.EvidenceNotUnavailable.selector);
        disputes.resolveUnavailable(id2);
        vm.stopPrank();
        vm.warp(_now() + 2 hours + 1);
        vm.expectRevert(); // the old statement names the old deadline
        evidence.attestUnavailable(w.id, old);
    }

    // T-12: the miner's close signature fits a cheaper state.

    function test_T12_CloseSignatureNamesTheAmount() public {
        bytes32 c = _openChannel(agent, miner, FEE);
        Work memory w = _transcript(c, miner, agent, 2, FEE);
        ChannelState memory real = _state(w, 2, FEE);
        ChannelState memory cheap = _state(w, 2, 1);
        bytes memory minerSig = _sign(minerKey, channels.closeDigest(c, 2, FEE, w.result));
        bytes memory cheapSig = _sign(agentKey, channels.stateDigest(cheap));
        bytes memory realSig = _sign(agentKey, channels.stateDigest(real));
        vm.prank(agent);
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        channels.closeCooperative(cheap, w.result, cheapSig, minerSig);
        uint256 before = token.balanceOf(agent);
        vm.prank(stranger); // both signed the same amount, so it settles at once for anybody
        channels.closeCooperative(real, w.result, realSig, minerSig);
        assertTrue(proofs.exists(c));
        assertEq(token.balanceOf(agent), before);
    }

    // T-13: with three verifiers an appeal needs all three, so two of them convict for good.

    function test_T13_AppealAuthorityCanAcquitInTheQuorumPhase() public {
        address v1 = _newVerifier("v1");
        address v2 = _newVerifier("v2");
        _newVerifier("v3");
        Work memory w = _settled(agent, miner, FEE, 1);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        _respond(id, w, 0);
        bytes32 digest = disputes.verdictDigest(_verdict(id, Verdict.Fraud, 0, "checked"));
        bytes[] memory s = new bytes[](2);
        s[0] = _sign(keyOf[v1], digest);
        s[1] = _sign(keyOf[v2], digest);
        disputes.resolve(id, Verdict.Fraud, keccak256("report"), "checked", s);
        vm.prank(multisig);
        disputes.overturn(id, Verdict.Frivolous, keccak256("report"), "The verifiers ran the wrong build", none);
        vm.warp(_now() + 48 hours);
        disputes.execute(id);
        assertEq(miners.stakeOf(miner), STAKE);
    }

    // T-14: a bounty raised after the verdict turns an old dispute into a transfer of stake.

    function test_T14_BountyIsFixedCappedAndNotPaidOnOperatorVerdicts() public {
        Work memory w = _settled(agent, miner, FEE, 1);
        uint256 before = token.balanceOf(stranger);
        vm.prank(stranger);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        _respond(id, w, 0);
        _resolve(id, Verdict.Fraud);
        DisputeManager.Params memory p = disputes.getParams();
        p.challengerBountyBps = 1_001;
        vm.startPrank(address(governor));
        vm.expectRevert();
        disputes.setParams(p);
        p.challengerBountyBps = 1_000;
        disputes.setParams(p);
        vm.stopPrank();
        vm.warp(_now() + 48 hours);
        disputes.execute(id);
        assertEq(token.balanceOf(stranger), before); // its bond and nothing more
    }

    // T-16: a new fee split applies to work that both sides priced under the old one.

    function test_T16_RunningWorkKeepsItsSplit() public {
        bytes32 c = _openChannel(agent, miner, FEE);
        vm.prank(agent);
        bytes32 posted = sessions.postRequest(_request(agent, FEE));
        vm.prank(miner);
        sessions.accept(posted);
        vm.prank(address(governor));
        earnings.setParams(EarningsVault.Params(7_000, 1_500, 1_500));

        Work memory w = _transcript(c, miner, agent, 1, FEE);
        ChannelState memory st = _state(w, 1, FEE);
        bytes memory a = _sign(agentKey, channels.stateDigest(st));
        bytes memory m = _sign(minerKey, channels.closeDigest(c, 1, FEE, w.result));
        channels.closeCooperative(st, w.result, a, m);
        (,,, uint256 held,,,,) = earnings.earningOf(c);
        assertEq(held, FEE * 85 / 100);

        w = _transcript(posted, miner, agent, 1, FEE);
        m = _sign(minerKey, sessions.resultDigest(posted, w.result));
        vm.prank(miner);
        sessions.submitResult(posted, w.result, "", m);
        vm.prank(agent);
        sessions.confirm(posted);
        (,,, held,,,,) = earnings.earningOf(posted);
        assertEq(held, FEE * 85 / 100);
        (,,, held,,,,) = earnings.earningOf(_settled(agent, miner, FEE, 1).id);
        assertEq(held, FEE * 70 / 100); // new work
    }

    // T-17: an unapproved account reserves the signing key of a future verifier.

    function test_T17_OnlyApprovedVerifiersCanClaimAKey() public {
        _fund(stranger, 25_000e18);
        vm.startPrank(stranger);
        vm.expectRevert(VerifierRegistry.NotApproved.selector);
        verifiers.register(makeAddr("victimKey"), 25_000e18);
        vm.expectRevert(VerifierRegistry.NotRegistered.selector);
        verifiers.rotateSigningKey(makeAddr("victimKey"));
        vm.stopPrank();
    }
}
