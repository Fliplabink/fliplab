// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "../../src/interfaces/IInference.sol";
import {Fixture} from "../integration/Fixture.sol";
import {DisputeManager} from "../../src/DisputeManager.sol";

/// Rules of the review fixes in combination: halt with silence, takeovers in a row, appeals in a row, two frauds, replayed closes.
contract CombinationsTest is Fixture {
    bytes[] none;
    function _now() internal view returns (uint256) { return vm.getBlockTimestamp(); }
    function _halt() internal { vm.prank(multisig); disputes.haltVerdicts(); }
    function _resume() internal { vm.prank(address(governor)); disputes.resumeVerdicts(); }

    // Halt during an unanswered dispute: silence recorded only after resume, and a full window to answer.
    function test_HaltThenSilence() public {
        Work memory w = _settled(agent, miner, FEE, 2);
        vm.prank(agent);
        bytes32 d = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        _halt();
        vm.warp(_now() + 30 days);
        vm.expectRevert(DisputeManager.Halted.selector);
        disputes.resolveTimeout(d);
        _resume();
        disputes.resolveTimeout(d);
        assertEq(uint8(disputes.disputeOf(d).verdict), uint8(Verdict.Fraud));
        vm.warp(_now() + 47 hours);
        _respond(d, w, 0);
        assertFalse(miners.isSuspended(miner));
        assertEq(disputes.pendingFraud(miner), 0);
        // a second silence cannot be recorded
        vm.expectRevert();
        disputes.resolveTimeout(d);
        _resolve(d, Verdict.Fraud);
        assertEq(disputes.pendingFraud(miner), 1);
        // signed fraud: no late answer
        vm.expectRevert();
        this.respondExt(d, w);
    }
    function respondExt(bytes32 d, Work memory w) external { _respond(d, w, 0); }

    // AwaitingVerdict through a long halt does not lapse at the moment of resuming.
    function test_LongHaltDoesNotAcquitByLapse() public {
        Work memory w = _settled(agent, miner, FEE, 2);
        vm.prank(agent);
        bytes32 d = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        _respond(d, w, 0);
        _halt();
        vm.warp(_now() + 60 days);
        vm.expectRevert(DisputeManager.Halted.selector);
        disputes.resolveTimeout(d);
        _resume();
        vm.expectRevert();
        disputes.resolveTimeout(d);
        _resolve(d, Verdict.Fraud);
        vm.warp(_now() + 48 hours);
        uint256 before = token.balanceOf(agent);
        disputes.execute(d);
        assertEq(token.balanceOf(agent) - before, FEE);
    }

    // The buyer takes over a stranger's dispute with a silent verdict: suspension counters stay right, and the audit then takes over.
    function test_TakeoverChainKeepsCounters() public {
        Work memory w = _settled(agent, miner, FEE, 3);
        vm.startPrank(stranger);
        token.approve(address(disputes), type(uint256).max);
        bytes32 s1 = disputes.openDispute(w.id, 1, Claim.WrongModel, 100e18);
        vm.stopPrank();
        vm.warp(_now() + 2 hours + 1);
        disputes.resolveTimeout(s1);
        assertTrue(miners.isSuspended(miner));
        vm.prank(agent);
        bytes32 b1 = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        assertEq(disputes.pendingFraud(miner), 0);
        assertEq(miners.openDisputesOf(miner), 1);
        assertEq(disputes.totalBonds(), 0);
        vm.warp(_now() + 2 hours + 1);
        disputes.resolveTimeout(b1);
        _audit(w.id, 2, false); // converts the silent dispute
        assertEq(uint8(disputes.disputeOf(b1).claim), uint8(Claim.FailedAudit));
        assertEq(disputes.disputeOf(b1).turnIndex, 2);
        vm.prank(agent);
        vm.expectRevert();
        disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        vm.expectRevert(); // the answer must be about the audited turn now
        this.respondExt(b1, w);
        _respond(b1, w, 2);
        assertEq(disputes.pendingFraud(miner), 0);
        _resolve(b1, Verdict.Fraud);
        vm.warp(_now() + 48 hours);
        disputes.execute(b1);
        assertEq(disputes.pendingFraud(miner), 0);
        assertEq(miners.openDisputesOf(miner), 0);
        assertEq(miners.stakeOf(miner), 0);
        assertEq(disputes.totalBonds(), 0);
        assertEq(token.balanceOf(address(disputes)), 0);
    }

    // Acquittal sent back, convicted, acquitted for good; nothing can revive it.
    function test_SendBackOnlyOnce() public {
        Work memory w = _settled(agent, miner, FEE, 2);
        vm.prank(agent);
        bytes32 d = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        _respond(d, w, 0);
        _resolve(d, Verdict.Frivolous);
        vm.startPrank(multisig);
        disputes.overturn(d, Verdict.None, keccak256("e"), "again", none);
        vm.stopPrank();
        _resolve(d, Verdict.Fraud);
        assertTrue(miners.isSuspended(miner));
        vm.startPrank(multisig);
        vm.expectRevert();
        disputes.overturn(d, Verdict.None, keccak256("e"), "x", none);
        disputes.overturn(d, Verdict.Frivolous, keccak256("e"), "innocent", none);
        vm.expectRevert();
        disputes.overturn(d, Verdict.None, keccak256("e"), "x", none);
        vm.expectRevert();
        disputes.overturn(d, Verdict.Fraud, keccak256("e"), "x", none);
        vm.stopPrank();
        vm.warp(_now() + 48 hours);
        disputes.execute(d);
        assertEq(miners.stakeOf(miner), STAKE);
        assertFalse(miners.isSuspended(miner));
        assertEq(disputes.pendingFraud(miner), 0);
    }

    // Two works of one miner, both convicted: the second slash finds no stake and the books still close.
    function test_SecondFraudOnEmptyStake() public {
        Work memory a = _settled(agent, miner, FEE, 2);
        Work memory b = _settled(agent, miner, FEE, 2);
        vm.startPrank(agent);
        bytes32 d1 = disputes.openDispute(a.id, 0, Claim.WrongModel, 0);
        bytes32 d2 = disputes.openDispute(b.id, 0, Claim.WrongModel, 0);
        vm.stopPrank();
        _respond(d1, a, 0); _respond(d2, b, 0);
        _resolve(d1, Verdict.Fraud); _resolve(d2, Verdict.Fraud);
        assertEq(disputes.pendingFraud(miner), 2);
        vm.warp(_now() + 48 hours);
        uint256 t0 = token.balanceOf(agent);
        disputes.execute(d1); disputes.execute(d2);
        assertEq(token.balanceOf(agent) - t0, FEE + (FEE * 8500) / 10_000);
        assertEq(disputes.pendingFraud(miner), 0);
        assertEq(miners.openDisputesOf(miner), 0);
        assertEq(miners.lockedExposureOf(miner), 0);
        assertEq(miners.activeWorkOf(miner), 0);
        assertEq(token.balanceOf(address(disputes)), 0);
    }

    // A settled or refunded channel stays closed whatever is replayed.
    function test_ChannelReplay() public {
        Work memory w = _channelWork(agent, miner, 100e18, 40e18, 2);
        ChannelState memory st = _state(w, 1, 40e18);
        bytes memory aSig = _sign(agentKey, channels.stateDigest(st));
        bytes memory mSig = _sign(minerKey, channels.closeDigest(w.id, 1, 40e18, w.result));
        vm.expectRevert();
        channels.closeCooperative(st, w.result, aSig, mSig);
        vm.prank(miner);
        vm.expectRevert();
        channels.challengeClose(st, w.result, aSig);
        vm.prank(miner);
        vm.expectRevert();
        channels.releaseByMiner(w.id);
    }
}
