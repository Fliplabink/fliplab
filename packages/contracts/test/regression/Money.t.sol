// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "../../src/interfaces/IInference.sol";
import {Fixture} from "../integration/Fixture.sol";
import {AuditPool} from "../../src/AuditPool.sol";
import {ComputeChannel} from "../../src/ComputeChannel.sol";
import {ComputeUnits} from "../../src/ComputeUnits.sol";
import {DisputeManager} from "../../src/DisputeManager.sol";
import {VerifierRegistry} from "../../src/VerifierRegistry.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// A buyer contract that can take back its approval of signatures.
contract FlipWallet {
    address immutable owner = msg.sender;
    bool off;

    function set(bool x) external {
        require(msg.sender == owner);
        off = x;
    }

    function approve(IERC20 t, address spender) external {
        t.approve(spender, type(uint256).max);
    }

    function isValidSignature(bytes32 h, bytes calldata s) external view returns (bytes4) {
        return !off && ECDSA.recover(h, s) == owner ? bytes4(0x1626ba7e) : bytes4(0);
    }
}

/// Findings of the money-flow review (docs/security-review.md, M-1 to M-8). Each test replays the attack and asserts that it fails.
contract MoneyRegressionTest is Fixture {
    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    /// Unsigned by the buyer: the miner alone claims an absurd number of turns, which used to stretch the bisection.
    function _cheat(uint32 turns) internal returns (Work memory w) {
        vm.prank(agent);
        bytes32 id = sessions.postRequest(_request(agent, FEE));
        vm.prank(miner);
        sessions.accept(id);
        w = _transcript(id, miner, agent, 1, FEE);
        w.result.turns = turns;
        bytes memory sig = _sign(minerKey, sessions.resultDigest(id, w.result));
        vm.prank(miner);
        sessions.submitResult(id, w.result, "", sig);
    }

    function _accompliceBisects(Work memory w) internal returns (bytes32 d) {
        vm.prank(stranger);
        d = disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        vm.prank(stranger);
        disputes.startBisection(d);
        vm.prank(miner);
        disputes.bisect(d, bytes32(uint256(1)));
    }

    // M-1: an accomplice holds the only dispute slot of a work until its challenge window is over.

    function test_M1_BuyerReplacesTheAccomplice() public {
        Work memory w = _cheat(type(uint32).max);
        bytes32 d = _accompliceBisects(w);
        uint256 before = token.balanceOf(stranger);
        vm.prank(agent);
        bytes32 mine = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        assertEq(disputes.activeDisputeOf(w.id), mine);
        assertEq(uint8(disputes.disputeOf(d).verdict), uint8(Verdict.None));
        assertEq(token.balanceOf(stranger) - before, 100e18); // an honest third party loses nothing
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.DisputeAlreadyActive.selector, mine));
        disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        vm.warp(_now() + 2 hours + 1);
        disputes.resolveTimeout(mine);
        vm.warp(_now() + 48 hours);
        disputes.execute(mine);
        assertEq(miners.stakeOf(miner), 0);
    }

    function test_M1_FailedAuditReplacesTheAccomplice() public {
        Work memory w = _cheat(type(uint32).max);
        _accompliceBisects(w);
        _audit(w.id, 0, false);
        IDisputeManager.Dispute memory d = disputes.disputeOf(disputes.activeDisputeOf(w.id));
        assertEq(uint8(d.claim), uint8(Claim.FailedAudit));
        assertEq(d.challenger, address(auditPool));
        vm.prank(agent);
        vm.expectRevert();
        disputes.openDispute(w.id, 0, Claim.WrongModel, 0); // and nobody replaces the audit
    }

    function test_M1_QuorumRulesDuringBisection() public {
        Work memory w = _settled(agent, miner, FEE, 2);
        bytes32 d = _accompliceBisects(w);
        _resolve(d, Verdict.Fraud);
        assertTrue(miners.isSuspended(miner));
        vm.prank(agent); // a signed fraud verdict cannot be replaced
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.DisputeAlreadyActive.selector, d));
        disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        vm.warp(_now() + 48 hours);
        disputes.execute(d);
        assertEq(miners.stakeOf(miner), 0);
    }

    function test_M1_SilentChallengerDoesNotAcquit_AndCyclesCost() public {
        Work memory w = _settled(agent, miner, FEE, 2);
        bytes32 d = _accompliceBisects(w);
        vm.warp(_now() + 2 hours + 1);
        disputes.resolveTimeout(d);
        assertEq(uint8(disputes.disputeOf(d).status), uint8(DisputeStatus.AwaitingVerdict));
        uint256 pair = token.balanceOf(stranger) + token.balanceOf(miner);
        uint256 pool = token.balanceOf(address(auditPool));
        _resolve(d, Verdict.Frivolous);
        vm.warp(_now() + 48 hours);
        disputes.execute(d);
        assertEq(token.balanceOf(stranger) + token.balanceOf(miner), pair); // the bond of 100 is gone for both
        assertEq(token.balanceOf(address(auditPool)) - pool, 100e18);
    }

    // M-2 and M-3: prepaid units.

    function _units() internal returns (uint256 id, bytes32 r) {
        _fund(miner, 1_000e18);
        vm.prank(miner);
        id = units.createReservation(MODEL, 1e15, uint64(_now()), uint64(_now() + 1 days), 100e18, 50e18, 10);
        vm.startPrank(agent);
        units.buy(id, 10);
        r = units.redeem(id, 10, keccak256("prompt"));
        vm.stopPrank();
    }

    /// The buyer signed one base unit for one tiny turn, the miner writes 1e30 FLOPs next to it.
    function test_M2_InventedFlopsOnAChannelProveNothing() public {
        bytes32 ch = _openChannel(agent, miner, 1e18);
        (, bytes32 r) = _units();
        Work memory w = _transcript(ch, miner, agent, 1, 1);
        ChannelState memory s = _state(w, 1, 1);
        w.result.flopsUsed = 1e30;
        bytes memory agentSig = _sign(agentKey, channels.stateDigest(s));
        bytes memory minerSig = _sign(minerKey, channels.closeDigest(ch, 1, 1, w.result));
        vm.startPrank(miner);
        channels.closeCooperative(s, w.result, agentSig, minerSig);
        vm.expectRevert(ComputeUnits.WrongWork.selector);
        units.proveDelivery(r, ch);
        vm.stopPrank();
    }

    function _unitSession(bytes32 commitment, uint256 flops, uint256 used) internal returns (Work memory w) {
        SessionRequest memory q = _request(agent, 1e18);
        q.requestCommitment = commitment;
        q.flops = flops;
        vm.prank(agent);
        bytes32 id = sessions.postRequest(q);
        vm.prank(miner);
        sessions.accept(id);
        w = _transcript(id, miner, agent, 10, 1e18);
        w.result.flopsUsed = used;
        bytes memory sig = _sign(minerKey, sessions.resultDigest(id, w.result));
        vm.prank(miner);
        sessions.submitResult(id, w.result, "", sig); // the holder signs nothing
    }

    /// A false count is not refused on the spot, but the money waits for the challenge window and a dispute takes it all.
    function test_M2_FalseSessionCountLosesPriceBondAndStake() public {
        (, bytes32 r) = _units();
        Work memory w = _unitSession(keccak256("prompt"), 1e16, 1e30);
        vm.prank(miner);
        units.proveDelivery(r, w.id);
        uint64 deadline = proofs.challengeDeadlineOf(w.id);
        vm.expectRevert(abi.encodeWithSelector(ComputeUnits.StillChallengeable.selector, deadline));
        units.settleDelivery(r);
        vm.prank(agent);
        bytes32 d = disputes.openDispute(w.id, 0, Claim.BadTranscript, 0);
        _respond(d, w, 0);
        vm.warp(deadline + 1);
        vm.expectRevert(abi.encodeWithSelector(ComputeUnits.DisputeOpen.selector, d));
        units.settleDelivery(r);
        _resolve(d, Verdict.Fraud);
        vm.warp(_now() + 48 hours);
        disputes.execute(d);
        uint256 before = token.balanceOf(agent);
        units.settleDelivery(r);
        assertEq(token.balanceOf(agent) - before, 1_500e18);
        assertEq(miners.stakeOf(miner), 0);
    }

    /// Served in full, the holder co-signs nothing: it used to take price and bond, now the miner is paid.
    function test_M3_SilentHolderPaysForWhatItGot() public {
        (, bytes32 r) = _units();
        Work memory w = _unitSession(keccak256("prompt"), 1e16, 1e16);
        vm.prank(miner);
        units.proveDelivery(r, w.id);
        vm.expectRevert(ComputeUnits.NotOpen.selector);
        units.claimRefund(r);
        vm.warp(proofs.challengeDeadlineOf(w.id) + 1);
        uint256 before = token.balanceOf(miner);
        units.settleDelivery(r);
        assertEq(token.balanceOf(miner) - before, 1_500e18);
    }

    /// The holder redeems and never sends the job: it gets its own money back and nothing of the miner's.
    function test_M3_HolderCannotEarnTheBond() public {
        uint256 holder = token.balanceOf(agent);
        (, bytes32 r) = _units();
        uint256 before = token.balanceOf(miner);
        vm.warp(_now() + 1 days + 1);
        units.claimRefund(r);
        assertEq(token.balanceOf(agent), holder);
        assertEq(token.balanceOf(miner) - before, 500e18);
    }

    // M-4: a contract buyer takes back its signatures after it was served.

    function test_M4_ContractBuyerCannotOpenAChannel() public {
        vm.prank(agent);
        FlipWallet w = new FlipWallet();
        token.transfer(address(w), FEE);
        w.approve(token, address(channels));
        vm.prank(address(w));
        vm.expectRevert(ComputeChannel.SignerMustBeKey.selector);
        channels.openChannel(miner, MODEL, FEE, uint64(_now() + 1 days));
        // As a spending delegate it is refused too.
        vm.startPrank(agent);
        spendVault.deposit(FEE);
        ISpendVault.Limits memory l = ISpendVault.Limits(FEE, FEE, FEE, uint64(_now() + 30 days), true, true);
        spendVault.setDelegate(address(w), l, new address[](0), new bytes32[](0));
        vm.stopPrank();
        vm.prank(address(w));
        vm.expectRevert(ComputeChannel.SignerMustBeKey.selector);
        spendVault.openChannel(agent, miner, MODEL, FEE, uint64(_now() + 1 days));
    }

    /// Code that appears at the signer's address later changes nothing: only the key counts.
    function test_M4_CodeAtTheSignerLaterChangesNothing() public {
        bytes32 ch = _openChannel(agent, miner, FEE);
        Work memory w = _transcript(ch, miner, agent, 1, FEE);
        ChannelState memory s = _state(w, 1, FEE);
        bytes memory sig = _sign(agentKey, channels.stateDigest(s));
        FlipWallet impl = new FlipWallet();
        vm.etch(agent, abi.encodePacked(hex"ef0100", address(impl)));
        vm.prank(miner);
        channels.closeByMiner(s, w.result, sig);
        vm.warp(_now() + 24 hours + 1);
        channels.finalizeClose(ch);
        assertTrue(proofs.exists(ch));
    }

    // M-5: a miner pays itself out early and later takes the slash back as its own buyer's refund.

    function test_M5_ChannelWorkIsNeverClearedEarly() public {
        Work memory own = _channelWork(agent, miner, FEE, FEE, 1);
        bytes[] memory sigs = _sigs(operatorKey, _auditDigest(own.id, 0, Verdict.Frivolous, 3, "early"));
        vm.expectRevert(DisputeManager.ChannelWork.selector);
        disputes.clearEarly(own.id, keccak256("report"), "early", sigs);
        vm.expectRevert();
        earnings.withdraw(own.id);
    }

    // M-6: a contract as signing key signs two verdicts and cannot be named by slashEquivocation.

    function test_M6_ContractSigningKeyIsRefused_AndEquivocationIsSlashed() public {
        (address v, uint256 k) = _account("cv");
        _fund(v, 25_000e18);
        vm.prank(address(governor));
        verifiers.setApproved(v, true);
        vm.startPrank(v);
        FlipWallet key = new FlipWallet();
        vm.expectRevert(VerifierRegistry.SigningKeyIsContract.selector);
        verifiers.register(address(key), 25_000e18);
        verifiers.register(v, 25_000e18);
        vm.stopPrank();
        Work memory w = _settled(agent, miner, FEE, 1);
        vm.prank(agent);
        bytes32 d = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        VerdictData memory a = _verdict(d, Verdict.Fraud, 0, "x");
        VerdictData memory b = _verdict(d, Verdict.Frivolous, 0, "x");
        verifiers.slashEquivocation(a, _sign(k, disputes.verdictDigest(a)), b, _sign(k, disputes.verdictDigest(b)));
        assertFalse(verifiers.isActiveVerifier(v));
    }

    // M-7: a redemption nobody claims stays locked.

    function test_M7_AnybodyReleasesAForgottenRedemption() public {
        (uint256 id, bytes32 r) = _units();
        vm.warp(_now() + 1 days + 1);
        vm.prank(stranger);
        units.claimRefund(r);
        vm.prank(miner);
        units.settleReservation(id);
        assertEq(units.totalEscrowed(), 0);
        assertEq(token.balanceOf(address(units)), 0);
    }

    // M-8: with no verifier to pay, the audit pool only ever grows.

    function test_M8_SurplusOfTheAuditPoolCanBeReleased() public {
        vm.prank(stranger);
        auditPool.deposit(1_000e18);
        uint256 half = token.balanceOf(address(auditPool)) / 2;
        uint256 before = token.balanceOf(address(reserve));
        vm.expectRevert();
        auditPool.releaseSurplus(1);
        vm.startPrank(address(governor));
        vm.expectRevert(abi.encodeWithSelector(AuditPool.ExceedsHalf.selector, half + 1, half));
        auditPool.releaseSurplus(half + 1);
        auditPool.releaseSurplus(half);
        vm.stopPrank();
        assertEq(token.balanceOf(address(reserve)) - before, half);
    }
}
