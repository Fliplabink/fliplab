// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";

contract SpendVaultTest is CoreBase {
    function setUp() public override {
        super.setUp();
        vm.prank(agent);
        sv.deposit(10_000e18);
        set(limits(5000e18, 1000e18, 3000e18));
    }

    function limits(uint256 total, uint256 chan, uint256 day) internal pure returns (ISpendVault.Limits memory) {
        return ISpendVault.Limits(total, chan, day, uint64(T0 + 20 days), true, true);
    }

    function set(ISpendVault.Limits memory l) internal {
        vm.prank(agent);
        sv.setDelegate(delegate, l, new address[](0), new bytes32[](0));
    }

    function open(uint256 amount) internal returns (bytes32 id) {
        uint64 e = uint64(block.timestamp + 1 days);
        vm.prank(delegate);
        id = sv.openChannel(agent, miner, MODEL, amount, e);
    }

    function test_deposit_withdraw() public {
        assertEq(sv.balanceOf(agent), 10_000e18);
        vm.startPrank(agent);
        vm.expectRevert(SpendVault.ZeroAmount.selector);
        sv.deposit(0);
        vm.expectRevert(SpendVault.ZeroAmount.selector);
        sv.withdraw(0);
        vm.expectRevert(abi.encodeWithSelector(SpendVault.InsufficientBalance.selector, 10_000e18, 10_000e18 + 1));
        sv.withdraw(10_000e18 + 1);
        sv.withdraw(4_000e18);
        assertEq(sv.balanceOf(agent), 6_000e18);
        assertEq(sv.totalBalances(), 6_000e18);
        vm.stopPrank();
        vm.prank(delegate);
        vm.expectRevert(abi.encodeWithSelector(SpendVault.InsufficientBalance.selector, 0, 1));
        sv.withdraw(1);
    }

    function test_setDelegate_validation_and_revoke() public {
        ISpendVault.Limits memory l = limits(1, 1, 1);
        vm.startPrank(agent);
        vm.expectRevert(Wired.ZeroAddress.selector);
        sv.setDelegate(address(0), l, new address[](0), new bytes32[](0));
        vm.expectRevert(SpendVault.ListTooLong.selector);
        sv.setDelegate(delegate, l, new address[](101), new bytes32[](0));
        l.expiry = uint64(T0);
        vm.expectRevert(SpendVault.BadExpiry.selector);
        sv.setDelegate(delegate, l, new address[](0), new bytes32[](0));
        sv.revokeDelegate(delegate);
        vm.expectRevert(SpendVault.DelegateNotActive.selector);
        sv.revokeDelegate(delegate);
        vm.stopPrank();
        assertEq(sv.remaining(agent, delegate), 0);
        assertFalse(sv.isDelegateActive(agent, delegate));
        vm.prank(delegate);
        vm.expectRevert(SpendVault.DelegateNotActive.selector);
        sv.openChannel(agent, miner, MODEL, 1, uint64(T0 + 1));
    }

    function test_channel_lifecycle_and_budget() public {
        vm.prank(gov);
        cc.setParams(ComputeChannel.Params(6 hours, 30 days)); // so that the close falls on the same UTC day
        bytes32 id = open(800e18);
        assertTrue(cc.isVaultChannel(id));
        (address a, address s,,,,,,,,) = cc.channelOf(id);
        assertEq(a, agent);
        assertEq(s, delegate);
        assertEq(sv.balanceOf(agent), 9_200e18);
        assertEq(sv.remaining(agent, delegate), 2_200e18); // day cap binds
        vm.prank(delegate);
        sv.topUpChannel(agent, id, 200e18);
        assertEq(sv.channelFunded(id), 1000e18);
        vm.prank(delegate);
        vm.expectRevert(abi.encodeWithSelector(SpendVault.OverChannelCap.selector, 1000e18 + 1, 1000e18));
        sv.topUpChannel(agent, id, 1);
        // the agent cannot add outside money to a vault channel
        vm.prank(agent);
        vm.expectRevert(unauthorized(agent));
        cc.topUp(id, 1);

        ChannelState memory st = state(id, 1, 300e18, 1);
        bytes memory sig = sign(delegateKey, cc.stateDigest(st));
        bytes memory bad = sign(agentKey, cc.stateDigest(st));
        vm.startPrank(miner);
        vm.expectRevert(ComputeChannel.InvalidSignature.selector);
        cc.closeByMiner(st, result(1), bad); // only the channel signer counts
        cc.closeByMiner(st, result(1), sig);
        vm.stopPrank();
        vm.warp(T0 + 6 hours + 1);
        cc.finalizeClose(id);
        assertEq(sv.balanceOf(agent), 10_000e18 - 300e18);
        (, uint256 spent, uint256 today) = sv.limitsOf(agent, delegate);
        assertEq(spent, 300e18);
        assertEq(today, 1000e18); // the day cap is gross
        // a fraud refund goes back into the vault as well
        vm.startPrank(address(dm));
        mr.slashAll(miner, id, address(this));
        vm.stopPrank();
        token.transfer(address(ev), 45e18);
        vm.prank(address(dm));
        ev.refund(id, 45e18);
        assertEq(sv.balanceOf(agent), 10_000e18);
        (, spent,) = sv.limitsOf(agent, delegate);
        assertEq(spent, 0);
        assertEq(token.balanceOf(address(sv)), sv.totalBalances());
    }

    function test_owner_can_close_after_revoking() public {
        bytes32 id = open(800e18);
        vm.prank(agent);
        sv.revokeDelegate(delegate);
        vm.prank(agent);
        cc.closeByAgent(id);
        vm.warp(T0 + 25 hours);
        cc.finalizeClose(id);
        assertEq(sv.balanceOf(agent), 10_000e18);
    }

    function test_caps() public {
        vm.startPrank(delegate);
        uint64 e = uint64(T0 + 1 days);
        vm.expectRevert(abi.encodeWithSelector(SpendVault.OverChannelCap.selector, 1000e18 + 1, 1000e18));
        sv.openChannel(agent, miner, MODEL, 1000e18 + 1, e);
        vm.expectRevert(SpendVault.ZeroAmount.selector);
        sv.openChannel(agent, miner, MODEL, 0, e);
        for (uint256 i; i < 3; ++i) sv.openChannel(agent, miner, MODEL, 1000e18, e);
        vm.expectRevert(abi.encodeWithSelector(SpendVault.OverDayCap.selector, 3000e18 + 1, 3000e18));
        sv.openChannel(agent, miner, MODEL, 1, e);
        vm.warp((T0 / 1 days + 1) * 1 days); // next UTC day
        e = uint64(block.timestamp + 1 days);
        for (uint256 i; i < 2; ++i) sv.openChannel(agent, miner, MODEL, 1000e18, e);
        assertEq(sv.remaining(agent, delegate), 0);
        vm.expectRevert(abi.encodeWithSelector(SpendVault.OverTotalBudget.selector, 5000e18 + 1, 5000e18));
        sv.openChannel(agent, miner, MODEL, 1, e);
        vm.stopPrank();
        // re-authorising does not reset what was spent
        set(limits(5000e18, 1000e18, 3000e18));
        assertEq(sv.remaining(agent, delegate), 0);
        set(limits(5500e18, 1000e18, 3000e18));
        assertEq(sv.remaining(agent, delegate), 500e18);
    }

    function test_expiry() public {
        vm.startPrank(delegate);
        vm.expectRevert(SpendVault.BadExpiry.selector);
        sv.openChannel(agent, miner, MODEL, 1, uint64(T0 + 20 days + 1));
        vm.warp(T0 + 20 days);
        vm.expectRevert(SpendVault.DelegateNotActive.selector);
        sv.openChannel(agent, miner, MODEL, 1, uint64(T0 + 20 days + 1));
    }

    function test_allow_lists() public {
        ISpendVault.Limits memory l = limits(5000e18, 1000e18, 3000e18);
        l.anyMiner = false;
        l.anyModel = false;
        address[] memory ms = new address[](1);
        bytes32[] memory hs = new bytes32[](1);
        ms[0] = miner;
        hs[0] = MODEL;
        vm.prank(agent);
        sv.setDelegate(delegate, l, ms, hs);
        assertTrue(sv.isMinerAllowed(agent, delegate, miner));
        assertTrue(sv.isModelAllowed(agent, delegate, MODEL));
        bytes32 id = open(1e18);
        vm.startPrank(delegate);
        vm.expectRevert(abi.encodeWithSelector(SpendVault.MinerNotAllowed.selector, stranger));
        sv.openChannel(agent, stranger, MODEL, 1, uint64(T0 + 1));
        vm.expectRevert(abi.encodeWithSelector(SpendVault.ModelNotAllowed.selector, bytes32("x")));
        sv.openChannel(agent, miner, bytes32("x"), 1, uint64(T0 + 1));
        SessionRequest memory r = request(1e18); // names no miner
        vm.expectRevert(abi.encodeWithSelector(SpendVault.MinerNotAllowed.selector, address(0)));
        sv.postRequest(agent, r);
        r.preferredMiner = miner;
        sv.postRequest(agent, r);
        vm.stopPrank();
        // new lists replace old ones, also for top-ups
        vm.prank(agent);
        sv.setDelegate(delegate, l, new address[](0), hs);
        assertFalse(sv.isMinerAllowed(agent, delegate, miner));
        vm.prank(delegate);
        vm.expectRevert(abi.encodeWithSelector(SpendVault.MinerNotAllowed.selector, miner));
        sv.topUpChannel(agent, id, 1);
    }

    function test_topUp_only_own_vault_channels() public {
        bytes32 direct = openChan(1e18);
        vm.prank(delegate);
        vm.expectRevert(SpendVault.NotDelegateChannel.selector);
        sv.topUpChannel(agent, direct, 1);
        bytes32 id = open(1e18);
        ISpendVault.Limits memory l = limits(1e18, 5e18, 1e18);
        vm.prank(agent);
        sv.setDelegate(stranger, l, new address[](0), new bytes32[](0));
        vm.prank(stranger);
        vm.expectRevert(SpendVault.NotDelegateChannel.selector);
        sv.topUpChannel(agent, id, 1);
    }

    function test_session_via_vault() public {
        SessionRequest memory r = request(500e18);
        vm.prank(delegate);
        vm.expectRevert(unauthorized(agent));
        sv.postRequest(stranger, r);
        vm.prank(delegate);
        bytes32 id = sv.postRequest(agent, r);
        assertEq(sv.balanceOf(agent), 9_500e18);
        vm.prank(delegate);
        se.cancel(id);
        assertEq(sv.balanceOf(agent), 10_000e18);
        vm.prank(delegate);
        id = sv.postRequest(agent, r);
        vm.prank(miner);
        se.accept(id);
        vm.warp(T0 + 1 hours);
        se.timeout(id);
        assertEq(sv.balanceOf(agent), 10_000e18);
        r = request(500e18);
        vm.prank(delegate);
        id = sv.postRequest(agent, r);
        vm.prank(miner);
        se.accept(id);
        WorkResult memory w = result(1);
        bytes32 d = se.resultDigest(id, w);
        vm.prank(miner);
        se.submitResult(id, w, sign(delegateKey, d), sign(minerKey, d));
        vm.prank(delegate);
        se.confirm(id);
        vm.startPrank(address(dm));
        ev.refund(id, 0);
        vm.stopPrank();
        assertEq(sv.balanceOf(agent), 10_000e18 - 75e18);
        assertEq(token.balanceOf(address(sv)), sv.totalBalances());
        r.acceptDeadline = uint64(T0 + 21 days);
        vm.prank(delegate);
        vm.expectRevert(SpendVault.BadExpiry.selector);
        sv.postRequest(agent, r);
    }

    function test_creditRefund_guarded() public {
        vm.expectRevert(unauthorized(address(this)));
        sv.creditRefund(agent, delegate, 1);
        vm.prank(address(se));
        vm.expectRevert(SpendVault.RefundNotReceived.selector);
        sv.creditRefund(agent, delegate, 1);
    }

    function test_requestAuthDigest_matches_spec() public view {
        bytes32 dom = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("infer/gateway/v1"), keccak256("1"), block.chainid, address(sv)
            )
        );
        bytes32 h = keccak256(
            abi.encode(
                keccak256("RequestAuth(bytes32 channelId,bytes32 bodyHash,uint256 nonce,uint64 expiresAt)"),
                bytes32("c"), bytes32("b"), uint256(1), uint64(2)
            )
        );
        assertEq(sv.requestAuthDigest(bytes32("c"), bytes32("b"), 1, 2), keccak256(abi.encodePacked("\x19\x01", dom, h)));
    }
}
