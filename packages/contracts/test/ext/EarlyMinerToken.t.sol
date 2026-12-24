// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {EarlyMinerToken} from "../../src/EarlyMinerToken.sol";
import {IMinerRegistry} from "../../src/interfaces/IInference.sol";
import {MinerState} from "../../src/interfaces/Types.sol";

contract RegistryDouble {
    mapping(address => MinerState) public stateOf;

    function set(address miner, MinerState s) external {
        stateOf[miner] = s;
    }
}

contract EarlyMinerTokenTest is Test {
    RegistryDouble registry = new RegistryDouble();
    EarlyMinerToken token;
    address distributor = makeAddr("distributor");
    uint256 constant START = 1_800_057_600; // a midnight UTC

    function setUp() public {
        vm.warp(START);
        token = new EarlyMinerToken("Early", "EARLY", IMinerRegistry(address(registry)), distributor, START);
    }

    function _list(uint256 n, uint256 amount) internal pure returns (address[] memory miners, uint256[] memory amounts) {
        (miners, amounts) = (new address[](n), new uint256[](n));
        for (uint256 i; i < n; ++i) {
            (miners[i], amounts[i]) = (address(uint160(1000 + i)), amount);
        }
    }

    function _mint(uint256 day, uint256 n, uint256 amount) internal {
        (address[] memory m, uint256[] memory a) = _list(n, amount);
        vm.prank(distributor);
        token.mintDay(day, m, a);
    }

    function test_thirtyDaysReachTheLimitAndNoMore() public {
        vm.warp(START + 30 days);
        for (uint256 d; d < 30; ++d) _mint(d, 20, 50_000e18);
        assertEq(token.totalSupply(), 30_000_000e18);
        vm.warp(START + 365 days);
        vm.expectRevert(abi.encodeWithSelector(EarlyMinerToken.DayNotFinished.selector, 30));
        _mint(30, 1, 1);
    }

    function test_onlyFinishedDaysAndEachOnce() public {
        vm.warp(START + 1 days - 1);
        vm.expectRevert(abi.encodeWithSelector(EarlyMinerToken.DayNotFinished.selector, 0));
        _mint(0, 1, 1);
        vm.warp(START + 1 days);
        _mint(0, 1, 1);
        vm.expectRevert(abi.encodeWithSelector(EarlyMinerToken.DayAlreadyMinted.selector, 0));
        _mint(0, 1, 1);
        vm.expectRevert(abi.encodeWithSelector(EarlyMinerToken.DayNotFinished.selector, type(uint256).max));
        _mint(type(uint256).max, 1, 1);
    }

    function test_onlyTheDistributor() public {
        vm.warp(START + 1 days);
        (address[] memory m, uint256[] memory a) = _list(1, 1);
        vm.expectRevert(EarlyMinerToken.OnlyDistributor.selector);
        token.mintDay(0, m, a);
        vm.expectRevert(EarlyMinerToken.OnlyDistributor.selector);
        token.forfeit(m[0]);
    }

    function test_badLists() public {
        vm.warp(START + 1 days);
        (address[] memory m, uint256[] memory a) = _list(2, 1);
        vm.startPrank(distributor);
        vm.expectRevert(EarlyMinerToken.BadList.selector);
        token.mintDay(0, new address[](0), new uint256[](0));
        vm.expectRevert(EarlyMinerToken.BadList.selector);
        token.mintDay(0, m, new uint256[](1));
        vm.expectRevert(EarlyMinerToken.BadList.selector);
        token.mintDay(0, m, new uint256[](2)); // nothing for a miner
        m[1] = m[0]; // the same miner twice
        vm.expectRevert(EarlyMinerToken.BadList.selector);
        token.mintDay(0, m, a);
        vm.stopPrank();
        assertFalse(token.dayMinted(0));
    }

    function test_nothingCanBeMoved() public {
        vm.warp(START + 1 days);
        _mint(0, 1, 5e18);
        address miner = address(1000);
        vm.startPrank(miner);
        vm.expectRevert(EarlyMinerToken.NotTransferable.selector);
        token.transfer(address(1), 1);
        vm.expectRevert(EarlyMinerToken.NotTransferable.selector);
        token.approve(address(1), 1);
        vm.expectRevert(EarlyMinerToken.NotTransferable.selector);
        token.transferFrom(miner, address(1), 1);
        assertEq(token.balanceOf(miner), 5e18);
    }

    function test_anEjectedMinerLosesItsTokensAndGetsNoMore() public {
        vm.warp(START + 2 days);
        _mint(0, 2, 5e18);
        address miner = address(1000);
        vm.prank(distributor);
        vm.expectRevert(abi.encodeWithSelector(EarlyMinerToken.MinerNotEjected.selector, miner));
        token.forfeit(miner);
        registry.set(miner, MinerState.Ejected);
        vm.prank(distributor);
        token.forfeit(miner);
        assertEq(token.balanceOf(miner), 0);
        assertEq(token.totalSupply(), 5e18);
        vm.expectRevert(abi.encodeWithSelector(EarlyMinerToken.MinerIsEjected.selector, miner));
        _mint(1, 2, 5e18);
    }

    function test_badSetup() public {
        vm.expectRevert(EarlyMinerToken.BadSetup.selector);
        new EarlyMinerToken("E", "E", IMinerRegistry(address(1000)), distributor, START);
        vm.expectRevert(EarlyMinerToken.BadSetup.selector);
        new EarlyMinerToken("E", "E", IMinerRegistry(address(registry)), address(0), START);
        vm.expectRevert(EarlyMinerToken.BadSetup.selector);
        new EarlyMinerToken("E", "E", IMinerRegistry(address(registry)), distributor, START + 1);
    }

    function testFuzz_limits(uint256[] calldata raw, uint256 day) public {
        vm.assume(raw.length != 0);
        day = bound(day, 0, 29);
        vm.warp(START + 30 days);
        uint256 n = raw.length > 60 ? 60 : raw.length;
        (address[] memory m, uint256[] memory a) = _list(n, 0);
        uint256 total;
        bool over;
        for (uint256 i; i < n; ++i) {
            a[i] = bound(raw[i], 1, 51_000e18);
            total += a[i];
            over = over || a[i] > 50_000e18;
        }
        over = over || total > 1_000_000e18;
        vm.prank(distributor);
        if (over) vm.expectRevert(EarlyMinerToken.OverLimit.selector);
        token.mintDay(day, m, a);
        assertEq(token.totalSupply(), over ? 0 : total);
        assertEq(token.dayMinted(day), !over);
    }
}
