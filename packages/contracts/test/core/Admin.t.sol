// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";

contract AdminTest is CoreBase {
    function test_token_fixedSupplyAndPermit() public {
        assertEq(token.totalSupply(), 1_000_000_000e18);
        assertEq(token.decimals(), 18);
        bytes32 sep = token.DOMAIN_SEPARATOR();
        bytes32 h = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                agent, stranger, 5, 0, block.timestamp
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(agentKey, keccak256(abi.encodePacked("\x19\x01", sep, h)));
        token.permit(agent, stranger, 5, block.timestamp, v, r, s);
        assertEq(token.allowance(agent, stranger), 5);
    }

    function test_token_badAllocation() public {
        address[] memory a = new address[](1);
        uint256[] memory n = new uint256[](2);
        vm.expectRevert(InferenceToken.BadAllocation.selector);
        new InferenceToken("a", "b", a, n);
        n = new uint256[](1);
        a[0] = agent;
        vm.expectRevert(InferenceToken.BadAllocation.selector);
        new InferenceToken("a", "b", a, n);
        vm.expectRevert(InferenceToken.BadAllocation.selector);
        new InferenceToken("a", "b", new address[](0), new uint256[](0));
    }

    function test_wire_onlyOnce() public {
        address x = address(1);
        vm.startPrank(gov);
        vm.expectRevert(Wired.AlreadyWired.selector);
        mr.wire(x, x, x, x, x);
        vm.expectRevert(Wired.AlreadyWired.selector);
        vr.wire(x, x);
        vm.expectRevert(Wired.AlreadyWired.selector);
        pr.wire(x, x, x);
        vm.expectRevert(Wired.AlreadyWired.selector);
        es.wire(x, x);
        vm.expectRevert(Wired.AlreadyWired.selector);
        ev.wire(x, x, x, x, x, x);
        vm.expectRevert(Wired.AlreadyWired.selector);
        se.wire(x, x);
        vm.expectRevert(Wired.AlreadyWired.selector);
        cc.wire(x);
        vm.expectRevert(Wired.AlreadyWired.selector);
        sv.wire(x);
    }

    function test_wire_ownerAndNonZero() public {
        SpendVault v = new SpendVault(gov, token, se, cc);
        vm.expectRevert(notOwner(address(this)));
        v.wire(address(1));
        vm.prank(gov);
        vm.expectRevert(Wired.ZeroAddress.selector);
        v.wire(address(0));
        assertFalse(v.wired());
        vm.expectRevert(Wired.ZeroAddress.selector);
        new SpendVault(gov, IERC20(address(0)), se, cc);
    }

    function test_setParams_onlyOwner() public {
        vm.startPrank(stranger);
        vm.expectRevert(notOwner(stranger));
        mr.setParams(minerParams());
        vm.expectRevert(notOwner(stranger));
        vr.setParams(VerifierRegistry.Params(25_000e18, 2, 3, 10 days));
        vm.expectRevert(notOwner(stranger));
        pr.setParams(ProofRegistry.Params(7 days));
        vm.expectRevert(notOwner(stranger));
        es.setParams(EvidenceStore.Params(2 hours));
        vm.expectRevert(notOwner(stranger));
        ev.setParams(EarningsVault.Params(8500, 100, 1400));
        vm.expectRevert(notOwner(stranger));
        se.setParams(SessionEscrow.Params(24 hours, 10 minutes));
        vm.expectRevert(notOwner(stranger));
        cc.setParams(ComputeChannel.Params(6 hours, 30 days));
    }

    function oob(bytes32 name, uint256 v, uint256 lo, uint256 hi) internal {
        vm.expectRevert(abi.encodeWithSelector(Bounded.ParamOutOfBounds.selector, name, v, lo, hi));
    }

    function test_bounds() public {
        vm.startPrank(gov);
        MinerRegistry.Params memory p = minerParams();
        p.minMinerStake = 0;
        oob("minMinerStake", 0, 1e18, 10_000_000e18);
        mr.setParams(p);
        p = minerParams();
        p.capacityBondPerGn = 1_000_001e18;
        oob("capacityBondPerGn", 1_000_001e18, 0, 1_000_000e18);
        mr.setParams(p);
        p = minerParams();
        p.maxOpenExposureBps = 10_001;
        oob("maxOpenExposureBps", 10_001, 100, 10_000);
        mr.setParams(p);
        p = minerParams();
        p.unstakeDelay = 9 days - 1;
        oob("unstakeDelay", 9 days - 1, 9 days, 60 days);
        mr.setParams(p);
        p = minerParams();
        p.livenessSlashBps = 501;
        oob("livenessSlashBps", 501, 0, 500);
        mr.setParams(p);
        oob("livenessSlashBps", 501, 0, 500);
        new MinerRegistry(gov, token, p);

        oob("minVerifierStake", 0, 1e18, 10_000_000e18);
        vr.setParams(VerifierRegistry.Params(0, 2, 3, 10 days));
        oob("minSetSize", 2, 3, 64);
        vr.setParams(VerifierRegistry.Params(1e18, 2, 2, 10 days));
        oob("quorumK", 1, 2, 3);
        vr.setParams(VerifierRegistry.Params(1e18, 1, 3, 10 days));
        oob("quorumK", 4, 2, 3);
        vr.setParams(VerifierRegistry.Params(1e18, 4, 3, 10 days));
        oob("unstakeDelay", 1 days, 9 days, 60 days);
        vr.setParams(VerifierRegistry.Params(1e18, 2, 3, 1 days));

        oob("challengeWindow", 31 days, 1 days, 30 days);
        pr.setParams(ProofRegistry.Params(31 days));
        oob("evidenceDeadline", 1, 30 minutes, 2 days);
        es.setParams(EvidenceStore.Params(1));

        oob("minerBps", 6999, 7000, 9500);
        ev.setParams(EarningsVault.Params(6999, 1601, 1400));
        oob("minerBps", 9501, 7000, 9500);
        ev.setParams(EarningsVault.Params(9501, 0, 499));
        oob("auditBps", 3001, 0, 3000);
        ev.setParams(EarningsVault.Params(7000, 3001, 0));
        vm.expectRevert(EarningsVault.SplitMustSumTo10000.selector);
        ev.setParams(EarningsVault.Params(8500, 100, 1401));

        oob("confirmWindow", 1, 10 minutes, 7 days);
        se.setParams(SessionEscrow.Params(1, 10 minutes));
        oob("submitGrace", 2 days, 1 minutes, 1 days);
        se.setParams(SessionEscrow.Params(1 days, 2 days));
        oob("challengePeriod", 1, 6 hours, 7 days);
        cc.setParams(ComputeChannel.Params(1, 30 days));
        oob("maxDuration", 91 days, 1 days, 90 days);
        cc.setParams(ComputeChannel.Params(6 hours, 91 days));
    }

    function test_setParams_applies() public {
        vm.startPrank(gov);
        MinerRegistry.Params memory p = minerParams();
        p.minMinerStake = 5e18;
        mr.setParams(p);
        assertEq(mr.requiredStake(3), 8e18);
        assertEq(mr.getParams().minMinerStake, 5e18);
        vr.setParams(VerifierRegistry.Params(1e18, 3, 5, 9 days));
        assertEq(vr.getParams().quorumK, 3);
        pr.setParams(ProofRegistry.Params(1 days));
        assertEq(pr.getParams().challengeWindow, 1 days);
        es.setParams(EvidenceStore.Params(1 hours));
        assertEq(es.getParams().evidenceDeadline, 1 hours);
        ev.setParams(EarningsVault.Params(9000, 500, 500));
        assertEq(ev.MINER_BPS(), 9000);
        assertEq(ev.getParams().auditBps, 500);
        se.setParams(SessionEscrow.Params(1 hours, 1 minutes));
        assertEq(se.getParams().confirmWindow, 1 hours);
        cc.setParams(ComputeChannel.Params(7 hours, 2 days));
        assertEq(cc.getParams().challengePeriod, 7 hours);
    }

    function test_pause_roles() public {
        vm.prank(stranger);
        vm.expectRevert(unauthorized(stranger));
        se.pauseNew();
        vm.prank(guardian);
        se.pauseNew();
        assertTrue(se.newPaused());
        vm.prank(guardian);
        vm.expectRevert(notOwner(guardian));
        se.unpauseNew();
        vm.prank(gov);
        se.unpauseNew();
        vm.prank(gov);
        cc.pauseNew();
        assertTrue(cc.newPaused());
        vm.prank(guardian);
        vm.expectRevert(notOwner(guardian));
        cc.setGuardian(stranger);
        vm.prank(gov);
        cc.setGuardian(stranger);
        assertEq(cc.guardian(), stranger);
    }

    function test_ownership_twoStep() public {
        vm.prank(gov);
        mr.transferOwnership(stranger);
        assertEq(mr.owner(), gov);
        vm.prank(stranger);
        mr.acceptOwnership();
        assertEq(mr.owner(), stranger);
    }
}
