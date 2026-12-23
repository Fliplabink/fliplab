// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Fixture} from "../integration/Fixture.sol";
import {AuditPool} from "../../src/AuditPool.sol";
import {Bounded} from "../../src/base/Bounded.sol";
import {Wired} from "../../src/base/Wired.sol";

/// Answers like the precompile on Arbitrum-based chains: its own block numbers and hashes.
contract ArbSysStandIn {
    uint256 public number;

    function set(uint256 n) external {
        number = n;
    }

    function arbBlockNumber() external view returns (uint256) {
        return number;
    }

    function arbBlockHash(uint256 n) external view returns (bytes32) {
        require(n < number && n + 256 >= number, "range");
        return keccak256(abi.encode("arb", n));
    }
}

contract AuditPoolTest is Fixture {
    bytes32 constant SECRET = keccak256("secret");
    uint256 epoch;

    function setUp() public override {
        super.setUp();
        epoch = vm.getBlockTimestamp() / 1 days + 1;
        vm.warp(epoch * 1 days);
    }

    function _commit() internal {
        vm.prank(operator);
        auditPool.commitEpoch(epoch, keccak256(abi.encodePacked(SECRET)));
    }

    function test_CommitAnchorReveal() public {
        assertEq(auditPool.epochAt(vm.getBlockTimestamp()), epoch);
        vm.expectRevert(AuditPool.OnlyVerifier.selector);
        auditPool.commitEpoch(epoch, SECRET);
        vm.startPrank(operator);
        vm.expectRevert(AuditPool.EmptyCommitment.selector);
        auditPool.commitEpoch(epoch, 0);
        vm.expectRevert(AuditPool.NotInCommitWindow.selector);
        auditPool.commitEpoch(epoch + 1, SECRET);
        vm.expectRevert(AuditPool.NotInCommitWindow.selector);
        auditPool.commitEpoch(epoch - 1, SECRET);
        vm.stopPrank();
        vm.expectRevert(AuditPool.NotCommitted.selector);
        auditPool.anchorEpoch(epoch);
        vm.expectRevert(AuditPool.NotCommitted.selector);
        auditPool.revealEpoch(epoch, SECRET);
        _commit();
        vm.prank(operator);
        vm.expectRevert(AuditPool.AlreadyCommitted.selector);
        auditPool.commitEpoch(epoch, SECRET);

        uint256 target = auditPool.epochOf(epoch).anchorBlock;
        assertEq(target, block.number + 20);
        vm.roll(target);
        vm.expectRevert(abi.encodeWithSelector(AuditPool.AnchorNotReady.selector, target));
        auditPool.anchorEpoch(epoch);
        vm.roll(target + 1);
        auditPool.anchorEpoch(epoch);
        bytes32 hash = auditPool.epochOf(epoch).anchorHash;
        assertEq(hash, blockhash(target));
        vm.expectRevert(AuditPool.AlreadyAnchored.selector);
        auditPool.anchorEpoch(epoch);

        vm.expectRevert(AuditPool.NotInRevealWindow.selector);
        auditPool.revealEpoch(epoch, SECRET);
        vm.warp((epoch + 1) * 1 days);
        vm.expectRevert(AuditPool.WrongSecret.selector);
        auditPool.revealEpoch(epoch, bytes32("no"));
        vm.expectRevert(AuditPool.RevealWindowOpen.selector);
        auditPool.fallbackEpoch(epoch);
        auditPool.revealEpoch(epoch, SECRET);
        (bytes32 seed, bool weak) = auditPool.seedOf(epoch);
        assertEq(seed, keccak256(abi.encode(SECRET, hash, epoch)));
        assertFalse(weak);
        vm.expectRevert(AuditPool.SeedAlreadySet.selector);
        auditPool.revealEpoch(epoch, SECRET);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        vm.expectRevert(AuditPool.SeedAlreadySet.selector);
        auditPool.fallbackEpoch(epoch);
        vm.expectRevert(AuditPool.SeedAlreadySet.selector);
        auditPool.anchorEpoch(epoch);
    }

    function test_MissedAnchorIsRedoneAndWeak() public {
        _commit();
        uint256 target = auditPool.epochOf(epoch).anchorBlock;
        vm.warp((epoch + 1) * 1 days);
        vm.expectRevert(AuditPool.NotAnchored.selector);
        auditPool.revealEpoch(epoch, SECRET);
        vm.roll(target + 256);
        auditPool.anchorEpoch(epoch);
        assertEq(auditPool.epochOf(epoch).anchorHash, bytes32(0));
        assertEq(auditPool.epochOf(epoch).anchorBlock, target + 276);
        vm.roll(target + 277);
        auditPool.anchorEpoch(epoch);
        auditPool.revealEpoch(epoch, SECRET);
        (bytes32 seed, bool weak) = auditPool.seedOf(epoch);
        assertTrue(seed != 0 && weak);
    }

    function test_Fallback() public {
        vm.warp((epoch + 1) * 1 days + 6 hours);
        vm.expectRevert(AuditPool.RevealWindowOpen.selector);
        auditPool.fallbackEpoch(epoch);
        vm.warp(vm.getBlockTimestamp() + 1);
        auditPool.fallbackEpoch(epoch);
        (bytes32 seed, bool weak) = auditPool.seedOf(epoch);
        assertEq(seed, keccak256(abi.encode(bytes32(0), blockhash(block.number - 1), epoch)));
        assertTrue(weak);
    }

    function test_LateRevealIsRefused() public {
        _commit();
        vm.roll(auditPool.epochOf(epoch).anchorBlock + 1);
        auditPool.anchorEpoch(epoch);
        vm.warp((epoch + 1) * 1 days + 6 hours + 1);
        vm.expectRevert(AuditPool.NotInRevealWindow.selector);
        auditPool.revealEpoch(epoch, SECRET);
        auditPool.fallbackEpoch(epoch);
        (, bool weak) = auditPool.seedOf(epoch);
        assertTrue(weak);
    }

    function test_UsesArbSysWhenPresent() public {
        vm.etch(address(0x64), address(new ArbSysStandIn()).code);
        ArbSysStandIn arb = ArbSysStandIn(address(0x64));
        arb.set(5_000_000);
        assertEq(auditPool.chainBlockNumber(), 5_000_000);
        _commit();
        assertEq(auditPool.epochOf(epoch).anchorBlock, 5_000_020);
        arb.set(5_000_021);
        auditPool.anchorEpoch(epoch);
        assertEq(auditPool.epochOf(epoch).anchorHash, keccak256(abi.encode("arb", uint256(5_000_020))));
    }

    function test_FundsAndFees() public {
        vm.expectRevert(AuditPool.ZeroAmount.selector);
        auditPool.deposit(0);
        vm.expectRevert(AuditPool.OnlyDisputeManager.selector);
        auditPool.payVerdictFee(0, new address[](1));
        vm.expectRevert(AuditPool.OnlyDisputeManager.selector);
        auditPool.postBond(0, 1);

        address[] memory signers = new address[](3);
        (signers[0], signers[1], signers[2]) = (address(0xa1), address(0xa2), address(0xa3));
        vm.startPrank(address(disputes));
        auditPool.payVerdictFee("w0", signers); // empty pool: nothing happens and the work stays payable
        assertFalse(auditPool.feePaid("w0"));
        assertEq(auditPool.postBond("w0", 5), 0);
        vm.stopPrank();
        vm.prank(agent);
        auditPool.deposit(1.5e18);
        vm.startPrank(address(disputes));
        auditPool.payVerdictFee("w0", signers);
        assertEq(token.balanceOf(address(0xa2)), uint256(1e18) / 3);
        auditPool.payVerdictFee("w0", signers);
        assertEq(token.balanceOf(address(0xa2)), uint256(1e18) / 3, "once per work");
        auditPool.payVerdictFee("w1", new address[](0));
        address[] memory one = new address[](1);
        one[0] = address(0xb1);
        auditPool.payVerdictFee("w1", one);
        assertEq(token.balanceOf(address(0xb1)), 1.5e18 - (uint256(1e18) / 3) * 3, "capped by the balance");
        vm.stopPrank();
    }

    function test_Params() public {
        AuditPool.Params memory p = AuditPool.Params(2e18, 1 days, 2 hours, 3 hours, 30);
        vm.expectRevert();
        auditPool.setParams(p);
        vm.startPrank(address(governor));
        auditPool.setParams(p);
        assertEq(auditPool.perVerdictFee(), 2e18);
        p.epochLength = 2 days;
        vm.expectRevert(AuditPool.EpochLengthFixed.selector);
        auditPool.setParams(p);
        p.epochLength = 1 days;
        p.anchorBlocks = 0;
        vm.expectRevert(
            abi.encodeWithSelector(Bounded.ParamOutOfBounds.selector, bytes32("anchorBlocks"), 0, 1, 10_000)
        );
        auditPool.setParams(p);
        p.anchorBlocks = 5;
        p.perVerdictFee = 1_001e18;
        vm.expectRevert();
        auditPool.setParams(p);
    }
}
