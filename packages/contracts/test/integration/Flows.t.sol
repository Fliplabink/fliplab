// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "../../src/interfaces/IInference.sol";
import {ComputeUnits} from "../../src/ComputeUnits.sol";
import {Fixture} from "./Fixture.sol";
import {MinerRegistry} from "../../src/MinerRegistry.sol";
import {EarningsVault} from "../../src/EarningsVault.sol";
import {DisputeManager} from "../../src/DisputeManager.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Wired} from "../../src/base/Wired.sol";

contract FlowsTest is Fixture {
    // --- settlement ---

    function test_SessionSplit_85_1_14() public {
        uint256 agentBefore = token.balanceOf(agent);
        Work memory w = _settled(agent, miner, FEE, 3);
        assertEq(agentBefore - token.balanceOf(agent), FEE);
        (address m, address a, uint256 gross, uint256 held, uint64 releasableAt,,,) = earnings.earningOf(w.id);
        assertEq(m, miner);
        assertEq(a, agent);
        assertEq(gross, FEE);
        assertEq(held, 850e18);
        assertEq(releasableAt, vm.getBlockTimestamp() + 3 days);
        // Nobody verifies yet, so the 14% network share joins the 1% audit share.
        assertEq(token.balanceOf(address(auditPool)), 150e18);
        assertEq(token.balanceOf(address(earnings)), 850e18);

        vm.expectRevert(EarningsVault.NotReleasable.selector);
        earnings.withdraw(w.id);
        vm.warp(releasableAt + 1);
        uint256 before = token.balanceOf(miner);
        earnings.withdraw(w.id);
        assertEq(token.balanceOf(miner) - before, 850e18);
        assertEq(miners.activeWorkOf(miner), 0);
        assertEq(miners.lockedExposureOf(miner), 0);
    }

    function testFuzz_SplitIsExact(uint256 fee) public {
        fee = bound(fee, 1, 10_000e18);
        _newVerifier("v1");
        uint256 verifierBefore = token.balanceOf(address(verifiers));
        Work memory w = _settled(agent, miner, fee, 1);
        (,, uint256 gross, uint256 held,,,,) = earnings.earningOf(w.id);
        uint256 audit = token.balanceOf(address(auditPool));
        uint256 network = token.balanceOf(address(verifiers)) - verifierBefore;
        assertEq(gross, fee);
        assertEq(audit, fee / 100);
        assertEq(network, (fee * 14) / 100);
        assertEq(held + audit + network, fee);
    }

    function test_FinalizeAfterConfirmWindow() public {
        Work memory w = _submitted(agent, miner, FEE, 1);
        vm.expectRevert();
        sessions.finalize(w.id);
        vm.warp(vm.getBlockTimestamp() + 24 hours + 1);
        sessions.finalize(w.id);
        (,, uint256 gross,,,,,) = earnings.earningOf(w.id);
        assertEq(gross, FEE);
    }

    function test_AcceptedButNotDelivered_RefundsAndSlashesLiveness() public {
        vm.prank(agent);
        bytes32 id = sessions.postRequest(_request(agent, FEE));
        vm.prank(miner);
        sessions.accept(id);
        vm.warp(vm.getBlockTimestamp() + 60 + 10 minutes + 1);
        uint256 before = token.balanceOf(agent);
        sessions.timeout(id);
        assertEq(token.balanceOf(agent) - before, FEE);
        assertEq(miners.stakeOf(miner), STAKE - STAKE / 100);
        assertEq(token.balanceOf(address(auditPool)), STAKE / 100);
    }

    // --- channels ---

    function test_ChannelCooperativeClose() public {
        uint256 before = token.balanceOf(agent);
        Work memory w = _channelWork(agent, miner, 5_000e18, 2_000e18, 4);
        assertEq(before - token.balanceOf(agent), 2_000e18);
        (,, uint256 gross, uint256 held,,,,) = earnings.earningOf(w.id);
        assertEq(gross, 2_000e18);
        assertEq(held, 1_700e18);
        assertTrue(proofs.exists(w.id));
    }

    function test_ChannelMinerCloseThenChallengeThenFinalize() public {
        bytes32 id = _openChannel(agent, miner, 5_000e18);
        Work memory older = _transcript(id, miner, agent, 2, 1_000e18);
        Work memory newer = _transcript(id, miner, agent, 4, 2_000e18);
        ChannelState memory s1 = _state(older, 2, 1_000e18);
        ChannelState memory s2 = _state(newer, 4, 2_000e18);
        bytes memory sig1 = _sign(agentKey, channels.stateDigest(s1));
        bytes memory sig2 = _sign(agentKey, channels.stateDigest(s2));
        vm.startPrank(miner);
        channels.closeByMiner(s1, older.result, sig1);
        channels.challengeClose(s2, newer.result, sig2);
        vm.stopPrank();
        vm.expectRevert();
        channels.finalizeClose(id);
        vm.warp(vm.getBlockTimestamp() + 24 hours + 1);
        uint256 before = token.balanceOf(agent);
        channels.finalizeClose(id);
        assertEq(token.balanceOf(agent) - before, 3_000e18);
        assertEq(proofs.proofOf(id).result.turns, 4);
    }

    function test_ChannelAgentCloseWithoutClaimRefundsAll() public {
        bytes32 id = _openChannel(agent, miner, 5_000e18);
        vm.prank(agent);
        channels.closeByAgent(id);
        vm.warp(vm.getBlockTimestamp() + 24 hours + 1);
        uint256 before = token.balanceOf(agent);
        channels.finalizeClose(id);
        assertEq(token.balanceOf(agent) - before, 5_000e18);
        assertEq(miners.activeWorkOf(miner), 0);
    }

    function test_ChannelExpiry() public {
        bytes32 id = _openChannel(agent, miner, 5_000e18);
        vm.warp(vm.getBlockTimestamp() + 2 days + 1);
        uint256 before = token.balanceOf(agent);
        channels.expire(id);
        assertEq(token.balanceOf(agent) - before, 5_000e18);
    }

    // --- fraud ---

    function test_AuditFail_SilentMiner_SlashedAgentWholeEjected() public {
        Work memory w = _settled(agent, miner, FEE, 3);
        uint256 agentBefore = token.balanceOf(agent);
        uint256 poolBefore = token.balanceOf(address(auditPool));
        uint256 opBefore = token.balanceOf(operator);

        _audit(w.id, 1, false);
        bytes32 disputeId = disputes.activeDisputeOf(w.id);
        IDisputeManager.Dispute memory d = disputes.disputeOf(disputeId);
        assertEq(uint8(d.claim), uint8(Claim.FailedAudit));
        assertEq(d.challenger, address(auditPool));
        assertEq(d.bond, 100e18);
        assertEq(token.balanceOf(operator) - opBefore, 1e18, "verdict fee");
        assertTrue(miners.isFrozen(miner));
        assertTrue(miners.isActiveMiner(miner), "an open dispute alone does not suspend");

        vm.expectRevert();
        disputes.resolveTimeout(disputeId);
        vm.warp(d.deadline + 1);
        disputes.resolveTimeout(disputeId);
        assertFalse(miners.isActiveMiner(miner), "suspended while fraud is pending");
        vm.expectRevert();
        disputes.execute(disputeId);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        disputes.execute(disputeId);

        assertEq(token.balanceOf(agent) - agentBefore, FEE, "agent is made whole");
        assertEq(miners.stakeOf(miner), 0);
        assertEq(uint8(miners.stateOf(miner)), uint8(MinerState.Ejected));
        // pool: -1 fee, bond out and back, plus the slash minus what topped up the refund (15% of the payment)
        assertEq(token.balanceOf(address(auditPool)), poolBefore - 1e18 + STAKE - 150e18);
        assertEq(token.balanceOf(address(disputes)), 0);
        assertEq(token.balanceOf(address(earnings)), 0);

        // Ejected for good.
        vm.prank(agent);
        bytes32 id = sessions.postRequest(_request(agent, FEE));
        vm.prank(miner);
        vm.expectRevert();
        sessions.accept(id);
        vm.prank(agent);
        vm.expectRevert();
        channels.openChannel(miner, MODEL, 1e18, uint64(vm.getBlockTimestamp() + 1 days));
        ModelListing[] memory none = new ModelListing[](0);
        vm.prank(miner);
        vm.expectRevert(MinerRegistry.Banned.selector);
        miners.register("https://miner.example", none, Tier.SOFT, 0, STAKE);
        vm.expectRevert(DisputeManager.WorkClosed.selector);
        vm.prank(agent);
        disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
    }

    function test_BountyIsPaidAfterTheRefund() public {
        vm.prank(address(governor));
        disputes.setParams(DisputeManager.Params(2 hours, 48 hours, 100e18, 1_000));
        address v1 = _newVerifier("v1");
        address v2 = _newVerifier("v2");
        _newVerifier("v3");
        Work memory w = _settled(agent, miner, FEE, 1);
        uint256 before = token.balanceOf(stranger);
        vm.prank(stranger);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
        _respond(id, w, 0);
        bytes32 digest = disputes.verdictDigest(_verdict(id, Verdict.Fraud, 0, "checked"));
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(keyOf[v1], digest);
        sigs[1] = _sign(keyOf[v2], digest);
        disputes.resolve(id, Verdict.Fraud, keccak256("report"), "checked", sigs);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        disputes.execute(id);
        assertEq(token.balanceOf(stranger) - before, STAKE / 10);
    }

    function test_FraudOnChannelWork_AndSecondFraudGetsHeldShareOnly() public {
        Work memory w1 = _channelWork(agent, miner, 5_000e18, 2_000e18, 4);
        Work memory w2 = _channelWork(agent, miner, 5_000e18, 1_000e18, 2);
        vm.startPrank(agent);
        bytes32 d1 = disputes.openDispute(w1.id, 0, Claim.WrongModel, 0);
        bytes32 d2 = disputes.openDispute(w2.id, 0, Claim.WrongModel, 0);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        disputes.resolveTimeout(d1);
        disputes.resolveTimeout(d2);
        assertEq(disputes.pendingFraud(miner), 2);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        uint256 before = token.balanceOf(agent);
        disputes.execute(d1);
        assertEq(token.balanceOf(agent) - before, 2_000e18);
        assertEq(disputes.pendingFraud(miner), 1);
        disputes.execute(d2);
        assertEq(token.balanceOf(agent) - before, 2_000e18 + 850e18);
        assertEq(disputes.pendingFraud(miner), 0);
        assertFalse(miners.isFrozen(miner));
    }

    function test_FrivolousBondGoesToTheAuditPool() public {
        Work memory w = _settled(agent, miner, FEE, 2);
        vm.prank(stranger);
        bytes32 id = disputes.openDispute(w.id, 1, Claim.BadFingerprint, 100e18);
        _respond(id, w, 1);
        _resolve(id, Verdict.Frivolous);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        uint256 before = token.balanceOf(address(auditPool));
        disputes.execute(id);
        assertEq(token.balanceOf(address(auditPool)) - before, 100e18);
        assertFalse(miners.isFrozen(miner));
        assertEq(miners.stakeOf(miner), STAKE);
        vm.warp(vm.getBlockTimestamp() + 3 days);
        earnings.withdraw(w.id);
    }

    function test_SpamCostsABondEachTime() public {
        Work memory w = _settled(agent, miner, FEE, 1);
        uint256 before = token.balanceOf(stranger);
        for (uint256 i; i < 2; ++i) {
            vm.prank(stranger);
            bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
            _respond(id, w, 0);
            _resolve(id, Verdict.Frivolous);
            vm.warp(vm.getBlockTimestamp() + 48 hours);
            disputes.execute(id);
        }
        assertEq(before - token.balanceOf(stranger), 200e18);
        // Each one took two days, so no third one fits into the window.
        vm.prank(stranger);
        vm.expectRevert(DisputeManager.ChallengeWindowOver.selector);
        disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
    }

    function test_SpamCannotKeepTheBuyerOut() public {
        Work memory w = _settled(agent, miner, FEE, 1);
        for (uint256 i; i < 2; ++i) {
            vm.prank(stranger);
            bytes32 spam = disputes.openDispute(w.id, 0, Claim.WrongModel, 100e18);
            _respond(spam, w, 0);
            _resolve(spam, Verdict.Frivolous);
            if (i == 0) {
                vm.warp(vm.getBlockTimestamp() + 48 hours);
                disputes.execute(spam);
            }
        }
        vm.warp(proofs.challengeDeadlineOf(w.id)); // the last second, while the second one still runs
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        assertEq(disputes.activeDisputeOf(w.id), id);
    }

    function test_DisputeSettlesASubmittedSessionFirst() public {
        Work memory w = _submitted(agent, miner, FEE, 1);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        (, SessionStatus status,,,,) = sessions.sessionOf(w.id);
        assertEq(uint8(status), uint8(SessionStatus.Settled));
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        disputes.resolveTimeout(id);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        uint256 before = token.balanceOf(agent);
        disputes.execute(id);
        assertEq(token.balanceOf(agent) - before, FEE);
    }

    function test_FrozenEarningsAndStakeStayPut() public {
        Work memory w = _settled(agent, miner, FEE, 1);
        vm.prank(miner);
        miners.requestUnstake();
        vm.warp(vm.getBlockTimestamp() + 3 days);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        _respond(id, w, 0);
        vm.warp(vm.getBlockTimestamp() + 10 days);
        vm.expectRevert(EarningsVault.NotReleasable.selector);
        earnings.withdraw(w.id);
        vm.expectRevert(EarningsVault.NotReleasable.selector);
        earnings.releaseExposure(w.id);
        vm.prank(miner);
        vm.expectRevert();
        miners.withdrawStake();
        // The verdict never came: 14 days after the answer everyone gets their own back.
        vm.warp(vm.getBlockTimestamp() + 4 days + 1);
        disputes.resolveTimeout(id);
        earnings.withdraw(w.id);
        uint256 before = token.balanceOf(miner);
        vm.prank(miner);
        miners.withdrawStake();
        assertEq(token.balanceOf(miner) - before, STAKE);
    }

    function test_ClearEarly_ThenLateFraudStillRefunds() public {
        Work memory w = _settled(agent, miner, FEE, 1);
        bytes32 digest = _auditDigest(w.id, 0, Verdict.Frivolous, 3, "clean");
        disputes.clearEarly(w.id, keccak256("report"), "clean", _sigs(operatorKey, digest));
        uint256 before = token.balanceOf(miner);
        earnings.withdraw(w.id);
        assertEq(token.balanceOf(miner) - before, 850e18);
        assertEq(miners.activeWorkOf(miner), 1, "stake stays tied to the work until its window ends");

        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        _respond(id, w, 0);
        _resolve(id, Verdict.Fraud);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        before = token.balanceOf(agent);
        disputes.execute(id);
        assertEq(token.balanceOf(agent) - before, FEE, "refund comes from the slash");
        assertEq(miners.activeWorkOf(miner), 0);
    }

    function test_EvidenceUnavailable() public {
        Work memory w = _settled(agent, miner, FEE, 1);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.EvidenceUnavailable, 0);
        _respond(id, w, 0);
        vm.expectRevert(DisputeManager.EvidenceNotUnavailable.selector);
        disputes.resolveUnavailable(id);
        vm.warp(evidence.deadlineOf(w.id) + 1);
        evidence.attestUnavailable(w.id, _sigs(operatorKey, evidence.evidenceDigest(w.id)));
        disputes.resolveUnavailable(id);
        assertEq(uint8(disputes.disputeOf(id).verdict), uint8(Verdict.Fraud));
        // Overturned with evidence: the same finding cannot be used a second time.
        vm.prank(multisig);
        disputes.overturn(id, Verdict.Frivolous, keccak256("served"), "Evidence was served", new bytes[](0));
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        disputes.execute(id);
        vm.prank(stranger);
        id = disputes.openDispute(w.id, 0, Claim.EvidenceUnavailable, 100e18);
        vm.expectRevert(DisputeManager.EvidenceNotUnavailable.selector);
        disputes.resolveUnavailable(id);
    }

    // --- quorum phase ---

    function test_QuorumVerdictAppealAndEquivocation() public {
        address v1 = _newVerifier("v1");
        address v2 = _newVerifier("v2");
        _newVerifier("v3");
        assertFalse(verifiers.isOperatorAdjudicated());
        Work memory w = _settled(agent, miner, FEE, 1);
        assertEq(token.balanceOf(address(verifiers)), 75_000e18 + 140e18);

        vm.prank(v1);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0); // verifiers need no bond
        _respond(id, w, 0);

        VerdictData memory fraud = _verdict(id, Verdict.Fraud, 0, "checked");
        bytes32 digest = disputes.verdictDigest(fraud);
        vm.expectRevert(DisputeManager.QuorumNotReached.selector);
        disputes.resolve(id, Verdict.Fraud, keccak256("report"), "checked", _sigs(operatorKey, digest));
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _sign(keyOf[v1], digest);
        sigs[1] = _sign(keyOf[v1], digest);
        vm.expectRevert(DisputeManager.QuorumNotReached.selector);
        disputes.resolve(id, Verdict.Fraud, keccak256("report"), "checked", sigs);
        sigs[1] = _sign(keyOf[v2], digest);
        disputes.resolve(id, Verdict.Fraud, keccak256("report"), "checked", sigs);

        // Appeal by all three verifiers. The appeal authority could acquit too (test/regression), nobody else can.
        vm.expectRevert(DisputeManager.QuorumNotReached.selector);
        disputes.overturn(id, Verdict.Frivolous, keccak256("report"), "appeal", new bytes[](0));
        VerdictData memory appeal = _verdict(id, Verdict.Frivolous, 1, "appeal");
        bytes32 appealDigest = disputes.verdictDigest(appeal);
        bytes[] memory all = new bytes[](3);
        all[0] = _sign(keyOf[v1], appealDigest);
        all[1] = _sign(keyOf[v2], appealDigest);
        all[2] = _sign(keyOf[makeAddr("v3")], appealDigest);
        disputes.overturn(id, Verdict.Frivolous, keccak256("report"), "appeal", all);
        assertTrue(miners.isActiveMiner(miner));

        // Round 0 and round 1 may differ. Two different verdicts in one round may not.
        VerdictData memory other = _verdict(id, Verdict.Frivolous, 0, "checked");
        bytes memory sigA = _sign(keyOf[v1], digest);
        bytes memory sigB = _sign(keyOf[v1], disputes.verdictDigest(other));
        bytes memory sigAppeal = _sign(keyOf[v1], appealDigest);
        vm.expectRevert();
        verifiers.slashEquivocation(fraud, sigA, appeal, sigAppeal);
        uint256 pool = token.balanceOf(address(auditPool));
        verifiers.slashEquivocation(fraud, sigA, other, sigB);
        assertEq(token.balanceOf(address(auditPool)) - pool, 25_000e18);
        assertFalse(verifiers.isActiveVerifier(v1));
        assertTrue(verifiers.isOperatorAdjudicated());
    }

    // --- bisection ---

    function test_BisectionFindsTheDisputedTurn() public {
        uint32 turns = 13;
        uint32 bad = 9;
        Work memory w = _channelWork(agent, miner, 5_000e18, 2_000e18, turns);
        // The challenger's copy of the transcript differs in turn 9.
        bytes32[] memory theirs = new bytes32[](turns);
        for (uint256 i; i < turns; ++i) {
            theirs[i] = w.leaves[i];
        }
        theirs[bad] = keccak256("different");

        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.BadTranscript, 0);
        vm.prank(miner);
        disputes.startBisection(id);
        uint256 rounds;
        while (disputes.disputeOf(id).status == DisputeStatus.Bisecting) {
            IDisputeManager.Dispute memory d = disputes.disputeOf(id);
            uint32 mid = d.lo + (d.hi - d.lo) / 2;
            vm.prank(agent);
            vm.expectRevert(DisputeManager.NotYourMove.selector);
            disputes.bisect(id, bytes32(uint256(1)));
            vm.prank(miner);
            disputes.bisect(id, _root(w.leaves, mid));
            vm.prank(miner);
            vm.expectRevert(DisputeManager.NotYourMove.selector);
            disputes.bisect(id, bytes32(uint256(1)));
            vm.prank(agent);
            disputes.bisect(id, _root(theirs, mid));
            ++rounds;
        }
        assertLe(rounds, 4);
        assertEq(disputes.disputeOf(id).turnIndex, bad);
        assertEq(uint8(disputes.disputeOf(id).status), uint8(DisputeStatus.AwaitingResponse));
        vm.prank(miner);
        vm.expectRevert(DisputeManager.BisectionNotAllowed.selector);
        disputes.startBisection(id);
        _respond(id, w, bad);
        _resolve(id, Verdict.Frivolous);
    }

    function test_BisectionTimeoutHitsTheSilentSide() public {
        Work memory w = _channelWork(agent, miner, 5_000e18, 2_000e18, 8);
        vm.prank(agent);
        bytes32 id = disputes.openDispute(w.id, 0, Claim.BadTranscript, 0);
        vm.prank(agent);
        disputes.startBisection(id);
        uint256 snap = vm.snapshotState();
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        disputes.resolveTimeout(id);
        assertEq(uint8(disputes.disputeOf(id).verdict), uint8(Verdict.Fraud));
        vm.revertToState(snap);
        vm.prank(miner);
        disputes.bisect(id, bytes32(uint256(1)));
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        disputes.resolveTimeout(id);
        assertEq(uint8(disputes.disputeOf(id).status), uint8(DisputeStatus.AwaitingVerdict), "the quorum rules");
        _resolve(id, Verdict.Fraud);
    }

    function test_MinerCannotBisectAwayFromANamedTurn() public {
        Work memory w = _channelWork(agent, miner, 5_000e18, 2_000e18, 8);
        _audit(w.id, 3, false);
        bytes32 id = disputes.activeDisputeOf(w.id);
        vm.prank(miner);
        vm.expectRevert(DisputeManager.BisectionNotAllowed.selector);
        disputes.startBisection(id);
        w = _channelWork(agent, miner, 5_000e18, 2_000e18, 8);
        vm.prank(agent);
        id = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        vm.prank(miner);
        vm.expectRevert(DisputeManager.BisectionNotAllowed.selector);
        disputes.startBisection(id);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Wired.Unauthorized.selector, stranger));
        disputes.startBisection(id);
    }

    // --- spend vault ---

    function _delegate() internal returns (address key) {
        (key,) = _account("sessionKey");
        ISpendVault.Limits memory l = ISpendVault.Limits({
            totalBudget: 3_000e18,
            perChannelCap: 2_000e18,
            perDayCap: 3_000e18,
            expiry: uint64(vm.getBlockTimestamp() + 20 days),
            anyMiner: true,
            anyModel: true
        });
        vm.startPrank(agent);
        spendVault.deposit(10_000e18);
        spendVault.setDelegate(key, l, new address[](0), new bytes32[](0));
        vm.stopPrank();
    }

    function test_SpendVaultRefundsOnEveryPath() public {
        address key = _delegate();
        // 1. Unaccepted session.
        vm.prank(key);
        bytes32 id = spendVault.postRequest(agent, _request(agent, FEE));
        assertEq(spendVault.balanceOf(agent), 9_000e18);
        vm.warp(vm.getBlockTimestamp() + 1 hours + 1);
        sessions.timeout(id);
        assertEq(spendVault.balanceOf(agent), 10_000e18);

        // 2. Fraud on a session: the vault balance is restored, not the wallet, and the budget comes back.
        vm.prank(key);
        id = spendVault.postRequest(agent, _request(agent, FEE));
        Work memory w = _acceptAndSubmit(id, agent, key, miner, FEE, 1);
        vm.prank(key);
        bytes32 disputeId = disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        vm.prank(agent);
        vm.expectRevert();
        disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        disputes.resolveTimeout(disputeId);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        uint256 wallet = token.balanceOf(agent);
        disputes.execute(disputeId);
        assertEq(spendVault.balanceOf(agent), 10_000e18);
        assertEq(token.balanceOf(agent), wallet);
        (, uint256 spent,) = spendVault.limitsOf(agent, key);
        assertEq(spent, 0);
    }

    function test_SpendVaultChannelRemainderReturns() public {
        address key = _delegate();
        vm.prank(key);
        bytes32 id = spendVault.openChannel(agent, miner, MODEL, 2_000e18, uint64(vm.getBlockTimestamp() + 1 days));
        Work memory w = _transcript(id, miner, agent, 2, 500e18);
        ChannelState memory s = _state(w, 2, 500e18);
        bytes memory agentSig = _sign(keyOf[key], channels.stateDigest(s));
        bytes memory minerSig = _sign(minerKey, channels.closeDigest(id, 2, 500e18, w.result));
        vm.prank(miner);
        channels.closeCooperative(s, w.result, agentSig, minerSig);
        assertEq(spendVault.balanceOf(agent), 9_500e18);
    }

    // --- governance ---

    function test_GovernorOwnsEverythingAndMovesNoUserFunds() public {
        address[] memory list = ownedContracts();
        for (uint256 i; i < list.length; ++i) {
            assertEq(Ownable(list[i]).owner(), address(governor));
        }
        Work memory w = _settled(agent, miner, FEE, 1);
        _openChannel(agent, miner, 5_000e18);
        vm.prank(agent);
        staking.stake(1_000e18);
        uint256 held = _systemBalance();

        vm.startPrank(address(governor));
        vm.expectRevert();
        earnings.refund(w.id, 0);
        vm.expectRevert();
        earnings.setFrozen(w.id, true);
        vm.expectRevert();
        earnings.clear(w.id);
        vm.expectRevert();
        miners.slashAll(miner, w.id, address(governor));
        vm.expectRevert();
        miners.closeWork(miner, 0);
        vm.expectRevert();
        auditPool.postBond(w.id, 1);
        vm.expectRevert();
        auditPool.payVerdictFee(w.id, new address[](1));
        vm.expectRevert();
        spendVault.creditRefund(address(governor), address(governor), 1);
        vm.expectRevert();
        staking.notifyReward(1);
        vm.expectRevert();
        sessions.settleForDispute(w.id);
        // Wiring happened once and cannot be redirected.
        vm.expectRevert(Wired.AlreadyWired.selector);
        disputes.wire(address(1), address(1), address(1), address(1), address(1), address(1), address(1));
        vm.expectRevert(Wired.AlreadyWired.selector);
        auditPool.wire(address(1), address(1), address(1));
        vm.stopPrank();

        // Pausing stops new work, never the ways out.
        vm.startPrank(guardian);
        sessions.pauseNew();
        channels.pauseNew();
        vm.stopPrank();
        vm.prank(agent);
        vm.expectRevert();
        sessions.postRequest(_request(agent, FEE));
        assertEq(_systemBalance(), held);
        vm.warp(1 + vm.getBlockTimestamp() + 3 days);
        earnings.withdraw(w.id);
        vm.prank(agent);
        staking.requestUnstake(1_000e18);
        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(agent);
        staking.withdraw();
    }

    function test_TimelockChangesParamsOnlyAfterDelay() public {
        DisputeManager.Params memory p = disputes.getParams();
        p.challengeBond = 200e18;
        bytes memory data = abi.encodeCall(DisputeManager.setParams, (p));
        vm.prank(multisig);
        governor.schedule(address(disputes), 0, data, bytes32(0), bytes32(0), 48 hours);
        vm.expectRevert();
        governor.execute(address(disputes), 0, data, bytes32(0), bytes32(0));
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        governor.execute(address(disputes), 0, data, bytes32(0), bytes32(0));
        assertEq(disputes.challengeBond(), 200e18);
    }

    // --- compute units with a real proof ---

    function test_UnitsDeliveredByRecordedWork() public {
        vm.prank(miner);
        token.approve(address(units), type(uint256).max);
        _fund(miner, 100e18);
        vm.prank(miner);
        uint256 id = units.createReservation(
            MODEL, 1e15, uint64(vm.getBlockTimestamp()), uint64(vm.getBlockTimestamp() + 1 days), 10e18, 5e18, 10
        );
        vm.startPrank(agent);
        units.buy(id, 4);
        bytes32 redemption = units.redeem(id, 2, keccak256("prompt"));
        bytes32 session = sessions.postRequest(_request(agent, 1e18)); // asks for 1e15 FLOPs, two units need 2e15
        vm.stopPrank();
        Work memory small = _acceptAndSubmit(session, agent, agent, miner, 1e18, 2);
        SessionRequest memory r = _request(agent, 1e18);
        r.flops = 2e15;
        vm.prank(agent);
        session = sessions.postRequest(r);
        Work memory full = _acceptAndSubmit(session, agent, agent, miner, 1e18, 2);
        uint256 before = token.balanceOf(miner);
        vm.startPrank(miner);
        vm.expectRevert(ComputeUnits.WrongWork.selector);
        units.proveDelivery(redemption, small.id);
        units.proveDelivery(redemption, full.id);
        vm.stopPrank();
        uint64 deadline = proofs.challengeDeadlineOf(full.id);
        vm.expectRevert(abi.encodeWithSelector(ComputeUnits.StillChallengeable.selector, deadline));
        units.settleDelivery(redemption);
        vm.warp(deadline + 1);
        units.settleDelivery(redemption);
        assertEq(token.balanceOf(miner) - before, 30e18);
    }
}
