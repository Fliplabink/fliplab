// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";

contract ComputeChannelTest is CoreBase {
    uint256 constant DEP = 1000e18;

    function wrong(ChannelStatus s) internal {
        vm.expectRevert(abi.encodeWithSelector(ComputeChannel.WrongStatus.selector, s));
    }

    function sigA(ChannelState memory s) internal view returns (bytes memory) {
        return sign(agentKey, cc.stateDigest(s));
    }

    function sigM(ChannelState memory s, WorkResult memory r) internal view returns (bytes memory) {
        return sign(minerKey, cc.closeDigest(s.channelId, s.nonce, s.cumulativeAmount, r));
    }

    function closeM(ChannelState memory s) internal {
        bytes memory a = sigA(s);
        vm.prank(miner);
        cc.closeByMiner(s, result(s.turnCount), a);
    }

    function challenge(address who, ChannelState memory s, WorkResult memory r) internal {
        bytes memory a = sigA(s);
        vm.prank(who);
        cc.challengeClose(s, r, a);
    }

    function empty() internal pure returns (WorkResult memory r) {}

    function paidOf(bytes32 id) internal view returns (uint256 gross) {
        (,, gross,,,,,) = ev.earningOf(id);
    }

    function test_open() public {
        bytes32 id = openChan(DEP);
        assertEq(id, keccak256(abi.encode(block.chainid, address(cc), agent, uint256(0))));
        (address a, address s, address m, bytes32 h, uint256 d, uint64 e, ChannelStatus st, uint256 n, uint256 c, uint64 ce) =
            cc.channelOf(id);
        assertEq(a, agent);
        assertEq(s, agent);
        assertEq(m, miner);
        assertEq(h, MODEL);
        assertEq(d, DEP);
        assertEq(e, T0 + 1 days);
        assertEq(uint8(st), uint8(ChannelStatus.Open));
        assertEq(n + c + ce, 0);
        assertEq(mr.activeWorkOf(miner), 1);
        assertFalse(cc.isVaultChannel(id));
    }

    function test_open_reverts() public {
        vm.startPrank(agent);
        vm.expectRevert(ComputeChannel.ZeroAmount.selector);
        cc.openChannel(miner, MODEL, 0, uint64(T0 + 1));
        vm.expectRevert(ComputeChannel.BadExpiry.selector);
        cc.openChannel(miner, MODEL, 1, uint64(T0));
        vm.expectRevert(ComputeChannel.BadExpiry.selector);
        cc.openChannel(miner, MODEL, 1, uint64(T0 + 30 days + 1));
        vm.expectRevert(ComputeChannel.ModelNotServed.selector);
        cc.openChannel(miner, keccak256("no"), 1, uint64(T0 + 1));
        vm.expectRevert(unauthorized(agent));
        cc.openChannelFor(agent, agent, miner, MODEL, 1, uint64(T0 + 1));
        vm.stopPrank();
        vm.prank(address(dm));
        mr.setSuspended(miner, true);
        vm.prank(agent);
        vm.expectRevert(MinerRegistry.Suspended.selector);
        cc.openChannel(miner, MODEL, 1, uint64(T0 + 1));
        vm.prank(guardian);
        cc.pauseNew();
        vm.prank(agent);
        vm.expectRevert(PausableNew.NewWorkIsPaused.selector);
        cc.openChannel(miner, MODEL, 1, uint64(T0 + 1));
    }

    function test_topUp() public {
        bytes32 id = openChan(DEP);
        vm.expectRevert(unauthorized(address(this)));
        cc.topUp(id, 1);
        vm.startPrank(agent);
        vm.expectRevert(ComputeChannel.ZeroAmount.selector);
        cc.topUp(id, 0);
        cc.topUp(id, 5);
        (,,,, uint256 d,,,,,) = cc.channelOf(id);
        assertEq(d, DEP + 5);
        vm.warp(T0 + 1 days);
        vm.expectRevert(ComputeChannel.BadExpiry.selector);
        cc.topUp(id, 5);
        cc.closeByAgent(id);
        wrong(ChannelStatus.Closing);
        cc.topUp(id, 5);
        vm.stopPrank();
    }

    function test_cooperative_by_miner_settles_now() public {
        bytes32 id = openChan(DEP);
        ChannelState memory s = state(id, 3, 400e18, 3);
        bytes memory a = sigA(s);
        bytes memory m = sigM(s, result(3));
        vm.prank(miner);
        cc.closeCooperative(s, result(3), a, m);
        assertEq(uint8(chanStatus(id)), uint8(ChannelStatus.Settled));
        assertEq(token.balanceOf(agent), 1_000_000e18 - 400e18);
        assertEq(paidOf(id), 400e18);
        assertTrue(pr.proofOf(id).isChannel);
        assertEq(pr.proofOf(id).result.turns, 3);
        assertEq(token.balanceOf(address(cc)), 0);
        wrong(ChannelStatus.Settled);
        vm.prank(miner);
        cc.closeCooperative(s, result(3), a, m);
        vm.warp(T0 + 8 days);
        ev.withdraw(id);
        assertEq(mr.activeWorkOf(miner), 0);
    }

    /// The miner signs the amount too, so its signature does not fit a cheaper state, and the real one settles for anybody.
    function test_cooperative_by_buyer_cannot_underpay() public {
        bytes32 id = openChan(DEP);
        ChannelState memory real = state(id, 3, 400e18, 3);
        bytes memory m = sigM(real, result(3));
        ChannelState memory cheap = state(id, 3, 1, 3);
        bytes memory a = sigA(cheap);
        vm.prank(agent);
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        cc.closeCooperative(cheap, result(3), a, m);
        a = sigA(real);
        vm.prank(stranger);
        cc.closeCooperative(real, result(3), a, m);
        assertEq(paidOf(id), 400e18);
    }

    function test_cooperative_by_buyer_while_closing() public {
        bytes32 id = openChan(DEP);
        vm.prank(agent);
        cc.closeByAgent(id);
        ChannelState memory s = state(id, 3, 400e18, 3);
        bytes memory a = sigA(s);
        bytes memory m = sigM(s, result(3));
        challenge(miner, state(id, 2, 400e18, 3), result(3));
        ChannelState memory old = state(id, 5, 300e18, 3); // worth less
        bytes memory oa = sigA(old);
        bytes memory om = sigM(old, result(3));
        vm.expectRevert(ComputeChannel.StaleState.selector);
        cc.closeCooperative(old, result(3), oa, om);
        old = state(id, 1, 400e18, 3); // same amount, older
        oa = sigA(old);
        om = sigM(old, result(3));
        vm.expectRevert(ComputeChannel.StaleState.selector);
        cc.closeCooperative(old, result(3), oa, om);
        vm.warp(T0 + 24 hours + 1);
        vm.prank(agent);
        cc.closeCooperative(s, result(3), a, m);
        assertEq(paidOf(id), 400e18);
    }

    function test_cooperative_zero_refunds_everything() public {
        bytes32 id = openChan(DEP);
        ChannelState memory s = ChannelState(id, 0, 0, 0, 0);
        bytes memory a = sigA(s);
        bytes memory m = sigM(s, empty());
        vm.prank(miner);
        cc.closeCooperative(s, empty(), a, m);
        assertEq(uint8(chanStatus(id)), uint8(ChannelStatus.Refunded));
        assertEq(token.balanceOf(agent), 1_000_000e18);
        assertFalse(pr.exists(id));
        assertEq(mr.activeWorkOf(miner), 0);
    }

    function test_cooperative_bad_inputs() public {
        bytes32 id = openChan(DEP);
        ChannelState memory s = state(id, 1, DEP + 1, 1);
        bytes memory a = sigA(s);
        bytes memory m = sigM(s, result(1));
        vm.expectRevert(abi.encodeWithSelector(ComputeChannel.ExceedsDeposit.selector, DEP + 1, DEP));
        cc.closeCooperative(s, result(1), a, m);
        s = state(id, 1, 5, 1);
        a = sigA(s);
        m = sigM(s, result(1));
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        cc.closeCooperative(s, result(1), m, m);
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        cc.closeCooperative(s, result(1), a, a);
        WorkResult memory r = result(1);
        r.flopsUsed++;
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        cc.closeCooperative(s, r, a, m);
        r = result(2); // turns differ from the state
        m = sigM(s, r);
        vm.expectRevert(ComputeChannel.BadResult.selector);
        cc.closeCooperative(s, r, a, m);
        wrong(ChannelStatus.None);
        cc.closeCooperative(state(keccak256("x"), 1, 5, 1), r, a, m);
    }

    function test_closeByMiner_then_finalize() public {
        bytes32 id = openChan(DEP);
        closeM(state(id, 5, 200e18, 5));
        vm.warp(T0 + 24 hours);
        vm.expectRevert(abi.encodeWithSelector(ComputeChannel.ChallengeRunning.selector, T0 + 24 hours));
        cc.finalizeClose(id);
        vm.warp(T0 + 24 hours + 1);
        ChannelState memory s = state(id, 6, 300e18, 6);
        bytes memory a = sigA(s);
        vm.prank(miner);
        cc.challengeClose(s, result(6), a); // late, but nobody has finalized
        vm.prank(stranger);
        cc.finalizeClose(id);
        assertEq(paidOf(id), 300e18);
        assertEq(token.balanceOf(agent), 1_000_000e18 - 300e18);
        wrong(ChannelStatus.Settled);
        cc.finalizeClose(id);
    }

    function test_closeByMiner_reverts() public {
        bytes32 id = openChan(DEP);
        ChannelState memory s = state(id, 1, 5, 1);
        bytes memory a = sigA(s);
        vm.expectRevert(unauthorized(address(this)));
        cc.closeByMiner(s, result(1), a);
        vm.startPrank(miner);
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        cc.closeByMiner(s, result(1), "");
        vm.expectRevert(ComputeChannel.BadResult.selector);
        cc.closeByMiner(s, empty(), a);
        s.cumulativeAmount = 0;
        vm.expectRevert(ComputeChannel.ZeroAmount.selector);
        cc.closeByMiner(s, result(1), a);
    }

    function test_closeByAgent_silent_miner_full_refund() public {
        bytes32 id = openChan(DEP);
        vm.expectRevert(unauthorized(address(this)));
        cc.closeByAgent(id);
        vm.prank(agent);
        cc.closeByAgent(id);
        vm.warp(T0 + 24 hours + 1);
        cc.finalizeClose(id);
        assertEq(uint8(chanStatus(id)), uint8(ChannelStatus.Refunded));
        assertEq(token.balanceOf(agent), 1_000_000e18);
        assertEq(mr.activeWorkOf(miner), 0);
    }

    function test_miner_answers_agent_close() public {
        bytes32 id = openChan(DEP);
        vm.prank(agent);
        cc.closeByAgent(id);
        challenge(miner, state(id, 4, 250e18, 4), result(4));
        (bool attached,) = cc.resultOf(id);
        assertTrue(attached);
        vm.warp(T0 + 24 hours + 1);
        cc.finalizeClose(id);
        assertEq(paidOf(id), 250e18);
        assertTrue(pr.exists(id));
    }

    function test_challenge_reverts() public {
        bytes32 id = openChan(DEP);
        ChannelState memory s = state(id, 4, 250e18, 4);
        bytes memory a = sigA(s);
        wrong(ChannelStatus.Open);
        vm.prank(miner);
        cc.challengeClose(s, result(4), a);
        closeM(s);
        vm.expectRevert(unauthorized(address(this)));
        cc.challengeClose(s, result(4), a);
        vm.prank(miner);
        vm.expectRevert(ComputeChannel.StaleState.selector);
        cc.challengeClose(s, result(4), a);
        s = state(id, 9, 0, 0);
        a = sigA(s);
        vm.prank(agent);
        vm.expectRevert(ComputeChannel.ZeroAmount.selector);
        cc.challengeClose(s, empty(), a);
        s = state(id, 9, 300e18, 5);
        a = sigA(s);
        vm.prank(miner);
        vm.expectRevert(ComputeChannel.BadResult.selector);
        cc.challengeClose(s, empty(), a);
    }

    /// The buyer signs states alone, so a late state with a higher nonce and a lower amount must not win.
    function test_buyer_cannot_lower_the_amount() public {
        bytes32 id = openChan(DEP);
        closeM(state(id, 5, 200e18, 5));
        ChannelState memory cheat = state(id, 100, 1, 1);
        bytes memory a = sigA(cheat);
        vm.prank(agent);
        vm.expectRevert(ComputeChannel.StaleState.selector);
        cc.challengeClose(cheat, empty(), a);
        // other order: cheat first, real state second
        id = openChan(DEP);
        vm.prank(agent);
        cc.closeByAgent(id);
        challenge(agent, state(id, 100, 1, 1), empty());
        challenge(miner, state(id, 5, 200e18, 5), result(5));
        vm.warp(T0 + 25 hours);
        cc.finalizeClose(id);
        assertEq(paidOf(id), 200e18);
    }

    /// A buyer-posted state must not create or replace a proof the miner can be slashed for.
    function test_buyer_state_never_becomes_a_proof() public {
        bytes32 id = openChan(DEP);
        vm.prank(agent);
        cc.closeByAgent(id);
        ChannelState memory s = state(id, 7, 10e18, 7);
        s.transcriptRoot = keccak256("made up");
        WorkResult memory fake = result(7);
        fake.transcriptRoot = s.transcriptRoot;
        challenge(agent, s, fake);
        uint256 snap = vm.snapshotState();
        vm.warp(T0 + 25 hours);
        cc.finalizeClose(id);
        assertFalse(pr.exists(id));
        assertEq(paidOf(id), 10e18);
        ev.withdraw(id); // nothing to dispute, payable at once
        assertEq(token.balanceOf(miner), 85e17);
        assertEq(mr.activeWorkOf(miner), 0);

        // the miner may still attach its own, even for a smaller state; the amount stays
        vm.revertToState(snap);
        challenge(miner, state(id, 6, 9e18, 6), result(6));
        // and the buyer raising again keeps the miner's result
        challenge(agent, state(id, 8, 11e18, 8), fake);
        vm.warp(T0 + 25 hours);
        cc.finalizeClose(id);
        assertEq(paidOf(id), 11e18);
        assertEq(pr.proofOf(id).result.turns, 6);
        assertEq(pr.proofOf(id).result.transcriptRoot, keccak256("root"));
    }

    function test_releaseByMiner() public {
        bytes32 id = openChan(DEP);
        vm.expectRevert(unauthorized(address(this)));
        cc.releaseByMiner(id);
        vm.prank(miner);
        cc.releaseByMiner(id);
        assertEq(token.balanceOf(agent), 1_000_000e18);
        wrong(ChannelStatus.Refunded);
        vm.prank(miner);
        cc.releaseByMiner(id);
        id = openChan(DEP);
        closeM(state(id, 5, 200e18, 5));
        vm.prank(miner);
        cc.releaseByMiner(id);
        assertEq(token.balanceOf(agent), 1_000_000e18);
        assertEq(mr.activeWorkOf(miner), 0);
    }

    function test_expire() public {
        bytes32 id = openChan(DEP);
        vm.prank(gov);
        cc.setParams(ComputeChannel.Params(6 hours, 30 days)); // running channels keep their terms
        vm.warp(T0 + 1 days + 24 hours);
        vm.expectRevert(ComputeChannel.NotExpired.selector);
        cc.expire(id);
        vm.warp(T0 + 1 days + 24 hours + 1);
        cc.expire(id);
        assertEq(token.balanceOf(agent), 1_000_000e18);
        assertEq(mr.activeWorkOf(miner), 0);
    }

    function test_pause_never_blocks_exit() public {
        bytes32 a = openChan(DEP);
        bytes32 b = openChan(DEP);
        vm.prank(guardian);
        cc.pauseNew();
        vm.prank(agent);
        vm.expectRevert(PausableNew.NewWorkIsPaused.selector);
        cc.topUp(a, 1);
        closeM(state(a, 1, 1e18, 1));
        vm.prank(agent);
        cc.closeByAgent(b);
        vm.warp(T0 + 25 hours);
        cc.finalizeClose(a);
        cc.finalizeClose(b);
        assertEq(token.balanceOf(agent), 1_000_000e18 - 1e18);
    }

    function test_replay() public {
        bytes32 id = openChan(DEP);
        bytes32 id2 = openChan(DEP);
        ChannelState memory s = state(id, 1, 5e18, 1);
        vm.chainId(999);
        bytes memory otherChain = sigA(s);
        vm.chainId(31337);
        ComputeChannel cc2 = new ComputeChannel(gov, guardian, token, mr, pr, ev, ComputeChannel.Params(24 hours, 30 days));
        bytes memory otherContract = sign(agentKey, cc2.stateDigest(s));
        bytes memory otherChannel = sigA(state(id2, 1, 5e18, 1));
        vm.startPrank(miner);
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        cc.closeByMiner(s, result(1), otherChain);
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        cc.closeByMiner(s, result(1), otherContract);
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        cc.closeByMiner(s, result(1), otherChannel);
    }

    /// A contract could withdraw its approval of states it already used. Keys with an EIP-7702 delegation stay welcome.
    function test_signer_must_be_a_key() public {
        Wallet1271 w = new Wallet1271(agent);
        vm.prank(address(w));
        vm.expectRevert(ComputeChannel.SignerMustBeKey.selector);
        cc.openChannel(miner, MODEL, DEP, uint64(T0 + 1 days));
        vm.etch(agent, abi.encodePacked(hex"ef0100", address(w)));
        closeM(state(openChan(DEP), 1, 7e18, 1));
    }

    function testFuzz_never_pays_above_deposit(uint96 dep, uint128 c1, uint128 c2, uint64 n1, uint64 n2) public {
        uint256 d = bound(dep, 1, 900_000e18);
        bytes32 id = openChan(d);
        ChannelState memory s1 = state(id, n1, bound(c1, 1, d * 2), 1);
        ChannelState memory s2 = state(id, n2, bound(c2, 1, d * 2), 2);
        bytes memory a1 = sigA(s1);
        bytes memory a2 = sigA(s2);
        vm.prank(miner);
        try cc.closeByMiner(s1, result(1), a1) {}
        catch {
            assertGt(s1.cumulativeAmount, d);
            vm.prank(agent);
            cc.closeByAgent(id);
        }
        vm.prank(miner);
        try cc.challengeClose(s2, result(2), a2) {} catch {}
        vm.warp(block.timestamp + 25 hours);
        cc.finalizeClose(id);
        uint256 want;
        if (s1.cumulativeAmount <= d) want = s1.cumulativeAmount;
        if (s2.cumulativeAmount <= d && s2.cumulativeAmount > want) want = s2.cumulativeAmount;
        assertEq(paidOf(id), want);
        assertEq(token.balanceOf(agent), 1_000_000e18 - want);
        assertEq(token.balanceOf(address(cc)), 0);
    }
}
