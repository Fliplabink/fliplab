// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";

contract VerifierRegistryTest is CoreBase {
    address[4] v;
    address[4] k;
    uint256[4] ks;
    bytes32 constant D = keccak256("digest");
    uint256 constant VS = 25_000e18;

    function setUp() public override {
        super.setUp();
        for (uint256 i; i < 4; ++i) {
            v[i] = makeAddr(string.concat("v", vm.toString(i)));
            (k[i], ks[i]) = makeAddrAndKey(string.concat("k", vm.toString(i)));
            fund(v[i], 100_000e18);
        }
    }

    function join(uint256 i) internal {
        vm.prank(gov);
        vr.setApproved(v[i], true);
        vm.prank(v[i]);
        vr.register(k[i], VS);
    }

    function sigs(uint256 a, uint256 b) internal view returns (bytes[] memory s) {
        s = new bytes[](2);
        s[0] = sign(ks[a], D);
        s[1] = sign(ks[b], D);
    }

    function test_register_and_approve() public {
        vm.prank(v[0]);
        vm.expectRevert(VerifierRegistry.NotApproved.selector);
        vr.register(k[0], VS);
        vm.expectRevert(notOwner(address(this)));
        vr.setApproved(v[0], true);
        vm.startPrank(gov);
        vr.setApproved(v[0], true);
        vr.setApproved(v[0], true);
        vr.setApproved(v[1], true);
        vm.stopPrank();
        assertEq(vr.activeVerifierCount(), 0);
        vm.startPrank(v[0]);
        vm.expectRevert(abi.encodeWithSelector(VerifierRegistry.StakeTooLow.selector, VS - 1, VS));
        vr.register(k[0], VS - 1);
        vm.expectRevert(Wired.ZeroAddress.selector);
        vr.register(address(0), VS);
        vr.register(k[0], VS);
        assertTrue(vr.isActiveVerifier(v[0]));
        vm.expectRevert(VerifierRegistry.AlreadyRegistered.selector);
        vr.register(k[0], VS);
        vm.stopPrank();
        vm.startPrank(v[1]);
        vm.expectRevert(VerifierRegistry.KeyInUse.selector);
        vr.register(k[0], VS);
        vr.register(k[1], VS);
        vm.stopPrank();
        assertEq(vr.activeVerifiers().length, 2);
        vm.prank(gov);
        vr.setApproved(v[0], false);
        assertFalse(vr.isActiveVerifier(v[0]));
        assertTrue(vr.isActiveVerifier(v[1]));
        vm.prank(v[0]);
        vm.expectRevert(VerifierRegistry.NotApproved.selector);
        vr.rotateSigningKey(k[2]);
        vm.prank(gov);
        vr.setApproved(v[0], true); // back without registering again
        assertTrue(vr.isActiveVerifier(v[0]));
    }

    function test_operator_phase() public {
        assertTrue(vr.isOperatorAdjudicated());
        bytes[] memory s = new bytes[](2);
        s[0] = hex"1234";
        s[1] = sign(operatorKey, D);
        (bool ok, address[] memory who) = vr.checkQuorum(D, s);
        assertTrue(ok);
        assertEq(who.length, 1);
        assertEq(who[0], operator);
        join(0);
        join(1);
        (ok, who) = vr.checkQuorum(D, sigs(0, 1));
        assertFalse(ok);
        assertEq(who.length, 0);
        assertFalse(vr.checkFullSet(D, sigs(0, 1)));
        join(2);
        assertFalse(vr.isOperatorAdjudicated());
        (ok,) = vr.checkQuorum(D, s);
        assertFalse(ok);
    }

    function test_operator_change() public {
        vm.expectRevert(notOwner(address(this)));
        vr.setOperatorVerifier(k[0]);
        vm.prank(gov);
        vr.setOperatorVerifier(k[0]);
        (bool ok,) = vr.checkQuorum(D, sigs(0, 1));
        assertTrue(ok);
    }

    function test_quorum_dedupe_and_invalid() public {
        for (uint256 i; i < 3; ++i) join(i);
        (bool ok, address[] memory who) = vr.checkQuorum(D, sigs(0, 0));
        assertFalse(ok);
        assertEq(who.length, 1);
        (ok, who) = vr.checkQuorum(D, sigs(0, 3)); // 3 is not registered
        assertFalse(ok);
        bytes[] memory s = new bytes[](5);
        s[0] = "";
        s[1] = sign(ks[2], D);
        s[2] = new bytes(65);
        s[3] = sign(ks[0], keccak256("other"));
        s[4] = sign(ks[1], D);
        (ok, who) = vr.checkQuorum(D, s);
        assertTrue(ok);
        assertEq(who.length, 2);
        assertEq(who[0], v[2]);
        assertEq(who[1], v[1]);
        assertFalse(vr.checkFullSet(D, s)); // exactly 2/3 is not enough
        bytes[] memory all = new bytes[](3);
        for (uint256 i; i < 3; ++i) all[i] = sign(ks[i], D);
        assertTrue(vr.checkFullSet(D, all));
    }

    /// A contract key could sign two verdicts and never be named by slashEquivocation.
    function test_signing_key_must_be_a_key() public {
        Wallet1271 w = new Wallet1271(k[3]);
        vm.prank(gov);
        vr.setApproved(v[2], true);
        vm.startPrank(v[2]);
        vm.expectRevert(VerifierRegistry.SigningKeyIsContract.selector);
        vr.register(address(w), VS);
        vr.register(k[2], VS);
        vm.expectRevert(VerifierRegistry.SigningKeyIsContract.selector);
        vr.rotateSigningKey(address(w));
        vm.stopPrank();
    }

    function test_rotate_key() public {
        for (uint256 i; i < 3; ++i) join(i);
        vm.expectRevert(VerifierRegistry.NotRegistered.selector);
        vr.rotateSigningKey(stranger);
        vm.startPrank(v[0]);
        vm.expectRevert(VerifierRegistry.KeyInUse.selector);
        vr.rotateSigningKey(k[1]);
        vr.rotateSigningKey(k[3]);
        vm.stopPrank();
        (bool ok,) = vr.checkQuorum(D, sigs(0, 1));
        assertFalse(ok);
        (ok,) = vr.checkQuorum(D, sigs(3, 1));
        assertTrue(ok);
    }

    function test_unstake() public {
        join(0);
        vm.startPrank(v[0]);
        vm.expectRevert(VerifierRegistry.NotUnstaking.selector);
        vr.withdrawStake();
        vr.requestUnstake();
        assertFalse(vr.isActiveVerifier(v[0]));
        vm.expectRevert(VerifierRegistry.NotRegistered.selector);
        vr.requestUnstake();
        vm.expectRevert(abi.encodeWithSelector(VerifierRegistry.StillLocked.selector, T0 + 10 days));
        vr.withdrawStake();
        vm.warp(T0 + 10 days);
        vr.withdrawStake();
        assertEq(token.balanceOf(v[0]), 100_000e18);
        vr.register(k[0], VS); // may come back with its own key
        assertTrue(vr.isActiveVerifier(v[0]));
    }

    function test_fees() public {
        fund(address(this), 1);
        vm.expectRevert(VerifierRegistry.ZeroAmount.selector);
        vr.notifyFees(0);
        vr.notifyFees(50);
        assertEq(token.balanceOf(address(pool)), 50);
        for (uint256 i; i < 3; ++i) join(i);
        vr.notifyFees(100);
        assertEq(vr.feeRemainder(), 1);
        assertEq(vr.claimableFees(v[0]), 33);
        vm.prank(v[0]);
        vr.requestUnstake();
        vr.notifyFees(100);
        assertEq(vr.claimableFees(v[0]), 33);
        assertEq(vr.claimableFees(v[1]), 33 + 50);
        for (uint256 i; i < 2; ++i) {
            uint256 before = token.balanceOf(v[i]);
            uint256 want = vr.claimableFees(v[i]);
            vm.prank(v[i]);
            assertEq(vr.claimFees(), want);
            assertEq(token.balanceOf(v[i]) - before, want);
            vm.prank(v[i]);
            assertEq(vr.claimFees(), 0);
        }
        join(3);
        assertEq(vr.claimableFees(v[3]), 0);
    }

    function testFuzz_fees_solvent(uint96[8] memory amounts, uint8 joinMask) public {
        fund(address(this), 1);
        uint256 notified;
        for (uint256 i; i < 8; ++i) {
            if (i < 4 && (joinMask >> i) & 1 == 1) join(i);
            uint256 a = uint256(amounts[i]) % 1e24 + 1;
            if (vr.activeVerifierCount() != 0) notified += a;
            vr.notifyFees(a);
        }
        uint256 stakes = vr.activeVerifierCount() * VS;
        uint256 claimed;
        for (uint256 i; i < 4; ++i) {
            vm.prank(v[i]);
            claimed += vr.claimFees();
        }
        assertEq(claimed + vr.feeRemainder(), notified);
        assertEq(token.balanceOf(address(vr)), stakes + vr.feeRemainder());
    }

    function verdict(uint8 r, uint8 round) internal pure returns (VerdictData memory) {
        return VerdictData(keccak256("d"), keccak256("w"), 0, r, round, 0, 0);
    }

    function test_equivocation() public {
        join(0);
        VerdictData memory a = verdict(1, 0);
        VerdictData memory b = verdict(2, 0);
        bytes memory sa = sign(ks[0], dm.verdictDigest(a));
        bytes memory sb = sign(ks[0], dm.verdictDigest(b));
        vm.expectRevert(VerifierRegistry.NotEquivocation.selector);
        vr.slashEquivocation(a, sa, a, sa);
        VerdictData memory c = verdict(2, 1);
        bytes memory sc = sign(ks[0], dm.verdictDigest(c));
        vm.expectRevert(VerifierRegistry.NotEquivocation.selector);
        vr.slashEquivocation(a, sa, c, sc);
        bytes memory other = sign(ks[1], dm.verdictDigest(b));
        vm.expectRevert(VerifierRegistry.NotEquivocation.selector);
        vr.slashEquivocation(a, sa, b, other);
        vm.expectRevert(VerifierRegistry.NotEquivocation.selector);
        vr.slashEquivocation(a, "", b, "");
        bytes memory oa = sign(ks[1], dm.verdictDigest(a));
        vm.expectRevert(VerifierRegistry.NotRegistered.selector);
        vr.slashEquivocation(a, oa, b, other);

        // still slashable after rotating the key and while unstaking
        vm.startPrank(v[0]);
        vr.rotateSigningKey(k[3]);
        vr.requestUnstake();
        vm.stopPrank();
        vr.slashEquivocation(a, sa, b, sb);
        assertEq(token.balanceOf(address(pool)), VS);
        assertEq(vr.verifierOf(v[0]).stake, 0);
        vm.expectRevert(VerifierRegistry.NothingToSlash.selector);
        vr.slashEquivocation(a, sa, b, sb);
        vm.warp(T0 + 11 days);
        vm.startPrank(v[0]);
        vm.expectRevert(VerifierRegistry.NotUnstaking.selector);
        vr.withdrawStake();
        vm.expectRevert(VerifierRegistry.Banned.selector);
        vr.register(k[0], VS);
        vm.stopPrank();
        vm.prank(gov);
        vr.setApproved(v[0], true);
        assertFalse(vr.isActiveVerifier(v[0]));
    }

    function test_equivocation_other_chain_signature() public {
        join(0);
        VerdictData memory a = verdict(1, 0);
        VerdictData memory b = verdict(2, 0);
        bytes memory sa = sign(ks[0], dm.verdictDigest(a));
        vm.chainId(999);
        bytes memory sb = sign(ks[0], dm.verdictDigest(b));
        vm.chainId(31337);
        vm.expectRevert(VerifierRegistry.NotEquivocation.selector);
        vr.slashEquivocation(a, sa, b, sb);
    }

    function test_set_full() public {
        for (uint256 i; i < 64; ++i) {
            address a = vm.addr(1000 + i);
            fund(a, VS);
            vm.prank(gov);
            vr.setApproved(a, true);
            vm.prank(a);
            vr.register(a, VS);
        }
        vm.prank(gov);
        vr.setApproved(v[0], true);
        vm.prank(v[0]);
        vm.expectRevert(VerifierRegistry.SetFull.selector);
        vr.register(k[0], VS);
        // last position in the bitmap works
        bytes[] memory s = new bytes[](2);
        s[0] = sign(1063, D);
        s[1] = sign(1000, D);
        (bool ok, address[] memory who) = vr.checkQuorum(D, s);
        assertTrue(ok);
        assertEq(who[0], vm.addr(1063));
    }
}
