// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";

contract MinerRegistryTest is CoreBase {
    address m2;

    function setUp() public override {
        super.setUp();
        m2 = makeAddr("m2");
        fund(m2, 100_000e18);
    }

    function reg(string memory ep, uint256 cap, uint256 stake) internal {
        vm.prank(m2);
        mr.register(ep, models1(), Tier.SOFT, cap, stake);
    }

    function test_register_views() public view {
        assertTrue(mr.isActiveMiner(miner));
        assertTrue(mr.servesModel(miner, MODEL));
        assertFalse(mr.servesModel(miner, keccak256("other")));
        assertEq(uint8(mr.tierOf(miner)), uint8(Tier.SOFT));
        assertEq(uint8(mr.stateOf(miner)), uint8(MinerState.Active));
        assertEq(mr.stakeOf(miner), STAKE);
        assertEq(token.balanceOf(address(mr)), STAKE);
        assertEq(mr.endpointOf(miner), "https://miner.example");
        assertEq(mr.modelsOf(miner).length, 1);
        (uint256 cap, uint256 load, uint256 seen) = mr.capacityOf(miner);
        assertEq(cap, 100);
        assertEq(load, 0);
        assertEq(seen, T0);
        assertEq(mr.requiredStake(100), 10_100e18);
    }

    function test_register_reverts() public {
        vm.expectRevert(abi.encodeWithSelector(MinerRegistry.StakeTooLow.selector, 10_099e18, 10_100e18));
        reg("https://a.b", 100, 10_099e18);
        vm.prank(miner);
        vm.expectRevert(MinerRegistry.AlreadyRegistered.selector);
        mr.register("https://a.b", models1(), Tier.SOFT, 0, STAKE);
        ModelListing[] memory many = new ModelListing[](33);
        vm.prank(m2);
        vm.expectRevert(MinerRegistry.TooManyModels.selector);
        mr.register("https://a.b", many, Tier.SOFT, 0, STAKE);
    }

    function test_endpoint_rules() public {
        string[8] memory bad = [
            "", "https://", "https:///x", "http://miner.example", "ftp://a", "http://127.0.0.1.evil.com", "https://a b", "http://localhostile"
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(MinerRegistry.BadEndpoint.selector);
            reg(bad[i], 0, STAKE);
        }
        bytes memory long = new bytes(201);
        for (uint256 i; i < 201; ++i) {
            long[i] = "a";
        }
        bytes memory pre = "https://";
        for (uint256 i; i < 8; ++i) {
            long[i] = pre[i];
        }
        vm.expectRevert(MinerRegistry.BadEndpoint.selector);
        reg(string(long), 0, STAKE);
        reg("http://127.0.0.1:9999/x", 0, STAKE);
        vm.prank(m2);
        mr.updateMiner("http://localhost", 0);
        vm.chainId(4663);
        vm.prank(m2);
        vm.expectRevert(MinerRegistry.BadEndpoint.selector);
        mr.updateMiner("http://127.0.0.1:9999", 0);
    }

    function test_hardTier() public {
        vm.prank(m2);
        vm.expectRevert(MinerRegistry.HardTierUnavailable.selector);
        mr.register("https://a.b", models1(), Tier.HARD, 0, STAKE);
        Attestor at_ = new Attestor();
        vm.expectRevert(notOwner(address(this)));
        mr.setAttestationVerifier(address(at_));
        vm.prank(gov);
        mr.setAttestationVerifier(address(at_));
        vm.prank(gov);
        vm.expectRevert(Wired.AlreadyWired.selector);
        mr.setAttestationVerifier(address(1));
        vm.prank(m2);
        vm.expectRevert(MinerRegistry.NotAttested.selector);
        mr.register("https://a.b", models1(), Tier.HARD, 0, STAKE);
        at_.set(m2, true);
        vm.prank(m2);
        mr.register("https://a.b", models1(), Tier.HARD, 0, STAKE);
        assertEq(uint8(mr.tierOf(m2)), uint8(Tier.HARD));
    }

    function test_updateMiner() public {
        vm.startPrank(miner);
        mr.updateMiner("https://new.example", 10_000);
        vm.expectRevert(abi.encodeWithSelector(MinerRegistry.StakeTooLow.selector, STAKE, 20_001e18));
        mr.updateMiner("https://new.example", 10_001);
        mr.updateMiner("https://new.example", 5);
        (uint256 cap,,) = mr.capacityOf(miner);
        assertEq(cap, 5);
        vm.stopPrank();
        vm.prank(m2);
        vm.expectRevert(MinerRegistry.NotActive.selector);
        mr.updateMiner("https://new.example", 5);
    }

    function test_models() public {
        vm.startPrank(miner);
        bytes32 b = keccak256("b");
        bytes32 c = keccak256("c");
        mr.setModel(listing(b));
        mr.setModel(listing(c));
        ModelListing memory re = listing(b);
        re.priceInPerM = 77;
        mr.setModel(re);
        assertEq(mr.modelsOf(miner).length, 3);
        assertEq(mr.modelsOf(miner)[1].priceInPerM, 77);
        mr.removeModel(MODEL);
        assertFalse(mr.servesModel(miner, MODEL));
        assertTrue(mr.servesModel(miner, c));
        assertEq(mr.modelsOf(miner)[0].modelHash, c);
        mr.removeModel(c);
        mr.removeModel(b);
        assertEq(mr.modelsOf(miner).length, 0);
        vm.expectRevert(MinerRegistry.UnknownModel.selector);
        mr.removeModel(b);
        ModelListing memory bad = listing(0);
        vm.expectRevert(MinerRegistry.BadModel.selector);
        mr.setModel(bad);
        bad = listing(b);
        bad.modelId = "";
        vm.expectRevert(MinerRegistry.BadModel.selector);
        mr.setModel(bad);
        bad.modelId = string(new bytes(101));
        vm.expectRevert(MinerRegistry.BadModel.selector);
        mr.setModel(bad);
        for (uint256 i = 1; i <= 32; ++i) {
            mr.setModel(listing(bytes32(i)));
        }
        vm.expectRevert(MinerRegistry.TooManyModels.selector);
        mr.setModel(listing(bytes32(uint256(33))));
    }

    function test_addStake_heartbeat() public {
        fund(miner, 5e18);
        vm.startPrank(miner);
        mr.addStake(5e18);
        assertEq(mr.stakeOf(miner), STAKE + 5e18);
        vm.expectRevert(MinerRegistry.ZeroAmount.selector);
        mr.addStake(0);
        vm.warp(T0 + 50);
        mr.heartbeat(42);
        (, uint256 load, uint256 seen) = mr.capacityOf(miner);
        assertEq(load, 42);
        assertEq(seen, T0 + 50);
        vm.stopPrank();
        vm.startPrank(m2);
        vm.expectRevert(MinerRegistry.NotActive.selector);
        mr.heartbeat(1);
        vm.expectRevert(MinerRegistry.NotActive.selector);
        mr.addStake(1);
        vm.expectRevert(MinerRegistry.NotActive.selector);
        mr.requestUnstake();
        vm.expectRevert(MinerRegistry.NotActive.selector);
        mr.setModel(listing(MODEL));
        vm.expectRevert(MinerRegistry.NotActive.selector);
        mr.removeModel(MODEL);
    }

    function test_unstake_flow_and_reregister() public {
        vm.startPrank(miner);
        vm.expectRevert(MinerRegistry.NotUnstaking.selector);
        mr.withdrawStake();
        mr.requestUnstake();
        assertFalse(mr.isActiveMiner(miner));
        assertFalse(mr.servesModel(miner, MODEL));
        assertEq(mr.withdrawableAtOf(miner), T0 + 10 days);
        vm.warp(T0 + 10 days - 1);
        vm.expectRevert(abi.encodeWithSelector(MinerRegistry.StillLocked.selector, T0 + 10 days));
        mr.withdrawStake();
        vm.warp(T0 + 10 days);
        mr.withdrawStake();
        assertEq(token.balanceOf(miner), STAKE);
        assertEq(uint8(mr.stateOf(miner)), uint8(MinerState.None));
        mr.register("https://again.example", models1(), Tier.SOFT, 0, STAKE);
        assertEq(mr.modelsOf(miner).length, 1);
        assertTrue(mr.servesModel(miner, MODEL));
    }

    function test_withoutADelayTheStakeIsFreeAtOnceUnlessWorkIsOpen() public {
        MinerRegistry.Params memory p = minerParams();
        p.unstakeDelay = 0;
        vm.prank(gov);
        mr.setParams(p);
        bytes32 id = accepted(100e18);
        vm.startPrank(miner);
        mr.requestUnstake();
        vm.expectRevert(abi.encodeWithSelector(MinerRegistry.OpenWorkRemaining.selector, 1));
        mr.withdrawStake();
        vm.stopPrank();
        vm.warp(T0 + 10 days);
        se.timeout(id);
        vm.startPrank(miner);
        mr.withdrawStake();
        mr.register("https://again.example", models1(), Tier.SOFT, 0, STAKE - 1_000e18); // a little was lost for the late job
        uint256 before = token.balanceOf(miner);
        mr.requestUnstake();
        mr.withdrawStake(); // same second
        assertEq(token.balanceOf(miner) - before, STAKE - 1_000e18);
        vm.stopPrank();
    }

    function test_withdraw_blocked_by_work_dispute_suspension() public {
        bytes32 id = accepted(100e18);
        vm.prank(miner);
        mr.requestUnstake();
        vm.warp(T0 + 10 days);
        vm.prank(miner);
        vm.expectRevert(abi.encodeWithSelector(MinerRegistry.OpenWorkRemaining.selector, 1));
        mr.withdrawStake();
        se.timeout(id);
        vm.prank(address(dm));
        mr.freeze(miner);
        assertTrue(mr.isFrozen(miner));
        vm.prank(miner);
        vm.expectRevert(MinerRegistry.DisputeOpen.selector);
        mr.withdrawStake();
        vm.startPrank(address(dm));
        mr.unfreeze(miner);
        mr.setSuspended(miner, true);
        vm.stopPrank();
        vm.prank(miner);
        vm.expectRevert(MinerRegistry.DisputeOpen.selector);
        mr.withdrawStake();
        vm.prank(address(dm));
        mr.setSuspended(miner, false);
        vm.prank(miner);
        mr.withdrawStake();
    }

    function test_openWork_rules() public {
        vm.expectRevert(unauthorized(address(this)));
        mr.openWork(miner, 1);
        vm.expectRevert(unauthorized(address(this)));
        mr.closeWork(miner, 1);
        vm.startPrank(address(se));
        mr.openWork(miner, 10_000e18);
        assertEq(mr.lockedExposureOf(miner), 10_000e18);
        vm.expectRevert(abi.encodeWithSelector(MinerRegistry.ExposureExceeded.selector, 10_000e18 + 1, 10_000e18));
        mr.openWork(miner, 1);
        mr.openWork(miner, 0);
        assertEq(mr.activeWorkOf(miner), 2);
        mr.closeWork(miner, 10_000e18);
        mr.closeWork(miner, 0);
        assertEq(mr.activeWorkOf(miner), 0);
        vm.expectRevert(stdError.arithmeticError);
        mr.closeWork(miner, 0);
        vm.expectRevert(MinerRegistry.NotActive.selector);
        mr.openWork(m2, 0);
        vm.stopPrank();
        vm.prank(address(dm));
        mr.setSuspended(miner, true);
        assertTrue(mr.isSuspended(miner));
        assertFalse(mr.isActiveMiner(miner));
        vm.prank(address(cc));
        vm.expectRevert(MinerRegistry.Suspended.selector);
        mr.openWork(miner, 0);
    }

    function test_freeze_does_not_block_new_work() public {
        vm.prank(address(dm));
        mr.freeze(miner);
        assertEq(mr.openDisputesOf(miner), 1);
        accepted(1e18);
    }

    function test_slashLiveness() public {
        vm.expectRevert(unauthorized(address(this)));
        mr.slashLiveness(miner, 0, 200e18);
        vm.prank(address(se));
        assertEq(mr.slashLiveness(miner, 0, 200e18), 200e18);
        assertEq(mr.stakeOf(miner), STAKE - 200e18);
        assertEq(token.balanceOf(address(pool)), 200e18);
        vm.prank(address(se));
        assertEq(mr.slashLiveness(m2, 0, 1e18), 0);
    }

    function test_slashAll_bans_forever() public {
        vm.expectRevert(unauthorized(address(this)));
        mr.slashAll(miner, 0, stranger);
        vm.startPrank(address(dm));
        vm.expectRevert(Wired.ZeroAddress.selector);
        mr.slashAll(miner, 0, address(0));
        assertEq(mr.slashAll(miner, 0, stranger), STAKE);
        assertEq(mr.slashAll(miner, 0, stranger), 0);
        vm.stopPrank();
        assertEq(token.balanceOf(stranger), STAKE);
        assertEq(uint8(mr.stateOf(miner)), uint8(MinerState.Ejected));
        fund(miner, STAKE);
        vm.startPrank(miner);
        vm.expectRevert(MinerRegistry.Banned.selector);
        mr.register("https://a.b", models1(), Tier.SOFT, 0, STAKE);
        vm.expectRevert(MinerRegistry.NotUnstaking.selector);
        mr.withdrawStake();
        vm.stopPrank();
        bytes32 id = post(1e18);
        vm.prank(miner);
        vm.expectRevert(SessionEscrow.ModelNotServed.selector);
        se.accept(id);
    }

    function test_dispute_roles() public {
        vm.expectRevert(unauthorized(address(this)));
        mr.freeze(miner);
        vm.expectRevert(unauthorized(address(this)));
        mr.unfreeze(miner);
        vm.expectRevert(unauthorized(address(this)));
        mr.setSuspended(miner, true);
    }
}
