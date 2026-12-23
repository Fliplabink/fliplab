// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {HashlockEscrow} from "../../src/HashlockEscrow.sol";

/// Runs only when RH_RPC_MAINNET is set. State changes stay in the local fork.
contract DealTokensForkTest is Test {
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant CBBTC = 0xCEC185eB182c47d1bA1EFc84e6959e18cd620Be4;
    HashlockEscrow escrow;
    bool forked;

    function setUp() public {
        string memory url = vm.envOr("RH_RPC_MAINNET", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url); // only to ask for the head
        // Public RPC nodes behind one URL disagree about the newest block, so read from slightly behind it.
        uint256 behind = vm.envOr("FORK_BLOCKS_BEHIND", uint256(200));
        vm.createSelectFork(url, _head() - behind);
        forked = true;
        assertEq(block.chainid, 4663);
        address[] memory list = new address[](2);
        (list[0], list[1]) = (USDG, CBBTC);
        escrow = new HashlockEscrow(list);
    }

    modifier onlyFork() {
        if (!forked) {
            vm.skip(true);
            return;
        }
        _;
    }

    function _roundTrip(address token, uint256 amount, uint8 decimals) internal {
        IERC20Metadata t = IERC20Metadata(token);
        assertEq(t.decimals(), decimals);
        address alice = makeAddr("alice");
        address bob = makeAddr("bob");
        deal(token, alice, amount * 2);
        bytes32 h = sha256(abi.encodePacked(bytes32("secret")));
        uint64 timeout = uint64(block.timestamp + 1 days);
        vm.startPrank(alice);
        t.approve(address(escrow), amount * 2);
        bytes32 a = escrow.lock(token, amount, bob, h, timeout);
        bytes32 b = escrow.lock(token, amount, bob, h, timeout);
        vm.stopPrank();
        escrow.claim(a, "secret");
        assertEq(t.balanceOf(bob), amount);
        vm.warp(timeout);
        escrow.refund(b);
        assertEq(t.balanceOf(alice), amount);
        assertEq(t.balanceOf(address(escrow)), 0);
    }

    function test_Fork_USDG() public onlyFork {
        _roundTrip(USDG, 250e6, 6);
    }

    function test_Fork_cbBTC() public onlyFork {
        _roundTrip(CBBTC, 1e7, 8);
    }

    function test_Fork_DenyList() public onlyFork {
        address[2] memory denied = [escrow.DENIED_WBTC(), escrow.DENIED_CBBTC()];
        for (uint256 i; i < 2; ++i) {
            assertGt(denied[i].code.length, 0);
            assertFalse(escrow.isAllowed(denied[i]));
            vm.expectRevert(abi.encodeWithSelector(HashlockEscrow.TokenDenied.selector, denied[i]));
            escrow.lock(denied[i], 1, address(1), "h", uint64(block.timestamp + 1 days));
            address[] memory list = new address[](1);
            list[0] = denied[i];
            vm.expectRevert(abi.encodeWithSelector(HashlockEscrow.TokenDenied.selector, denied[i]));
            new HashlockEscrow(list);
        }
    }

    function _head() private returns (uint256 n) {
        bytes memory raw = vm.rpc("eth_blockNumber", "[]");
        for (uint256 i; i < raw.length; ++i) {
            n = (n << 8) | uint8(raw[i]);
        }
    }
}
