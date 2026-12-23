// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {HashlockEscrow} from "../../src/HashlockEscrow.sol";
import {InferenceGovernor} from "../../src/InferenceGovernor.sol";
import {Fixture} from "../integration/Fixture.sol";

contract FeeToken is ERC20("Fee", "FEE") {
    constructor() {
        _mint(msg.sender, 1e24);
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0)) super._update(to, address(0xfee), value / 100);
    }
}

contract CallbackToken is ERC20("Callback", "CB") {
    HashlockEscrow public target;
    bytes32 public id;
    bool public blocked;

    constructor() {
        _mint(msg.sender, 1e24);
    }

    function arm(HashlockEscrow t, bytes32 i) external {
        target = t;
        id = i;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (id != 0 && from == address(target)) {
            try target.claim(id, "secret") {
                blocked = false;
            } catch {
                blocked = true;
            }
        }
    }
}

contract HashlockEscrowTest is Fixture {
    bytes32 constant SECRET = "secret";

    function _lock(uint256 amount, uint64 timeout) internal returns (bytes32) {
        bytes32 h = sha256(abi.encodePacked(SECRET)); // a precompile call, so it must not sit between prank and lock
        vm.prank(agent);
        return hashlocks.lock(address(token), amount, miner, h, timeout);
    }

    function test_ClaimPaysRecipient_WhoeverCalls() public {
        bytes32 id = _lock(5e18, uint64(vm.getBlockTimestamp() + 1 days));
        vm.expectRevert(HashlockEscrow.WrongPreimage.selector);
        hashlocks.claim(id, "other");
        vm.expectRevert(HashlockEscrow.NotTimedOut.selector);
        hashlocks.refund(id);
        uint256 before = token.balanceOf(miner);
        hashlocks.claim(id, SECRET);
        assertEq(token.balanceOf(miner) - before, 5e18);
        vm.expectRevert(HashlockEscrow.NotLocked.selector);
        hashlocks.claim(id, SECRET);
        (address sender, address recipient, address t, uint256 amount,,, uint8 state) = hashlocks.lockOf(id);
        assertEq(sender, agent);
        assertEq(recipient, miner);
        assertEq(t, address(token));
        assertEq(amount, 5e18);
        assertEq(state, 2);
    }

    /// At any moment exactly one of claim and refund can succeed, and only once.
    function testFuzz_Exclusive(uint256 amount, uint256 lifetime, uint256 at) public {
        amount = bound(amount, 1, 1_000_000e18);
        lifetime = bound(lifetime, 10 minutes, 30 days);
        at = bound(at, 0, 60 days);
        uint256 t0 = vm.getBlockTimestamp();
        bytes32 id = _lock(amount, uint64(t0 + lifetime));
        vm.warp(t0 + at);
        (bool claimed,) = address(hashlocks).call(abi.encodeCall(hashlocks.claim, (id, SECRET)));
        (bool refunded,) = address(hashlocks).call(abi.encodeCall(hashlocks.refund, (id)));
        assertEq(claimed, at < lifetime);
        assertEq(refunded, at >= lifetime);
        assertEq(token.balanceOf(address(hashlocks)), 0);
        (bool again,) = address(hashlocks).call(abi.encodeCall(hashlocks.claim, (id, SECRET)));
        assertFalse(again);
    }

    function test_Validation() public {
        bytes32 h = sha256("x");
        uint64 ok = uint64(vm.getBlockTimestamp() + 1 days);
        address wbtc = hashlocks.DENIED_WBTC();
        address cbbtc = hashlocks.DENIED_CBBTC();
        vm.startPrank(agent);
        vm.expectRevert(HashlockEscrow.ZeroAmount.selector);
        hashlocks.lock(address(token), 0, miner, h, ok);
        vm.expectRevert(HashlockEscrow.BadRecipient.selector);
        hashlocks.lock(address(token), 1, address(0), h, ok);
        vm.expectRevert(HashlockEscrow.BadHashlock.selector);
        hashlocks.lock(address(token), 1, miner, 0, ok);
        vm.expectRevert(HashlockEscrow.BadTimeout.selector);
        hashlocks.lock(address(token), 1, miner, h, uint64(vm.getBlockTimestamp() + 10 minutes - 1));
        vm.expectRevert(HashlockEscrow.BadTimeout.selector);
        hashlocks.lock(address(token), 1, miner, h, uint64(vm.getBlockTimestamp() + 30 days + 1));
        vm.expectRevert(abi.encodeWithSelector(HashlockEscrow.TokenNotAllowed.selector, address(this)));
        hashlocks.lock(address(this), 1, miner, h, ok);
        vm.expectRevert(abi.encodeWithSelector(HashlockEscrow.TokenDenied.selector, wbtc));
        hashlocks.lock(wbtc, 1, miner, h, ok);
        vm.expectRevert(abi.encodeWithSelector(HashlockEscrow.TokenDenied.selector, cbbtc));
        hashlocks.lock(cbbtc, 1, miner, h, ok);
        vm.stopPrank();
        assertTrue(hashlocks.isAllowed(address(token)));
        assertFalse(hashlocks.isAllowed(wbtc));

        address[] memory list = new address[](1);
        list[0] = wbtc;
        vm.expectRevert(abi.encodeWithSelector(HashlockEscrow.TokenDenied.selector, wbtc));
        new HashlockEscrow(list);
        list[0] = address(0xbeef);
        vm.expectRevert(abi.encodeWithSelector(HashlockEscrow.NotAContract.selector, address(0xbeef)));
        new HashlockEscrow(list);
    }

    function test_RejectsFeeOnTransfer() public {
        FeeToken t = new FeeToken();
        address[] memory list = new address[](1);
        list[0] = address(t);
        HashlockEscrow e = new HashlockEscrow(list);
        t.approve(address(e), 100);
        bytes32 h = sha256("x");
        vm.expectRevert(abi.encodeWithSelector(HashlockEscrow.TransferDelta.selector, 100, 99));
        e.lock(address(t), 100, miner, h, uint64(vm.getBlockTimestamp() + 1 days));
    }

    function test_ReentrancyBlocked() public {
        CallbackToken t = new CallbackToken();
        address[] memory list = new address[](1);
        list[0] = address(t);
        HashlockEscrow e = new HashlockEscrow(list);
        t.approve(address(e), 200);
        bytes32 h = sha256(abi.encodePacked(SECRET));
        uint64 to = uint64(vm.getBlockTimestamp() + 1 days);
        bytes32 a = e.lock(address(t), 100, miner, h, to);
        bytes32 b = e.lock(address(t), 100, miner, h, to);
        t.arm(e, b);
        e.claim(a, SECRET);
        assertTrue(t.blocked());
        assertEq(t.balanceOf(address(e)), 100);
    }
}

contract InferenceGovernorTest is Test {
    function _deploy(uint256 delay) internal returns (InferenceGovernor) {
        address[] memory p = new address[](1);
        p[0] = address(this);
        return new InferenceGovernor(delay, p, new address[](1));
    }

    function test_DelayFloor() public {
        assertEq(_deploy(0).getMinDelay(), 0, "local chain only");
        vm.chainId(4663);
        vm.expectRevert(abi.encodeWithSelector(InferenceGovernor.DelayBelowFloor.selector, 1 hours, 24 hours));
        _deploy(1 hours);
        InferenceGovernor g = _deploy(24 hours);
        bytes memory data = abi.encodeCall(g.updateDelay, (0));
        g.schedule(address(g), 0, data, 0, 0, 24 hours);
        vm.warp(vm.getBlockTimestamp() + 24 hours);
        g.execute(address(g), 0, data, 0, 0);
        assertEq(g.getMinDelay(), 24 hours, "the floor survives updateDelay(0)");
        vm.expectRevert();
        g.schedule(address(g), 0, data, 0, bytes32(uint256(1)), 1 hours);
    }

    function test_NoAdminAndOnlyProposers() public {
        InferenceGovernor g = _deploy(24 hours);
        assertFalse(g.hasRole(g.DEFAULT_ADMIN_ROLE(), address(this)));
        assertTrue(g.hasRole(g.DEFAULT_ADMIN_ROLE(), address(g)));
        vm.prank(address(1));
        vm.expectRevert();
        g.schedule(address(g), 0, "", 0, 0, 24 hours);
        address[] memory targets = new address[](1);
        targets[0] = address(g);
        vm.expectRevert();
        g.acceptOwnershipOf(targets); // a target that did not nominate the timelock
    }
}
