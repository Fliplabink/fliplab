// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Fixture} from "../integration/Fixture.sol";
import {RewardReserve} from "../../src/RewardReserve.sol";
import {StakingPool} from "../../src/StakingPool.sol";
import {Bounded} from "../../src/base/Bounded.sol";
import {Wired} from "../../src/base/Wired.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Hashes} from "@openzeppelin/contracts/utils/cryptography/Hashes.sol";

contract RewardReserveTest is Fixture {
    uint256 constant DAILY = 100_000e18;
    uint256 constant ERA = 730 days;
    uint256 start;

    function setUp() public override {
        super.setUp();
        start = reserve.startTime();
    }

    function _node(uint256 epoch, address who, uint256 amount) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(epoch, who, amount))));
    }

    function test_HalvingTableAtEraBoundaries() public {
        uint256[7] memory rates =
            [DAILY, DAILY / 2, DAILY / 4, DAILY / 8, DAILY / 16, DAILY / 32, DAILY / 32];
        uint256 total;
        for (uint256 era; era < 7; ++era) {
            vm.warp(start + era * ERA);
            assertEq(reserve.currentEra(), era);
            assertEq(reserve.currentDailyRelease(), rates[era]);
            assertEq(reserve.scheduledUpTo(start + era * ERA), total);
            if (era > 0) {
                vm.warp(start + era * ERA - 1);
                assertEq(reserve.currentEra(), era - 1);
            }
            assertEq(reserve.scheduledUpTo(start + era * ERA + 1 days), total + rates[era]);
            total += rates[era] * 730;
        }
        assertEq(reserve.scheduledUpTo(start + 40 * ERA) - reserve.scheduledUpTo(start + 39 * ERA), rates[6] * 730);
    }

    function testFuzz_ScheduleIsMonotonicAndAdditive(uint256 a, uint256 b) public view {
        a = bound(a, 0, 50 * ERA);
        b = bound(b, a, 50 * ERA);
        uint256 x = reserve.scheduledUpTo(start + a);
        uint256 y = reserve.scheduledUpTo(start + b);
        assertGe(y, x);
        assertLe(y - x, (DAILY * (b - a)) / 1 days + 1);
        assertGe(y - x + 1, (DAILY / 32 * (b - a)) / 1 days);
    }

    function testFuzz_ReleaseNeverExceedsBalance(uint256 funding, uint256 elapsed, bool withStakers) public {
        funding = bound(funding, 0, 200_000_000e18);
        elapsed = bound(elapsed, 0, 10 * ERA);
        if (funding > 0) token.transfer(address(reserve), funding);
        if (withStakers) {
            vm.prank(agent);
            staking.stake(100e18);
        }
        vm.warp(start + elapsed);
        uint256 due = reserve.scheduledUpTo(vm.getBlockTimestamp());
        uint256 released = reserve.release();
        assertLe(released, funding);
        assertLe(released, due);
        uint256 gross = due < funding ? due : funding;
        assertEq(released, withStakers ? gross : gross - (gross * 500) / 10_000);
        assertEq(reserve.epochBudget() + reserve.reserveBalance() + (withStakers ? (gross * 500) / 10_000 : 0), funding);
        assertEq(reserve.release(), 0, "nothing more is due in the same second");
    }

    function test_ShortfallIsNotOwedLater() public {
        vm.warp(start + 10 days);
        assertEq(reserve.release(), 0);
        token.transfer(address(reserve), 10 * DAILY);
        assertEq(reserve.release(), 0);
        vm.warp(start + 11 days);
        assertEq(reserve.release(), DAILY - DAILY / 20); // no stakers: their 5% stays
    }

    function test_StakersGetFivePercent() public {
        token.approve(address(reserve), 100 * DAILY);
        reserve.fund(100 * DAILY);
        vm.expectRevert(RewardReserve.ZeroAmount.selector);
        reserve.fund(0);
        vm.prank(agent);
        staking.stake(300e18);
        vm.prank(stranger);
        staking.stake(100e18);
        vm.warp(start + 1 days);
        assertEq(reserve.release(), DAILY);
        assertEq(staking.earned(agent), 3_750e18);
        assertEq(staking.earned(stranger), 1_250e18);
        assertEq(reserve.epochBudget(), DAILY * 95 / 100);
    }

    function _releaseOneDay() internal {
        token.transfer(address(reserve), 100 * DAILY);
        vm.warp(start + 1 days);
        reserve.release();
    }

    function test_RootLifecycle() public {
        _releaseOneDay();
        bytes32 a = _node(0, agent, 60e18);
        bytes32 b = _node(0, miner, 40e18);
        bytes32 root = Hashes.commutativeKeccak256(a, b);
        vm.expectRevert(RewardReserve.OnlyRewardSigner.selector);
        reserve.postRoot(0, root, 100e18, "u");
        vm.startPrank(rewardSigner);
        vm.expectRevert(RewardReserve.EpochNotFinished.selector);
        reserve.postRoot(1, root, 100e18, "u");
        vm.expectRevert(RewardReserve.BadRoot.selector);
        reserve.postRoot(0, 0, 100e18, "u");
        vm.expectRevert(RewardReserve.BadRoot.selector);
        reserve.postRoot(0, root, 100e18, string(new bytes(513)));
        vm.expectRevert(RewardReserve.ZeroAmount.selector);
        reserve.postRoot(0, root, 0, "u");
        vm.expectRevert(abi.encodeWithSelector(RewardReserve.OverBudget.selector, 95_001e18, 95_000e18));
        reserve.postRoot(0, root, 95_001e18, "u");
        reserve.postRoot(0, root, 100e18, "u");
        vm.expectRevert(RewardReserve.RootExists.selector);
        reserve.postRoot(0, root, 100e18, "u");
        vm.stopPrank();
        assertEq(reserve.epochBudget(), 94_900e18);

        bytes32[] memory proof = new bytes32[](1);
        proof[0] = b;
        vm.expectRevert(RewardReserve.NotClaimableYet.selector);
        reserve.claim(0, agent, 60e18, proof);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        vm.expectRevert(RewardReserve.BadProof.selector);
        reserve.claim(0, agent, 61e18, proof);
        uint256 before = token.balanceOf(agent);
        reserve.claim(0, agent, 60e18, proof);
        assertEq(token.balanceOf(agent) - before, 60e18);
        assertTrue(reserve.claimed(0, agent));
        vm.expectRevert(RewardReserve.AlreadyClaimed.selector);
        reserve.claim(0, agent, 60e18, proof);
        vm.expectRevert(RewardReserve.NoRoot.selector);
        reserve.claim(5, agent, 60e18, proof);
        vm.prank(guardian);
        vm.expectRevert(RewardReserve.ChallengeWindowOver.selector);
        reserve.cancelRoot(0, "late");
        assertEq(reserve.owedToRoots(), 40e18);
    }

    function test_CancelAndRepost() public {
        _releaseOneDay();
        bytes32 root = _node(0, agent, 10e18);
        vm.prank(rewardSigner);
        reserve.postRoot(0, root, 10e18, "u");
        vm.expectRevert(RewardReserve.OnlyOwnerOrGuardian.selector);
        reserve.cancelRoot(0, "bad");
        vm.startPrank(guardian);
        vm.expectRevert(RewardReserve.EmptyReason.selector);
        reserve.cancelRoot(0, "");
        vm.expectRevert(RewardReserve.NoRoot.selector);
        reserve.cancelRoot(1, "bad");
        reserve.cancelRoot(0, "bad");
        vm.expectRevert(RewardReserve.RootIsCancelled.selector);
        reserve.cancelRoot(0, "bad");
        vm.stopPrank();
        assertEq(reserve.epochBudget(), 95_000e18);
        assertEq(reserve.owedToRoots(), 0);
        vm.warp(vm.getBlockTimestamp() + 3 days);
        vm.expectRevert(RewardReserve.RootIsCancelled.selector);
        reserve.claim(0, agent, 10e18, new bytes32[](0));
        vm.prank(rewardSigner);
        reserve.postRoot(0, root, 10e18, "u2");
        (,,, bool cancelled) = reserve.rootOf(0);
        assertFalse(cancelled);
    }

    function test_RootCannotPayMoreThanItsTotal() public {
        _releaseOneDay();
        bytes32 a = _node(0, agent, 60e18);
        bytes32 b = _node(0, miner, 60e18);
        vm.prank(rewardSigner);
        reserve.postRoot(0, Hashes.commutativeKeccak256(a, b), 100e18, "u");
        vm.warp(vm.getBlockTimestamp() + 2 days);
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = b;
        reserve.claim(0, agent, 60e18, proof);
        proof[0] = a;
        vm.expectRevert(abi.encodeWithSelector(RewardReserve.OverBudget.selector, 120e18, 100e18));
        reserve.claim(0, miner, 60e18, proof);
    }

    function test_RateChangeAppliesToTheFutureOnly() public {
        token.transfer(address(reserve), 100 * DAILY);
        vm.warp(start + 2 days);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
        reserve.setDailyRelease0(DAILY / 2);
        vm.startPrank(address(governor));
        vm.expectRevert(RewardReserve.OutOfBounds.selector);
        reserve.setDailyRelease0(DAILY * 2 + 1);
        vm.expectRevert(RewardReserve.OutOfBounds.selector);
        reserve.setDailyRelease0(DAILY / 2 - 1);
        vm.expectRevert(RewardReserve.OutOfBounds.selector);
        reserve.setDailyRelease0(0);
        reserve.setDailyRelease0(DAILY / 2);
        vm.stopPrank();
        assertEq(reserve.totalReleased(), 2 * DAILY * 95 / 100, "due part released at the old rate");
        assertEq(reserve.scheduledUpTo(start + 1 days), DAILY, "history is unchanged");
        assertEq(reserve.scheduledUpTo(start + 4 days), 3 * DAILY);
        vm.warp(start + ERA);
        assertEq(reserve.currentDailyRelease(), DAILY / 4);
        assertEq(reserve.scheduledUpTo(start + ERA + 1 days) - reserve.scheduledUpTo(start + ERA), DAILY / 4);
        // Ceiling: 0.1% of supply per day.
        assertEq(reserve.maxDailyRelease(), SUPPLY / 1000);
        vm.startPrank(address(governor));
        for (uint256 i; i < 4; ++i) {
            vm.warp(vm.getBlockTimestamp() + 1);
            reserve.setDailyRelease0(DAILY << i);
        }
        vm.warp(vm.getBlockTimestamp() + 1);
        vm.expectRevert(RewardReserve.OutOfBounds.selector);
        reserve.setDailyRelease0(DAILY * 11);
        vm.stopPrank();
    }

    function test_StartInTheFuture() public {
        RewardReserve r = new RewardReserve(
            address(this),
            guardian,
            address(token),
            rewardSigner,
            uint64(vm.getBlockTimestamp() + 10 days),
            RewardReserve.Params(DAILY, 2 days)
        );
        assertEq(r.currentDailyRelease(), 0);
        assertEq(r.currentEra(), 0);
        assertEq(r.currentEpoch(), 0);
        r.setDailyRelease0(DAILY * 2);
        vm.warp(vm.getBlockTimestamp() + 11 days);
        assertEq(r.scheduledUpTo(vm.getBlockTimestamp()), DAILY * 2);
        token.transfer(address(r), 1e24);
        assertGt(r.release(), 0, "works before the staking pool is wired");
    }

    function test_StartInThePastOwesNothing() public {
        RewardReserve r = new RewardReserve(
            address(this),
            guardian,
            address(token),
            rewardSigner,
            uint64(vm.getBlockTimestamp() - 100 days),
            RewardReserve.Params(DAILY, 2 days)
        );
        token.transfer(address(r), 1e24);
        assertEq(r.release(), 0);
    }

    function test_AdminBounds() public {
        vm.startPrank(address(governor));
        vm.expectRevert(RewardReserve.OutOfBounds.selector);
        reserve.setRootChallengeWindow(1 hours - 1);
        vm.expectRevert(RewardReserve.OutOfBounds.selector);
        reserve.setRootChallengeWindow(14 days + 1);
        reserve.setRootChallengeWindow(1 days);
        vm.expectRevert(Wired.ZeroAddress.selector);
        reserve.setRewardSigner(address(0));
        reserve.setRewardSigner(stranger);
        reserve.setGuardian(stranger);
        vm.expectRevert(Wired.AlreadyWired.selector);
        reserve.wire(stranger);
        vm.stopPrank();
        assertEq(reserve.rewardSigner(), stranger);
        assertEq(reserve.guardian(), stranger);
        vm.expectRevert();
        reserve.setRewardSigner(address(this));
        vm.expectRevert();
        reserve.setGuardian(address(this));
        vm.expectRevert(RewardReserve.OutOfBounds.selector);
        new RewardReserve(
            address(this), guardian, address(token), rewardSigner, 1, RewardReserve.Params(SUPPLY, 2 days)
        );
        vm.expectRevert(Wired.ZeroAddress.selector);
        new RewardReserve(address(this), guardian, address(token), address(0), 1, RewardReserve.Params(1, 2 days));
    }
}

contract StakingPoolTest is Fixture {
    function test_StakeRewardUnstake() public {
        vm.startPrank(agent);
        vm.expectRevert(StakingPool.ZeroAmount.selector);
        staking.stake(0);
        staking.stake(100e18);
        vm.expectRevert(StakingPool.InsufficientStake.selector);
        staking.requestUnstake(101e18);
        vm.expectRevert(StakingPool.ZeroAmount.selector);
        staking.requestUnstake(0);
        vm.expectRevert(StakingPool.NothingPending.selector);
        staking.withdraw();
        assertEq(staking.claim(), 0);
        vm.stopPrank();

        _reward(10e18);
        vm.prank(agent);
        staking.requestUnstake(50e18);
        _reward(10e18);
        assertEq(staking.earned(agent), 20e18);
        assertEq(staking.stakedOf(agent), 50e18);
        (uint256 amount, uint256 at) = staking.pendingUnstakeOf(agent);
        assertEq(amount, 50e18);
        assertEq(at, vm.getBlockTimestamp() + 7 days);

        vm.startPrank(agent);
        staking.requestUnstake(50e18);
        assertEq(staking.totalPending(), 100e18);
        vm.expectRevert(abi.encodeWithSelector(StakingPool.StillLocked.selector, at));
        staking.withdraw();
        vm.warp(at);
        uint256 before = token.balanceOf(agent);
        staking.withdraw();
        assertEq(staking.claim(), 20e18);
        assertEq(token.balanceOf(agent) - before, 120e18);
        vm.stopPrank();
        assertEq(token.balanceOf(address(staking)), 0);

        vm.expectRevert(StakingPool.NoStakers.selector);
        vm.prank(address(reserve));
        staking.notifyReward(1);
    }

    function _reward(uint256 amount) internal {
        token.transfer(address(reserve), amount);
        vm.startPrank(address(reserve));
        token.approve(address(staking), amount);
        staking.notifyReward(amount);
        vm.stopPrank();
    }

    function test_Access() public {
        vm.expectRevert(StakingPool.OnlyRewardReserve.selector);
        staking.notifyReward(1);
        vm.prank(address(reserve));
        vm.expectRevert(StakingPool.ZeroAmount.selector);
        staking.notifyReward(0);
        vm.expectRevert();
        staking.setParams(StakingPool.Params(1 days));
        vm.startPrank(address(governor));
        vm.expectRevert(StakingPool.OutOfBounds.selector);
        staking.setParams(StakingPool.Params(31 days));
        vm.expectRevert(StakingPool.OutOfBounds.selector);
        staking.setParams(StakingPool.Params(1));
        staking.setParams(StakingPool.Params(1 days));
        assertEq(staking.stakerUnstakeDelay(), 1 days);
        vm.expectRevert(Wired.AlreadyWired.selector);
        staking.wire(stranger);
    }

    function testFuzz_RewardsNeverExceedWhatCameIn(uint96 a, uint96 b, uint96 r1, uint96 r2) public {
        uint256 x = bound(a, 1, 1_000_000e18);
        uint256 y = bound(b, 1, 1_000_000e18);
        uint256 p = bound(r1, 1, 100_000e18);
        uint256 q = bound(r2, 1, 100_000e18);
        vm.prank(agent);
        staking.stake(x);
        _reward(p);
        vm.prank(stranger);
        staking.stake(y);
        _reward(q);
        uint256 sum = staking.earned(agent) + staking.earned(stranger);
        assertLe(sum, p + q);
        assertGe(sum + 3, p + q);
    }
}
