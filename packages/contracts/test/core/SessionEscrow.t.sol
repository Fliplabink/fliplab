// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";

contract SessionEscrowTest is CoreBase {
    uint256 constant FEE = 1000e18;

    function wrong(SessionStatus s) internal {
        vm.expectRevert(abi.encodeWithSelector(SessionEscrow.WrongStatus.selector, s));
    }

    function test_post_id_and_fields() public {
        bytes32 want = keccak256(abi.encode(block.chainid, address(se), agent, uint256(0)));
        assertEq(post(FEE), want);
        assertTrue(post(FEE) != want);
        (SessionRequest memory r, SessionStatus st, address m, address signer,,) = se.sessionOf(want);
        assertEq(r.fee, FEE);
        assertEq(uint8(st), uint8(SessionStatus.Requested));
        assertEq(m, address(0));
        assertEq(signer, agent);
        assertEq(token.balanceOf(address(se)), 2 * FEE);
    }

    function test_post_reverts() public {
        SessionRequest memory r = request(FEE);
        vm.expectRevert(unauthorized(address(this)));
        se.postRequest(r);
        vm.expectRevert(unauthorized(address(this)));
        se.postRequestFor(r, delegate);
        for (uint256 i; i < 5; ++i) {
            r = request(FEE);
            if (i == 0) r.fee = 0;
            if (i == 1) r.modelHash = 0;
            if (i == 2) r.maxLatencyMs = 0;
            if (i == 3) r.requestCommitment = 0;
            if (i == 4) r.acceptDeadline = uint64(block.timestamp);
            vm.prank(agent);
            vm.expectRevert(SessionEscrow.BadRequest.selector);
            se.postRequest(r);
        }
    }

    function test_happy_confirm() public {
        bytes32 id = settled(FEE);
        assertEq(uint8(statusOf(id)), uint8(SessionStatus.Settled));
        assertTrue(pr.proofOf(id).coSigned);
        assertEq(token.balanceOf(address(se)), 0);
        assertEq(token.balanceOf(address(ev)), 850e18);
        assertEq(token.balanceOf(address(pool)), 150e18); // no verifiers: network share goes there too
        assertEq(mr.lockedExposureOf(miner), FEE);
        assertEq(mr.activeWorkOf(miner), 1);
        vm.warp(T0 + 7 days + 1);
        ev.withdraw(id);
        assertEq(token.balanceOf(miner), 850e18);
        assertEq(mr.lockedExposureOf(miner), 0);
        assertEq(mr.activeWorkOf(miner), 0);
        wrong(SessionStatus.Settled);
        vm.prank(agent);
        se.confirm(id);
    }

    function test_finalize() public {
        bytes32 id = accepted(FEE);
        wrong(SessionStatus.Accepted);
        se.finalize(id);
        submit(id, false);
        assertFalse(pr.proofOf(id).coSigned);
        (, uint64 confirmBy) = se.deadlinesOf(id);
        vm.prank(gov);
        se.setParams(SessionEscrow.Params(10 minutes, 10 minutes));
        vm.warp(confirmBy);
        vm.expectRevert(abi.encodeWithSelector(SessionEscrow.ConfirmWindowOpen.selector, confirmBy));
        se.finalize(id);
        vm.warp(confirmBy + 1);
        vm.prank(stranger);
        se.finalize(id);
        assertEq(uint8(statusOf(id)), uint8(SessionStatus.Settled));
    }

    function test_accept_reverts() public {
        bytes32 id = post(FEE);
        vm.prank(stranger);
        vm.expectRevert(SessionEscrow.ModelNotServed.selector);
        se.accept(id);
        vm.warp(T0 + 1 hours + 1);
        vm.prank(miner);
        vm.expectRevert(SessionEscrow.AcceptDeadlinePassed.selector);
        se.accept(id);
        SessionRequest memory r = request(FEE);
        r.preferredMiner = stranger;
        vm.prank(agent);
        id = se.postRequest(r);
        vm.prank(miner);
        vm.expectRevert(SessionEscrow.NotPreferredMiner.selector);
        se.accept(id);
        r = request(FEE);
        r.confidential = true;
        vm.prank(agent);
        id = se.postRequest(r);
        vm.prank(miner);
        vm.expectRevert(SessionEscrow.HardTierRequired.selector);
        se.accept(id);
        id = post(10_000e18 + 1);
        vm.prank(miner);
        vm.expectRevert(abi.encodeWithSelector(MinerRegistry.ExposureExceeded.selector, 10_000e18 + 1, 10_000e18));
        se.accept(id);
        id = accepted(FEE);
        wrong(SessionStatus.Accepted);
        vm.prank(miner);
        se.accept(id);
        id = post(FEE);
        vm.prank(address(dm));
        mr.setSuspended(miner, true);
        vm.prank(miner);
        vm.expectRevert(MinerRegistry.Suspended.selector);
        se.accept(id);
    }

    function test_submit_reverts() public {
        bytes32 id = post(FEE);
        WorkResult memory r = result(1);
        bytes32 d = se.resultDigest(id, r);
        bytes memory a = sign(agentKey, d);
        bytes memory m = sign(minerKey, d);
        wrong(SessionStatus.Requested);
        vm.prank(miner);
        se.submitResult(id, r, a, m);
        vm.prank(miner);
        se.accept(id);
        vm.expectRevert(unauthorized(address(this)));
        se.submitResult(id, r, a, m);
        vm.startPrank(miner);
        vm.expectRevert(SessionEscrow.InvalidSignature.selector);
        se.submitResult(id, r, a, a);
        vm.expectRevert(SessionEscrow.InvalidSignature.selector);
        se.submitResult(id, r, m, m);
        WorkResult memory bad = result(0);
        vm.expectRevert(SessionEscrow.BadResult.selector);
        se.submitResult(id, bad, a, m);
        r.outputTokens++;
        vm.expectRevert(SessionEscrow.InvalidSignature.selector);
        se.submitResult(id, r, a, m);
        vm.stopPrank();
    }

    function test_submit_by_agent_relays() public {
        bytes32 id = accepted(FEE);
        WorkResult memory r = result(1);
        bytes32 d = se.resultDigest(id, r);
        vm.prank(agent);
        se.submitResult(id, r, sign(agentKey, d), sign(minerKey, d));
        assertEq(uint8(statusOf(id)), uint8(SessionStatus.Submitted));
    }

    function test_submission_deadline_rounds_up() public {
        bytes32 id = accepted(FEE); // 1500 ms -> 2 s
        uint256 by = T0 + 2 + 10 minutes;
        (uint64 submitBy,) = se.deadlinesOf(id);
        assertEq(submitBy, by);
        vm.warp(by);
        vm.expectRevert(SessionEscrow.NotTimedOut.selector);
        se.timeout(id);
        uint256 snap = vm.snapshotState();
        submit(id, false);
        vm.revertToState(snap);
        vm.warp(by + 1);
        WorkResult memory r = result(1);
        bytes memory m = sign(minerKey, se.resultDigest(id, r));
        vm.prank(miner);
        vm.expectRevert(abi.encodeWithSelector(SessionEscrow.SubmissionLate.selector, by));
        se.releaseByMiner(id); // too late to hand it back
        snap = vm.snapshotState();
        vm.prank(miner);
        se.submitResult(id, r, "", m); // a late result counts until a timeout is recorded
        vm.revertToState(snap);
        uint256 before = token.balanceOf(agent);
        se.timeout(id);
        assertEq(token.balanceOf(agent) - before, FEE);
        assertEq(mr.stakeOf(miner), STAKE - STAKE / 100);
        assertEq(mr.activeWorkOf(miner), 0);
        assertEq(mr.lockedExposureOf(miner), 0);
        wrong(SessionStatus.Refunded);
        se.timeout(id);
    }

    function test_timeout_not_accepted() public {
        bytes32 id = post(FEE);
        vm.warp(T0 + 1 hours);
        vm.expectRevert(SessionEscrow.NotTimedOut.selector);
        se.timeout(id);
        vm.warp(T0 + 1 hours + 1);
        se.timeout(id);
        assertEq(token.balanceOf(agent), 1_000_000e18);
        assertEq(mr.stakeOf(miner), STAKE);
    }

    function test_timeout_after_ejection() public {
        bytes32 id = accepted(FEE);
        vm.prank(address(dm));
        mr.slashAll(miner, 0, address(pool));
        vm.warp(T0 + 1 hours);
        se.timeout(id);
        assertEq(token.balanceOf(agent), 1_000_000e18);
    }

    function test_cancel() public {
        bytes32 id = post(FEE);
        vm.expectRevert(unauthorized(address(this)));
        se.cancel(id);
        vm.prank(agent);
        se.cancel(id);
        assertEq(token.balanceOf(agent), 1_000_000e18);
        wrong(SessionStatus.Cancelled);
        vm.prank(agent);
        se.cancel(id);
        id = accepted(FEE);
        wrong(SessionStatus.Accepted);
        vm.prank(agent);
        se.cancel(id);
        submit(id, true);
        vm.expectRevert(unauthorized(address(this)));
        se.confirm(id);
    }

    function test_settleForDispute() public {
        bytes32 id = accepted(FEE);
        vm.expectRevert(unauthorized(address(this)));
        se.settleForDispute(id);
        wrong(SessionStatus.Accepted);
        vm.prank(address(dm));
        se.settleForDispute(id);
        submit(id, false);
        vm.startPrank(address(dm));
        se.settleForDispute(id);
        assertEq(uint8(statusOf(id)), uint8(SessionStatus.Settled));
        se.settleForDispute(id); // idempotent
        vm.stopPrank();
        assertEq(token.balanceOf(address(ev)), 850e18);
    }

    function test_pause_blocks_only_new() public {
        bytes32 open = post(FEE);
        bytes32 acc = accepted(FEE);
        bytes32 sub = submitted(FEE);
        vm.prank(guardian);
        se.pauseNew();
        SessionRequest memory r = request(FEE);
        vm.prank(agent);
        vm.expectRevert(PausableNew.NewWorkIsPaused.selector);
        se.postRequest(r);
        vm.prank(miner);
        vm.expectRevert(PausableNew.NewWorkIsPaused.selector);
        se.accept(open);
        vm.prank(agent);
        se.cancel(open);
        submit(acc, true);
        vm.startPrank(agent);
        se.confirm(acc);
        se.confirm(sub);
    }

    function test_replay_across_chain_contract_session() public {
        bytes32 id = accepted(FEE);
        WorkResult memory r = result(1);
        vm.chainId(999);
        bytes memory otherChain = sign(minerKey, se.resultDigest(id, r));
        vm.chainId(31337);
        SessionEscrow se2 = new SessionEscrow(gov, guardian, token, mr, pr, ev, SessionEscrow.Params(1 days, 10 minutes));
        bytes memory otherContract = sign(minerKey, se2.resultDigest(id, r));
        bytes memory otherSession = sign(minerKey, se.resultDigest(keccak256("x"), r));
        vm.startPrank(miner);
        vm.expectRevert(SessionEscrow.InvalidSignature.selector);
        se.submitResult(id, r, "", otherChain);
        vm.expectRevert(SessionEscrow.InvalidSignature.selector);
        se.submitResult(id, r, "", otherContract);
        vm.expectRevert(SessionEscrow.InvalidSignature.selector);
        se.submitResult(id, r, "", otherSession);
    }

    function test_erc1271_agent() public {
        Wallet1271 w = new Wallet1271(agent);
        token.transfer(address(w), FEE);
        w.exec(address(token), abi.encodeCall(token.approve, (address(se), FEE)));
        SessionRequest memory r = request(FEE);
        r.agent = address(w);
        bytes32 id = abi.decode(w.exec(address(se), abi.encodeCall(se.postRequest, (r))), (bytes32));
        vm.prank(miner);
        se.accept(id);
        submit(id, true);
        assertTrue(pr.proofOf(id).coSigned);
        w.exec(address(se), abi.encodeCall(se.confirm, (id)));
        assertEq(uint8(statusOf(id)), uint8(SessionStatus.Settled));
    }
}
