// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";

contract EarningsVaultTest is CoreBase {
    uint256 constant FEE = 1000e18;

    function test_roles() public {
        vm.expectRevert(unauthorized(address(this)));
        ev.split(0, miner, agent, agent, agent, 1, 0, 0);
        vm.expectRevert(unauthorized(address(this)));
        ev.setFrozen(0, true);
        vm.expectRevert(unauthorized(address(this)));
        ev.clear(0);
        vm.expectRevert(unauthorized(address(this)));
        ev.refund(0, 0);
        vm.startPrank(address(dm));
        vm.expectRevert(EarningsVault.UnknownWork.selector);
        ev.setFrozen(0, true);
        vm.expectRevert(EarningsVault.UnknownWork.selector);
        ev.clear(0);
        vm.expectRevert(EarningsVault.UnknownWork.selector);
        ev.refund(0, 0);
        vm.expectRevert(EarningsVault.UnknownWork.selector);
        ev.releaseExposure(0);
        vm.stopPrank();
        bytes32 id = settled(FEE);
        vm.startPrank(address(se));
        vm.expectRevert(EarningsVault.AlreadySplit.selector);
        ev.split(id, miner, agent, agent, agent, 1, 0, 0);
        vm.expectRevert(EarningsVault.ZeroAmount.selector);
        ev.split(keccak256("n"), miner, agent, agent, agent, 0, 0, 0);
    }

    function testFuzz_split_sums(uint128 amount, uint16 minerBps, uint16 auditBps, bool withVerifiers) public {
        uint256 a = bound(amount, 1, 500_000_000e18);
        uint256 mb = bound(minerBps, 7000, 9500);
        uint256 ab = bound(auditBps, 0, 10_000 - mb);
        vm.prank(gov);
        ev.setParams(EarningsVault.Params(mb, ab, 10_000 - mb - ab));
        uint32 version = ev.splitVersion();
        assertEq(version, 1);
        assertEq(ev.splitAt(0).minerBps, 8_500); // work already running keeps this one
        if (withVerifiers) {
            for (uint256 i = 1; i <= 3; ++i) {
                address v = vm.addr(7000 + i);
                fund(v, 25_000e18);
                vm.prank(gov);
                vr.setApproved(v, true);
                vm.prank(v);
                vr.register(v, 25_000e18);
            }
        }
        token.transfer(address(se), a);
        uint256 vrBefore = token.balanceOf(address(vr));
        vm.startPrank(address(se));
        token.approve(address(ev), a);
        (uint256 m, uint256 au, uint256 n) = ev.split(keccak256("w"), miner, agent, agent, agent, a, 0, version);
        vm.stopPrank();
        assertEq(m + au + n, a);
        assertGe(m, a * mb / 10_000);
        assertEq(token.balanceOf(address(ev)), m);
        assertEq(ev.totalHeld(), m);
        assertEq(token.balanceOf(address(se)), 0);
        assertEq(token.balanceOf(address(pool)) + token.balanceOf(address(vr)) - vrBefore, au + n);
    }

    function test_withdraw_gating() public {
        bytes32 id = settled(FEE);
        (address m, address a, uint256 gross, uint256 held, uint64 at_, bool f, bool w, bool r) = ev.earningOf(id);
        assertEq(m, miner);
        assertEq(a, agent);
        assertEq(gross, FEE);
        assertEq(held, 850e18);
        assertEq(at_, T0 + 7 days);
        assertFalse(f || w || r);
        vm.warp(T0 + 7 days);
        vm.expectRevert(EarningsVault.NotReleasable.selector);
        ev.withdraw(id);
        vm.expectRevert(EarningsVault.NotReleasable.selector);
        ev.releaseExposure(id);
        vm.warp(T0 + 7 days + 1);
        vm.prank(address(dm));
        ev.setFrozen(id, true);
        vm.expectRevert(EarningsVault.NotReleasable.selector);
        ev.withdraw(id);
        vm.expectRevert(EarningsVault.NotReleasable.selector);
        ev.releaseExposure(id);
        vm.prank(address(dm));
        ev.setFrozen(id, false);
        ev.releaseExposure(id);
        assertEq(mr.activeWorkOf(miner), 0);
        vm.expectRevert(EarningsVault.AlreadyReleased.selector);
        ev.releaseExposure(id);
        ev.withdraw(id);
        assertEq(token.balanceOf(miner), 850e18);
        vm.expectRevert(EarningsVault.NotReleasable.selector);
        ev.withdraw(id);
        assertEq(ev.totalHeld(), 0);
    }

    function test_withdrawMany_skips() public {
        bytes32[] memory ids = new bytes32[](4);
        ids[0] = settled(FEE);
        ids[1] = settled(FEE);
        ids[2] = keccak256("unknown");
        ids[3] = ids[0];
        vm.prank(address(dm));
        ev.setFrozen(ids[1], true);
        vm.warp(T0 + 8 days);
        ev.withdrawMany(ids);
        assertEq(token.balanceOf(miner), 850e18);
        assertEq(mr.activeWorkOf(miner), 1);
    }

    function test_clear_pays_early_but_keeps_stake_locked() public {
        bytes32 id = settled(FEE);
        vm.prank(address(dm));
        ev.clear(id);
        ev.withdraw(id);
        assertEq(token.balanceOf(miner), 850e18);
        assertEq(mr.activeWorkOf(miner), 1);
        (,,, uint64 windowEnd, bool closed) = ev.workOf(id);
        assertEq(windowEnd, T0 + 7 days);
        assertFalse(closed);
        vm.warp(T0 + 7 days + 1);
        ev.releaseExposure(id);
        assertEq(mr.activeWorkOf(miner), 0);
        assertEq(mr.lockedExposureOf(miner), 0);
    }

    function test_refund() public {
        bytes32 id = settled(FEE);
        settled(FEE); // somebody else's money must not be touched
        vm.startPrank(address(dm));
        ev.setFrozen(id, true);
        vm.expectRevert(EarningsVault.ExtraNotReceived.selector);
        ev.refund(id, 150e18);
        vm.stopPrank();
        token.transfer(address(ev), 150e18);
        uint256 before = token.balanceOf(agent);
        vm.prank(address(dm));
        assertEq(ev.refund(id, 150e18), FEE);
        assertEq(token.balanceOf(agent) - before, FEE);
        assertEq(ev.totalHeld(), 850e18);
        assertEq(token.balanceOf(address(ev)), 850e18);
        assertEq(mr.activeWorkOf(miner), 1);
        assertEq(mr.lockedExposureOf(miner), FEE);
        vm.prank(address(dm));
        vm.expectRevert(EarningsVault.AlreadyRefunded.selector);
        ev.refund(id, 0);
        vm.warp(T0 + 30 days);
        vm.expectRevert(EarningsVault.NotReleasable.selector);
        ev.withdraw(id);
    }

    function test_refund_after_early_withdrawal() public {
        bytes32 id = settled(FEE);
        vm.prank(address(dm));
        ev.clear(id);
        ev.withdraw(id);
        vm.startPrank(address(dm));
        ev.setFrozen(id, true);
        uint256 slashed = mr.slashAll(miner, id, address(ev));
        assertEq(ev.refund(id, slashed), STAKE);
        assertEq(token.balanceOf(address(ev)), 0);
        assertEq(mr.activeWorkOf(miner), 0);
    }

    function test_refund_nothing_left() public {
        bytes32 id = settled(FEE);
        vm.prank(address(dm));
        ev.clear(id);
        ev.withdraw(id);
        vm.prank(address(dm));
        assertEq(ev.refund(id, 0), 0);
    }
}
