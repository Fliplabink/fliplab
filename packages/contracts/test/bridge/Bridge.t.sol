// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {InferenceToken} from "../../src/InferenceToken.sol";
import {BridgeBase} from "../../src/bridge/BridgeBase.sol";
import {SwapVault} from "../../src/bridge/SwapVault.sol";
import {NativeGate} from "../../src/bridge/NativeGate.sol";

/// Both ends on one test chain. What the validators' bridge program does is done here by `_deliver`.
abstract contract BridgeFixture is Test {
    uint256 internal constant SUPPLY = 1_000_000_000e18;
    uint256 internal constant RATE = 10; // tokens for one coin
    uint256 internal constant LIMIT = 5_000_000e18; // in coins, like every amount below unless it says tokens
    uint256 internal constant MIN = 1e18;

    InferenceToken internal token;
    SwapVault internal vault;
    NativeGate internal gate;
    address internal owner = makeAddr("owner");
    address internal guardian = makeAddr("guardian");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    uint256[] internal keys;

    function setUp() public virtual {
        address[] memory to = new address[](2);
        uint256[] memory amounts = new uint256[](2);
        (to[0], to[1]) = (alice, bob);
        (amounts[0], amounts[1]) = (SUPPLY / 2, SUPPLY / 2);
        token = new InferenceToken("Test", "TST", to, amounts);
        vault = new SwapVault(
            IERC20(address(token)), owner, guardian, uint64(block.timestamp + 90 days), LIMIT, MIN
        );
        vm.prank(alice);
        token.approve(address(vault), type(uint256).max);
        vm.prank(bob);
        token.approve(address(vault), type(uint256).max);
        keys = _keys(1, 5);
    }

    /// Private keys, ordered by their address.
    function _keys(uint256 seed, uint256 n) internal pure returns (uint256[] memory k) {
        k = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            k[i] = uint256(keccak256(abi.encode(seed, i))) >> 8;
        }
        for (uint256 i; i < n; ++i) {
            for (uint256 j = i + 1; j < n; ++j) {
                if (vm.addr(k[j]) < vm.addr(k[i])) (k[i], k[j]) = (k[j], k[i]);
            }
        }
    }

    function _set(uint256[] memory k) internal pure returns (address[] memory a, uint256[] memory p) {
        a = new address[](k.length);
        p = new uint256[](k.length);
        for (uint256 i; i < k.length; ++i) {
            (a[i], p[i]) = (vm.addr(k[i]), 100);
        }
    }

    function _sign(bytes32 digest, uint256 n) internal view returns (bytes[] memory sigs) {
        sigs = new bytes[](n);
        for (uint256 i; i < n; ++i) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[i], digest);
            sigs[i] = abi.encodePacked(r, s, v);
        }
    }

    function _start() internal {
        (address[] memory a, uint256[] memory p) = _set(keys);
        vm.prank(owner);
        vault.proposeOpening(a, p);
        vm.warp(block.timestamp + 48 hours);
        vault.open();
        gate = new NativeGate(guardian, LIMIT, MIN, vault.genesisCount(), vault.genesisTotal(), a, p);
        vm.deal(address(gate), SUPPLY / RATE - vault.genesisTotal());
    }

    function _lock(address who, uint256 amount) internal returns (uint256 id) {
        vm.prank(who);
        return vault.lock(who, amount * RATE);
    }

    function _deliver(BridgeBase end, uint256 id, address to, uint256 amount) internal {
        end.release(id, to, amount, _sign(end.releaseDigest(id, to, amount), 4));
    }
}

contract BridgeTest is BridgeFixture {
    // --- before the start ---

    function test_a_lock_can_be_taken_back_until_the_vault_opens() public {
        uint256 id = _lock(alice, 100e18);
        vm.prank(bob);
        vm.expectRevert(SwapVault.OnlyLocker.selector);
        vault.refund(id);
        vm.prank(alice);
        vault.refund(id);
        assertEq(token.balanceOf(alice), SUPPLY / 2);
        assertEq(vault.totalLocked(), 0);
        vm.prank(alice);
        vm.expectRevert(SwapVault.AlreadyRefunded.selector);
        vault.refund(id);

        id = _lock(alice, 100e18);
        _start();
        vm.prank(alice);
        vm.expectRevert(SwapVault.AlreadyOpen.selector);
        vault.refund(id);
        assertEq(vault.genesisCount(), 2);
        assertEq(vault.genesisTotal(), 100e18, "refunded locks do not count");
        assertTrue(vault.locks(0, 10)[0].refunded);
    }

    function test_opening_waits_48_hours_and_a_new_proposal_waits_again() public {
        (address[] memory a, uint256[] memory p) = _set(keys);
        vm.expectRevert(SwapVault.NotProposed.selector);
        vault.open();
        vm.expectRevert(SwapVault.OnlyOwner.selector);
        vault.proposeOpening(a, p);
        vm.startPrank(owner);
        vault.proposeOpening(a, p);
        vm.warp(block.timestamp + 47 hours);
        vm.expectRevert(SwapVault.TooEarly.selector);
        vault.open();
        vault.proposeOpening(a, p);
        vm.warp(block.timestamp + 2 hours);
        vm.expectRevert(SwapVault.TooEarly.selector);
        vault.open();
        vm.warp(block.timestamp + 46 hours);
        vault.open();
        vm.expectRevert(SwapVault.AlreadyOpen.selector);
        vault.proposeOpening(a, p);
        vm.stopPrank();
    }

    function test_three_validators_are_too_few_to_start() public {
        (address[] memory a, uint256[] memory p) = _set(_keys(2, 3));
        vm.prank(owner);
        vm.expectRevert(BridgeBase.BadSigners.selector);
        vault.proposeOpening(a, p);
    }

    function test_a_missed_deadline_leaves_only_refunds() public {
        uint256 id = _lock(alice, 5e18);
        (address[] memory a, uint256[] memory p) = _set(keys);
        vm.prank(owner);
        vault.proposeOpening(a, p);
        vm.warp(vault.openBy());
        vm.expectRevert(SwapVault.TooLate.selector);
        vault.open();
        vm.prank(owner);
        vm.expectRevert(SwapVault.TooLate.selector);
        vault.proposeOpening(a, p);
        vm.prank(alice);
        vm.expectRevert(SwapVault.TooLate.selector);
        vault.lock(alice, 50e18);
        vm.prank(alice);
        vault.refund(id);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_nothing_can_be_released_before_the_vault_opens() public {
        _lock(alice, 100e18);
        bytes[] memory none = new bytes[](0);
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.NotEnoughPower.selector, 0, 0));
        vault.release(0, bob, 1e18, none);
    }

    // --- the rate ---

    function test_ten_tokens_are_one_coin_both_ways() public {
        uint256 before = token.balanceOf(alice);
        vm.prank(alice);
        uint256 id = vault.lock(alice, 1000e18);
        assertEq(before - token.balanceOf(alice), 1000e18);
        assertEq(vault.totalLocked(), 100e18);
        assertEq(vault.locks(id, 1)[0].amount, 100e18);
        vm.prank(alice);
        vault.refund(id);
        assertEq(token.balanceOf(alice), before, "a refund gives back every token");
        _start();
        id = _lock(alice, 100e18);
        _deliver(gate, id, alice, 100e18);
        assertEq(alice.balance, 100e18);
        vm.prank(alice);
        id = gate.exit{value: 100e18}(alice);
        _deliver(vault, id, alice, 100e18);
        assertEq(token.balanceOf(alice), before, "there and back loses nothing");
        assertEq(token.balanceOf(address(vault)), 0);
    }

    function test_an_amount_that_cannot_be_divided_is_refused() public {
        vm.prank(alice);
        vm.expectRevert(SwapVault.NotDivisible.selector);
        vault.lock(alice, 100e18 + 1);
    }

    function test_all_tokens_fit_into_the_gate() public {
        _start();
        assertEq(address(gate).balance * RATE, token.totalSupply());
    }

    // --- both directions ---

    function test_there_and_back() public {
        _lock(alice, 100e18);
        _start();
        uint256 id = _lock(bob, 40e18);
        assertEq(id, 1);
        _deliver(gate, id, bob, 40e18);
        assertEq(bob.balance, 40e18);
        assertEq(gate.backed(), 140e18);

        vm.prank(bob);
        uint256 out = gate.exit{value: 15e18}(alice);
        assertEq(gate.backed(), 125e18);
        assertEq(gate.exits(0, 9)[0].to, alice);
        assertEq(gate.exits(out, 1)[0].amount, 15e18);
        assertEq(gate.exits(1, 1).length, 0);
        uint256 before = token.balanceOf(alice);
        _deliver(vault, out, alice, 15e18);
        assertEq(token.balanceOf(alice), before + 150e18);
        assertEq(vault.totalLocked(), gate.backed());
    }

    function test_a_lock_paid_in_the_first_block_is_not_paid_again() public {
        _lock(alice, 100e18);
        _start();
        bytes[] memory sigs = _sign(gate.releaseDigest(0, alice, 100e18), 4);
        vm.expectRevert(abi.encodeWithSelector(NativeGate.InGenesis.selector, 0));
        gate.release(0, alice, 100e18, sigs);
    }

    function test_a_transfer_is_paid_once() public {
        _start();
        uint256 id = _lock(bob, 40e18);
        _deliver(gate, id, bob, 40e18);
        bytes[] memory sigs = _sign(gate.releaseDigest(id, bob, 40e18), 4);
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.AlreadyReleased.selector, id));
        gate.release(id, bob, 40e18, sigs);
    }

    function test_more_than_two_thirds_must_sign() public {
        _start();
        uint256 id = _lock(bob, 40e18);
        bytes32 digest = gate.releaseDigest(id, bob, 40e18);
        bytes[] memory three = _sign(digest, 3); // 300 of 500
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.NotEnoughPower.selector, 300, 500));
        gate.release(id, bob, 40e18, three);

        bytes[] memory doubled = _sign(digest, 4);
        doubled[3] = doubled[2];
        vm.expectRevert(BridgeBase.SignaturesOutOfOrder.selector);
        gate.release(id, bob, 40e18, doubled);

        bytes[] memory other = _sign(vault.releaseDigest(id, bob, 40e18), 4);
        vm.expectRevert();
        gate.release(id, bob, 40e18, other); // signed for the other end
    }

    function test_exactly_two_thirds_is_not_enough() public {
        keys = _keys(9, 6);
        _start();
        uint256 id = _lock(bob, 40e18);
        bytes[] memory four = _sign(gate.releaseDigest(id, bob, 40e18), 4); // 400 of 600
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.NotEnoughPower.selector, 400, 600));
        gate.release(id, bob, 40e18, four);
    }

    function test_block_rewards_cannot_leave_at_the_cost_of_people_who_swapped() public {
        _lock(alice, 100e18);
        _start();
        vm.deal(bob, 500e18); // earned on our chain
        vm.startPrank(bob);
        vm.expectRevert(abi.encodeWithSelector(NativeGate.NotBacked.selector, 100e18));
        gate.exit{value: 101e18}(bob);
        gate.exit{value: 100e18}(bob);
        vm.expectRevert(abi.encodeWithSelector(NativeGate.NotBacked.selector, 0));
        gate.exit{value: 1e18}(bob);
        vm.stopPrank();
    }

    function test_a_receiver_that_refuses_coins_can_be_paid_later() public {
        _start();
        Picky picky = new Picky();
        vm.prank(bob);
        uint256 id = vault.lock(address(picky), 20e18);
        bytes[] memory sigs = _sign(gate.releaseDigest(id, address(picky), 2e18), 4);
        vm.expectRevert(NativeGate.PaymentFailed.selector);
        gate.release(id, address(picky), 2e18, sigs);
        assertFalse(gate.released(id));
        picky.set(true);
        gate.release(id, address(picky), 2e18, sigs);
        assertEq(address(picky).balance, 2e18);
    }

    // --- limits, pause, signers ---

    function test_daily_limit_fills_up_again() public {
        _start();
        uint256 a = _lock(alice, LIMIT);
        uint256 b = _lock(alice, LIMIT / 2);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.AboveLimit.selector, LIMIT));
        vault.lock(alice, (LIMIT + 1) * RATE);
        _deliver(gate, a, alice, LIMIT);
        bytes[] memory sigs = _sign(gate.releaseDigest(b, alice, LIMIT / 2), 4);
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.LimitReached.selector, 0));
        gate.release(b, alice, LIMIT / 2, sigs);
        vm.warp(block.timestamp + 12 hours);
        gate.release(b, alice, LIMIT / 2, sigs);
    }

    function test_the_guardian_can_only_pause_and_not_for_good() public {
        _start();
        uint256 id = _lock(bob, 40e18);
        bytes[] memory sigs = _sign(gate.releaseDigest(id, bob, 40e18), 4);
        vm.expectRevert(BridgeBase.OnlyGuardian.selector);
        gate.pause();
        vm.prank(guardian);
        gate.pause();
        uint64 until = gate.pausedUntil();
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.IsPaused.selector, until));
        gate.release(id, bob, 40e18, sigs);
        vm.warp(until);
        vm.prank(guardian);
        vm.expectRevert(BridgeBase.PausedRecently.selector);
        gate.pause();
        gate.release(id, bob, 40e18, sigs);
    }

    function test_signers_can_remove_the_guardian_and_end_its_pause() public {
        _start();
        vm.prank(guardian);
        gate.pause();
        bytes[] memory sigs = _sign(gate.settingsDigest(0, address(0), 2 * LIMIT), 4);
        gate.setSettings(address(0), 2 * LIMIT, sigs);
        assertEq(gate.pausedUntil(), block.timestamp);
        assertEq(gate.guardian(), address(0));
        assertEq(gate.dailyLimit(), 2 * LIMIT);
        vm.expectRevert();
        gate.setSettings(address(0), 2 * LIMIT, sigs);
    }

    function test_signers_hand_over_and_the_old_ones_are_out() public {
        _start();
        uint256 id = _lock(bob, 40e18);
        bytes[] memory old = _sign(gate.releaseDigest(id, bob, 40e18), 4);
        uint256[] memory next = _keys(7, 4);
        (address[] memory a, uint256[] memory p) = _set(next);
        bytes[] memory sigs = _sign(gate.signersDigest(2, a, p), 4);
        vm.expectRevert(BridgeBase.BadEpoch.selector);
        gate.setSigners(3, a, p, sigs);
        gate.setSigners(2, a, p, sigs);
        assertEq(gate.signerEpoch(), 2);
        assertEq(gate.totalPower(), 400);
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.NotEnoughPower.selector, 0, 400));
        gate.release(id, bob, 40e18, old);
        keys = next;
        gate.release(id, bob, 40e18, _sign(gate.releaseDigest(id, bob, 40e18), 3));
    }

    function test_signer_lists_are_checked() public {
        _start();
        (address[] memory a, uint256[] memory p) = _set(_keys(7, 4));
        (a[0], a[1]) = (a[1], a[0]);
        bytes[] memory sigs = _sign(gate.signersDigest(2, a, p), 4);
        vm.expectRevert(BridgeBase.BadSigners.selector);
        gate.setSigners(2, a, p, sigs);
    }

    function test_only_signers_share_signatures() public {
        _start();
        bytes32 digest = keccak256("x");
        bytes[] memory all = _sign(digest, 4);
        for (uint256 i = 4; i > 0; --i) {
            gate.shareSignature(digest, all[i - 1]);
        }
        gate.shareSignature(digest, all[0]); // again: no change
        (bytes[] memory list, uint256 power) = gate.signaturesFor(digest);
        assertEq(abi.encode(list), abi.encode(all), "in signer order");
        assertEq(power, 400);
        assertTrue(gate.hasShared(digest, vm.addr(keys[0])));
        assertFalse(gate.hasShared(digest, vm.addr(keys[4])));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(uint256(12345), digest);
        vm.expectRevert(NativeGate.OnlySigner.selector);
        gate.shareSignature(digest, abi.encodePacked(r, s, v));
    }

    function test_dust_and_zero_recipient_are_refused() public {
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(BridgeBase.BelowMinimum.selector, MIN));
        vault.lock(alice, (MIN - 1) * RATE);
        vm.expectRevert(BridgeBase.ZeroRecipient.selector);
        vault.lock(address(0), MIN * RATE);
        vm.stopPrank();
    }

    function testFuzz_power_threshold(uint96[5] memory raw, uint8 mask) public {
        _start();
        uint256[] memory next = _keys(11, 5);
        (address[] memory a, uint256[] memory p) = _set(next);
        uint256 total;
        uint256 signed;
        uint256 n;
        for (uint256 i; i < 5; ++i) {
            p[i] = bound(raw[i], 1, type(uint96).max);
            total += p[i];
            if (mask & (1 << i) != 0) (signed, n) = (signed + p[i], n + 1);
        }
        gate.setSigners(2, a, p, _sign(gate.signersDigest(2, a, p), 4));
        uint256 id = _lock(bob, 2e18);
        bytes32 digest = gate.releaseDigest(id, bob, 2e18);
        bytes[] memory sigs = new bytes[](n);
        uint256 k;
        for (uint256 i; i < 5; ++i) {
            if (mask & (1 << i) == 0) continue;
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(next[i], digest);
            sigs[k++] = abi.encodePacked(r, s, v);
        }
        if (signed * 3 <= total * 2) {
            vm.expectRevert(abi.encodeWithSelector(BridgeBase.NotEnoughPower.selector, signed, total));
        }
        gate.release(id, bob, 2e18, sigs);
    }
}

contract Picky {
    bool private _ok;

    function set(bool ok) external {
        _ok = ok;
    }

    receive() external payable {
        require(_ok);
    }
}

/// Random locks, exits, deliveries, waiting and block rewards.
contract BridgeHandler is BridgeFixture {
    struct Transfer {
        address to;
        uint256 amount;
    }

    mapping(uint256 => Transfer) internal inbound;
    mapping(uint256 => Transfer) internal outbound;
    uint256 public pendingIn;
    uint256 public pendingOut;
    uint256 public rewards;
    uint256 public deliveries;

    constructor() {
        BridgeFixture.setUp();
        _lock(alice, 1_000e18);
        _lock(bob, 77e18);
        _start();
        vm.deal(alice, 1_000e18);
        vm.deal(bob, 77e18);
    }

    function ends() external view returns (InferenceToken, SwapVault, NativeGate, address, address) {
        return (token, vault, gate, alice, bob);
    }

    function _who(bool a) private view returns (address) {
        return a ? alice : bob;
    }

    function lock(bool a, uint256 amount) external {
        address who = _who(a);
        uint256 most = token.balanceOf(who) / RATE < LIMIT ? token.balanceOf(who) / RATE : LIMIT;
        if (most < MIN) return;
        amount = bound(amount, MIN, most);
        inbound[_lock(who, amount)] = Transfer(who, amount);
        pendingIn += amount;
    }

    function exit(bool a, uint256 amount) external {
        address who = _who(a);
        uint256 most = who.balance < gate.backed() ? who.balance : gate.backed();
        if (most > LIMIT) most = LIMIT;
        if (most < MIN) return;
        amount = bound(amount, MIN, most);
        vm.prank(who);
        outbound[gate.exit{value: amount}(who)] = Transfer(who, amount);
        pendingOut += amount;
    }

    function deliverIn(uint256 pick) external {
        uint256 count = vault.sentCount() - gate.firstOpenId();
        if (count == 0) return;
        uint256 id = gate.firstOpenId() + (pick % count);
        Transfer memory t = inbound[id];
        if (gate.released(id) || t.amount > gate.room()) return;
        _deliver(gate, id, t.to, t.amount);
        pendingIn -= t.amount;
        deliveries++;
    }

    function deliverOut(uint256 pick) external {
        if (gate.sentCount() == 0) return;
        uint256 id = pick % gate.sentCount();
        Transfer memory t = outbound[id];
        if (vault.released(id) || t.amount > vault.room()) return;
        _deliver(vault, id, t.to, t.amount);
        pendingOut -= t.amount;
        deliveries++;
    }

    function reward(bool a, uint256 amount) external {
        amount = bound(amount, 0, 1_000e18);
        vm.deal(_who(a), _who(a).balance + amount);
        rewards += amount;
    }

    function wait_(uint256 t) external {
        vm.warp(block.timestamp + bound(t, 0, 1 days));
    }
}

contract BridgeInvariantTest is Test {
    BridgeHandler internal h;

    function setUp() public {
        h = new BridgeHandler();
        targetContract(address(h));
        bytes4[] memory s = new bytes4[](6);
        s[0] = h.lock.selector;
        s[1] = h.exit.selector;
        s[2] = h.deliverIn.selector;
        s[3] = h.deliverOut.selector;
        s[4] = h.reward.selector;
        s[5] = h.wait_.selector;
        targetSelector(FuzzSelector({addr: address(h), selectors: s}));
    }

    /// Every token in the vault belongs to a coin on our chain or to a transfer under way.
    function invariant_locked_tokens_match_backed_coins() public view {
        (InferenceToken t, SwapVault v, NativeGate g,,) = h.ends();
        assertEq(t.balanceOf(address(v)), v.totalLocked() * 10);
        assertEq(v.totalLocked(), g.backed() + h.pendingIn() + h.pendingOut());
    }

    /// Coins outside the gate are the backed ones plus rewards. No other coin appears.
    function invariant_no_coin_from_nothing() public view {
        (InferenceToken t,, NativeGate g, address a, address b) = h.ends();
        assertEq(a.balance + b.balance, g.backed() + h.rewards());
        assertEq(address(g).balance, t.totalSupply() / 10 - g.backed());
    }
}
