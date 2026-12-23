// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "../../src/interfaces/IInference.sol";
import {Fixture} from "../integration/Fixture.sol";
import {DisputeManager} from "../../src/DisputeManager.sol";
import {Bounded} from "../../src/base/Bounded.sol";
import {Wired} from "../../src/base/Wired.sol";

/// Revert paths and permissions. The money flows are in test/integration.
contract DisputeManagerTest is Fixture {
    Work w;
    bytes[] none;
    bytes32 constant EV = keccak256("report");

    function setUp() public override {
        super.setUp();
        Work memory m = _channelWork(agent, miner, 5_000e18, 1_000e18, 3);
        w.id = m.id;
        w.result = m.result;
        for (uint256 i; i < 3; ++i) {
            w.entries.push(m.entries[i]);
            w.leaves.push(m.leaves[i]);
        }
    }

    function _openAs(address who, uint256 bond) internal returns (bytes32) {
        vm.prank(who);
        return disputes.openDispute(w.id, 0, Claim.WrongModel, bond);
    }

    function test_Open_Validation() public {
        vm.startPrank(stranger);
        vm.expectRevert(DisputeManager.ClaimReserved.selector);
        disputes.openDispute(w.id, 0, Claim.FailedAudit, 100e18);
        vm.expectRevert(DisputeManager.UnknownWork.selector);
        disputes.openDispute("x", 0, Claim.WrongModel, 100e18);
        vm.expectRevert(DisputeManager.BadTurn.selector);
        disputes.openDispute(w.id, 3, Claim.WrongModel, 100e18);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.WrongBond.selector, 100e18));
        disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.WrongBond.selector, 100e18));
        disputes.openDispute(w.id, 0, Claim.WrongModel, 101e18);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        assertEq(disputes.totalBonds(), 100e18);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.DisputeAlreadyActive.selector, id));
        disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        vm.stopPrank();
        assertEq(disputes.activeDisputeOf(w.id), id);
        assertGt(evidence.deadlineOf(w.id), vm.getBlockTimestamp());
    }

    function test_Open_OnlyInsideTheWindow() public {
        uint256 deadline = proofs.challengeDeadlineOf(w.id);
        vm.warp(deadline + 1);
        vm.prank(agent);
        vm.expectRevert(DisputeManager.ChallengeWindowOver.selector);
        disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        vm.warp(deadline);
        _openAs(agent, 0);
    }

    function test_AgentHasOneFreeDisputePerWork() public {
        bytes32 id = _openAs(agent, 0);
        _respond(id, w, 0);
        _resolve(id, Verdict.Frivolous);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        disputes.execute(id);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.WrongBond.selector, 100e18));
        disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        _openAs(agent, 100e18);
    }

    function test_Respond_Validation() public {
        bytes32 id = _openAs(agent, 0);
        TranscriptEntry memory e = w.entries[0];
        bytes32[] memory p = _proof(w.leaves, 0);
        bytes memory sig = _sign(minerKey, disputes.leafDigest(keccak256(abi.encode(e))));

        vm.expectRevert(DisputeManager.BadEntry.selector);
        disputes.respond(id, w.entries[1], _proof(w.leaves, 1), sig); // another turn
        vm.expectRevert(DisputeManager.BadEntry.selector);
        disputes.respond(id, e, new bytes32[](0), sig);
        TranscriptEntry memory changed = w.entries[0];
        changed.responseHash = "changed";
        vm.expectRevert(DisputeManager.BadEntry.selector);
        disputes.respond(id, changed, p, sig);
        bytes memory wrongSig = _sign(agentKey, disputes.leafDigest(keccak256(abi.encode(e))));
        vm.expectRevert(DisputeManager.BadSignature.selector);
        disputes.respond(id, e, p, wrongSig);

        vm.warp(disputes.disputeOf(id).deadline + 1);
        disputes.respond(id, e, p, sig); // relayed by anyone, and late: nobody has recorded a timeout
        vm.expectRevert(
            abi.encodeWithSelector(DisputeManager.WrongStatus.selector, DisputeStatus.AwaitingVerdict)
        );
        disputes.respond(id, e, p, sig);
    }

    /// The same leaf signature is useless on another chain or contract.
    function test_SignaturesAreBoundToChainAndContract() public {
        bytes32 id = _openAs(agent, 0);
        VerdictData memory v = _verdict(id, Verdict.Fraud, 0, "checked");
        bytes32 here = disputes.verdictDigest(v);
        DisputeManager other =
            new DisputeManager(address(this), address(token), DisputeManager.Params(2 hours, 2 days, 100e18, 0));
        assertTrue(other.verdictDigest(v) != here);
        assertTrue(other.leafDigest("l") != disputes.leafDigest("l"));
        vm.chainId(4663);
        assertTrue(disputes.verdictDigest(v) != here);
        vm.chainId(31337);
        _respond(id, w, 0);
        bytes[] memory foreign = _sigs(operatorKey, other.verdictDigest(v));
        vm.expectRevert(DisputeManager.QuorumNotReached.selector);
        disputes.resolve(id, Verdict.Fraud, EV, "checked", foreign);
    }

    function test_Resolve_Validation() public {
        bytes32 id = _openAs(agent, 0);
        bytes[] memory sigs = _sigs(operatorKey, disputes.verdictDigest(_verdict(id, Verdict.Fraud, 0, "checked")));
        vm.expectRevert(
            abi.encodeWithSelector(DisputeManager.WrongStatus.selector, DisputeStatus.AwaitingResponse)
        );
        disputes.resolve(id, Verdict.Fraud, EV, "checked", sigs);
        _respond(id, w, 0);
        vm.expectRevert(DisputeManager.BadVerdict.selector);
        disputes.resolve(id, Verdict.None, EV, "checked", sigs);
        vm.expectRevert(DisputeManager.MissingEvidence.selector);
        disputes.resolve(id, Verdict.Fraud, 0, "checked", sigs);
        vm.expectRevert(DisputeManager.BadReason.selector);
        disputes.resolve(id, Verdict.Fraud, EV, "", sigs);
        vm.expectRevert(DisputeManager.BadReason.selector);
        disputes.resolve(id, Verdict.Fraud, EV, string(new bytes(2_001)), sigs);
        vm.expectRevert(DisputeManager.QuorumNotReached.selector);
        disputes.resolve(id, Verdict.Frivolous, EV, "checked", sigs);
        vm.expectRevert(DisputeManager.QuorumNotReached.selector);
        disputes.resolve(id, Verdict.Fraud, EV, "another reason", sigs);
        vm.expectRevert(DisputeManager.QuorumNotReached.selector);
        disputes.resolve(id, Verdict.Fraud, EV, "checked", none);
        disputes.resolve(id, Verdict.Fraud, EV, "checked", sigs);
        vm.expectRevert();
        disputes.resolve(id, Verdict.Fraud, EV, "checked", sigs);
        vm.expectRevert(
            abi.encodeWithSelector(DisputeManager.WrongStatus.selector, DisputeStatus.VerdictPending)
        );
        disputes.resolveTimeout(id);
        vm.expectRevert(
            abi.encodeWithSelector(DisputeManager.WrongStatus.selector, DisputeStatus.VerdictPending)
        );
        disputes.resolveUnavailable(id);
    }

    function test_Overturn_OperatorPhase() public {
        bytes32 id = _openAs(agent, 0);
        _respond(id, w, 0);
        vm.prank(multisig);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.WrongStatus.selector, DisputeStatus.AwaitingVerdict));
        disputes.overturn(id, Verdict.Frivolous, EV, "why", none);
        _resolve(id, Verdict.Frivolous);
        vm.expectRevert(abi.encodeWithSelector(Wired.Unauthorized.selector, address(this)));
        disputes.overturn(id, Verdict.None, EV, "why", none);
        vm.startPrank(multisig);
        vm.expectRevert(DisputeManager.BadVerdict.selector);
        disputes.overturn(id, Verdict.Frivolous, EV, "why", none);
        vm.expectRevert(DisputeManager.BadVerdict.selector);
        disputes.overturn(id, Verdict.Fraud, EV, "why", none); // never convicts
        vm.expectRevert(DisputeManager.MissingEvidence.selector);
        disputes.overturn(id, Verdict.None, 0, "why", none);
        vm.expectRevert(DisputeManager.BadReason.selector);
        disputes.overturn(id, Verdict.None, EV, "", none);
        vm.warp(vm.getBlockTimestamp() + 47 hours);
        disputes.overturn(id, Verdict.None, EV, "why", none); // back for a new ruling
        vm.stopPrank();
        assertEq(uint8(disputes.disputeOf(id).status), uint8(DisputeStatus.AwaitingVerdict));
        assertTrue(miners.isActiveMiner(miner));
        _resolve(id, Verdict.Frivolous);
        vm.prank(multisig);
        vm.expectRevert(DisputeManager.AlreadyOverturned.selector);
        disputes.overturn(id, Verdict.None, EV, "why", none);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        disputes.execute(id);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.WrongStatus.selector, DisputeStatus.Resolved));
        disputes.execute(id);
    }

    function test_Overturn_TooLate() public {
        bytes32 id = _openAs(agent, 0);
        _respond(id, w, 0);
        _resolve(id, Verdict.Fraud);
        vm.warp(disputes.disputeOf(id).executableAt);
        vm.prank(multisig);
        vm.expectRevert();
        disputes.overturn(id, Verdict.Frivolous, EV, "why", none);
    }

    function test_AppealAuthorityCanBeRemoved() public {
        vm.expectRevert();
        disputes.setAppealAuthority(address(0));
        vm.prank(address(governor));
        disputes.setAppealAuthority(address(0));
        bytes32 id = _openAs(agent, 0);
        _respond(id, w, 0);
        _resolve(id, Verdict.Fraud);
        vm.prank(multisig);
        vm.expectRevert(abi.encodeWithSelector(Wired.Unauthorized.selector, multisig));
        disputes.overturn(id, Verdict.Frivolous, EV, "why", none);
        vm.prank(address(governor));
        disputes.overturn(id, Verdict.Frivolous, EV, "why", none);
    }

    function test_NoVerdictForFourteenDays_ReturnsBond() public {
        bytes32 id = _openAs(stranger, 100e18);
        _respond(id, w, 0);
        uint64 deadline = disputes.disputeOf(id).deadline;
        vm.warp(deadline);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.DeadlineNotReached.selector, deadline));
        disputes.resolveTimeout(id);
        vm.warp(deadline + 1);
        uint256 before = token.balanceOf(stranger);
        disputes.resolveTimeout(id);
        assertEq(token.balanceOf(stranger) - before, 100e18);
        assertEq(uint8(disputes.disputeOf(id).verdict), uint8(Verdict.None));
        assertEq(disputes.activeDisputeOf(w.id), bytes32(0));
        assertFalse(miners.isFrozen(miner));
        assertEq(disputes.totalBonds(), 0);
    }

    function test_ReportAudit_Pass_Replay_AndFee() public {
        uint256 before = token.balanceOf(operator);
        _audit(w.id, 0, true);
        assertEq(token.balanceOf(operator) - before, 1e18);
        bytes32 digest = _auditDigest(w.id, 0, Verdict.Frivolous, 2, "audit");
        bytes[] memory sigs = _sigs(operatorKey, digest);
        vm.expectRevert(DisputeManager.AlreadyReported.selector);
        disputes.reportAudit(w.id, 0, true, EV, "audit", sigs);
        vm.expectRevert(DisputeManager.QuorumNotReached.selector);
        disputes.reportAudit(w.id, 1, true, EV, "audit", sigs); // signature is for turn 0
        vm.expectRevert(DisputeManager.QuorumNotReached.selector);
        disputes.reportAudit(w.id, 2, true, EV, "audit", sigs);
        vm.expectRevert(DisputeManager.BadTurn.selector);
        disputes.reportAudit(w.id, 3, true, EV, "audit", sigs);
        _audit(w.id, 1, true);
        assertEq(token.balanceOf(operator) - before, 1e18, "one fee per work");

        bytes32 id = _openAs(agent, 0);
        _respond(id, w, 0);
        _resolve(id, Verdict.Fraud);
        sigs = _sigs(operatorKey, _auditDigest(w.id, 2, Verdict.Fraud, 2, "audit"));
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.DisputeAlreadyActive.selector, id));
        disputes.reportAudit(w.id, 2, false, EV, "audit", sigs); // a signed fraud verdict is already pending
    }

    function test_AuditDisputeBond_ReturnsToPool_WithNoBounty() public {
        vm.prank(address(governor));
        disputes.setParams(DisputeManager.Params(2 hours, 48 hours, 100e18, 1_000));
        uint256 pool = token.balanceOf(address(auditPool));
        _audit(w.id, 0, false);
        bytes32 id = disputes.activeDisputeOf(w.id);
        assertEq(token.balanceOf(address(auditPool)), pool - 101e18);
        _respond(id, w, 0);
        vm.warp(vm.getBlockTimestamp() + 14 days + 1);
        disputes.resolveTimeout(id);
        assertEq(token.balanceOf(address(auditPool)), pool - 1e18);
    }

    function test_ClearEarly_Validation() public {
        bytes[] memory sigs = _sigs(operatorKey, _auditDigest(w.id, 0, Verdict.Frivolous, 3, "ok"));
        vm.expectRevert(DisputeManager.ChannelWork.selector);
        disputes.clearEarly(w.id, EV, "ok", sigs);
        bytes32 id = _settled(agent, miner, FEE, 1).id;
        sigs = _sigs(operatorKey, _auditDigest(id, 0, Verdict.Frivolous, 3, "ok"));
        uint256 snap = vm.snapshotState();
        disputes.clearEarly(id, EV, "ok", sigs);
        vm.expectRevert(DisputeManager.AlreadyCleared.selector);
        disputes.clearEarly(id, EV, "ok", sigs);
        vm.revertToState(snap);
        vm.prank(agent);
        bytes32 d = disputes.openDispute(id, 0, Claim.WrongModel, 0);
        vm.expectRevert(abi.encodeWithSelector(DisputeManager.DisputeAlreadyActive.selector, d));
        disputes.clearEarly(id, EV, "ok", sigs);
    }

    function test_Bisect_Validation() public {
        bytes32 id = _openAs(agent, 0);
        vm.startPrank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(DisputeManager.WrongStatus.selector, DisputeStatus.AwaitingResponse)
        );
        disputes.bisect(id, "x");
        disputes.startBisection(id);
        vm.expectRevert(DisputeManager.EmptyCommitment.selector);
        disputes.bisect(id, 0);
        vm.stopPrank();
        assertEq(disputes.disputeOf(id).hi, 3);
        assertTrue(disputes.progressOf(id).bisected);
    }

    function test_Params() public {
        DisputeManager.Params memory p = DisputeManager.Params(2 hours, 48 hours, 100e18, 0);
        vm.expectRevert();
        disputes.setParams(p);
        vm.startPrank(address(governor));
        p.responseDeadline = 29 minutes;
        vm.expectRevert();
        disputes.setParams(p);
        p.responseDeadline = 2 hours;
        p.appealWindow = 23 hours;
        vm.expectRevert();
        disputes.setParams(p);
        p.appealWindow = 48 hours;
        p.challengeBond = 0;
        vm.expectRevert();
        disputes.setParams(p);
        p.challengeBond = 1e18;
        p.challengerBountyBps = 1_001;
        vm.expectRevert(
            abi.encodeWithSelector(
                Bounded.ParamOutOfBounds.selector, bytes32("challengerBountyBps"), 1_001, 0, 1_000
            )
        );
        disputes.setParams(p);
        p.challengerBountyBps = 500;
        disputes.setParams(p);
        assertEq(disputes.challengeBond(), 1e18);
    }
}
