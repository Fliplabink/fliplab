// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Fixture} from "../integration/Fixture.sol";
import {ComputeUnits} from "../../src/ComputeUnits.sol";
import {IComputeUnits, SessionRequest} from "../../src/interfaces/IInference.sol";
import {IERC1155Receiver} from "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";
import {ERC1155Holder} from "@openzeppelin/contracts/token/ERC1155/utils/ERC1155Holder.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract ReenteringBuyer is ERC1155Holder {
    ComputeUnits immutable units;
    uint256 immutable id;
    bool public blocked;

    constructor(ComputeUnits u, uint256 i, IERC20 t) {
        units = u;
        id = i;
        t.approve(address(u), type(uint256).max);
    }

    function go() external {
        units.buy(id, 1);
    }

    function onERC1155Received(address, address, uint256, uint256, bytes memory) public override returns (bytes4) {
        try units.redeem(id, 1, "job") {
            blocked = false;
        } catch {
            blocked = true;
        }
        return this.onERC1155Received.selector;
    }
}

contract ComputeUnitsTest is Fixture {
    uint256 constant PRICE = 10e18;
    uint256 constant BOND = 4e18;
    uint256 id;
    uint64 start;
    uint64 end;

    function setUp() public override {
        super.setUp();
        _fund(miner, 1_000e18);
        start = uint64(vm.getBlockTimestamp() + 1 hours);
        end = start + 10 days;
        vm.prank(miner);
        id = units.createReservation(MODEL, 1e15, start, end, PRICE, BOND, 100);
    }

    function test_Create_Validation() public {
        assertEq(token.balanceOf(address(units)), 100 * BOND);
        IComputeUnits.Reservation memory r = units.reservationOf(id);
        assertEq(r.miner, miner);
        assertEq(r.unitsTotal, 100);
        vm.prank(agent);
        vm.expectRevert(ComputeUnits.NotActiveMiner.selector);
        units.createReservation(MODEL, 1, start, end, 1, 1, 1);
        vm.startPrank(miner);
        vm.expectRevert(ComputeUnits.ModelNotServed.selector);
        units.createReservation("x", 1, start, end, 1, 1, 1);
        vm.expectRevert(ComputeUnits.BadWindow.selector);
        units.createReservation(MODEL, 1, start, start, 1, 1, 1);
        vm.expectRevert(ComputeUnits.BadWindow.selector);
        units.createReservation(MODEL, 1, start, start + 30 days + 1, 1, 1, 1);
        vm.expectRevert(ComputeUnits.BadWindow.selector);
        units.createReservation(MODEL, 1, uint64(vm.getBlockTimestamp() - 1), end, 1, 1, 1);
        vm.expectRevert(ComputeUnits.ZeroValue.selector);
        units.createReservation(MODEL, 1, start, end, 1, 0, 1);
        vm.expectRevert();
        units.createReservation(MODEL, type(uint256).max, start, end, 1, 1, 2);
        vm.stopPrank();
    }

    function test_BuyTransferRedeemConfirm() public {
        vm.startPrank(agent);
        vm.expectRevert(ComputeUnits.ZeroValue.selector);
        units.buy(id, 0);
        vm.expectRevert(ComputeUnits.NotEnoughUnits.selector);
        units.buy(id, 101);
        units.buy(id, 10);
        units.safeTransferFrom(agent, stranger, id, 4, "");
        vm.expectRevert(ComputeUnits.OutsideWindow.selector);
        units.redeem(id, 1, "job");
        vm.stopPrank();
        vm.warp(start);
        vm.prank(agent);
        vm.expectRevert(ComputeUnits.ZeroValue.selector); // a delivery is matched by the commitment
        units.redeem(id, 1, 0);
        vm.prank(stranger);
        vm.expectRevert(); // only holds 4
        units.redeem(id, 5, "job");
        vm.prank(agent);
        bytes32 rid = units.redeem(id, 6, "job");
        assertEq(units.commitmentOf(rid), "job");
        assertEq(units.balanceOf(agent, id), 0);

        // The miner submits the holder's signature.
        bytes memory bad = _sign(minerKey, units.deliveryDigest(rid));
        vm.prank(miner);
        vm.expectRevert(ComputeUnits.BadSignature.selector);
        units.confirmDelivery(rid, bad);
        uint256 before = token.balanceOf(miner);
        bytes memory good = _sign(agentKey, units.deliveryDigest(rid));
        units.confirmDelivery(rid, good);
        assertEq(token.balanceOf(miner) - before, 6 * (PRICE + BOND));
        vm.expectRevert(ComputeUnits.NotOpen.selector);
        units.confirmDelivery(rid, good);
        (,,,,, uint8 state) = units.redemptionOf(rid);
        assertEq(state, 2);

        vm.prank(stranger);
        rid = units.redeem(id, 1, "job");
        vm.prank(stranger);
        units.confirmDelivery(rid, ""); // direct
    }

    function test_UndeliveredIsRefunded() public {
        vm.prank(agent);
        units.buy(id, 5);
        vm.warp(end - 1);
        vm.prank(agent);
        bytes32 rid = units.redeem(id, 2, "job");
        vm.warp(end);
        vm.prank(miner);
        units.settleReservation(id); // 3 idle units plus unsold bonds; the open redemption stays backed
        vm.prank(agent);
        vm.expectRevert(ComputeUnits.OutsideWindow.selector);
        units.redeem(id, 1, "job");
        vm.expectRevert(abi.encodeWithSelector(ComputeUnits.DeliveryStillPossible.selector, end - 1 + 1 days));
        units.claimRefund(rid);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        uint256 holderBefore = token.balanceOf(agent);
        uint256 minerBefore = token.balanceOf(miner);
        vm.prank(stranger); // anyone; the money goes to its owners
        units.claimRefund(rid);
        assertEq(token.balanceOf(agent) - holderBefore, 2 * PRICE);
        assertEq(token.balanceOf(miner) - minerBefore, 2 * BOND);
        assertEq(token.balanceOf(address(units)), 0);
        vm.expectRevert(ComputeUnits.NotOpen.selector);
        units.claimRefund(rid);
        vm.prank(miner);
        vm.expectRevert(ComputeUnits.AlreadySettled.selector);
        units.settleReservation(id);
        vm.prank(miner);
        vm.expectRevert(ComputeUnits.AlreadySettled.selector);
        units.cancelUnsold(id);
        vm.prank(agent);
        vm.expectRevert(ComputeUnits.SaleClosed.selector);
        units.buy(id, 1);
    }

    function test_CancelUnsold() public {
        vm.prank(agent);
        units.buy(id, 30);
        vm.expectRevert(ComputeUnits.OnlyMiner.selector);
        units.cancelUnsold(id);
        uint256 before = token.balanceOf(miner);
        vm.startPrank(miner);
        units.cancelUnsold(id);
        assertEq(token.balanceOf(miner) - before, 70 * BOND);
        vm.expectRevert(ComputeUnits.NothingUnsold.selector);
        units.cancelUnsold(id);
        vm.expectRevert(ComputeUnits.NotEnded.selector);
        units.settleReservation(id);
        vm.stopPrank();
        vm.expectRevert(ComputeUnits.OnlyMiner.selector);
        units.settleReservation(id);
        vm.prank(agent);
        vm.expectRevert(ComputeUnits.NotEnoughUnits.selector);
        units.buy(id, 1);
        assertEq(token.balanceOf(address(units)), 30 * (PRICE + BOND));
    }

    /// A session of `who` with `commitment` over `flops`, recorded by the miner.
    function _delivery(address who, bytes32 commitment, uint256 flops) internal returns (Work memory) {
        SessionRequest memory r = _request(who, 1e18);
        r.requestCommitment = commitment;
        r.flops = flops;
        vm.prank(who);
        bytes32 s = sessions.postRequest(r);
        return _acceptAndSubmit(s, who, who, miner, 1e18, 5);
    }

    function test_ProveDelivery_RejectsWrongWork() public {
        Work memory old = _delivery(agent, "job", 1e15);
        vm.prank(agent);
        units.buy(id, 5);
        vm.warp(start);
        vm.prank(agent);
        bytes32 rid = units.redeem(id, 1, "job");
        bytes32[6] memory bad = [
            bytes32("none"),
            old.id, // before the redemption
            _delivery(stranger2(), "job", 1e15).id, // another buyer
            _delivery(agent, "other job", 1e15).id, // not the request the holder named
            _delivery(agent, "job", 1e15 - 1).id, // smaller than the unit
            _settled(agent, miner, 1e18, 5).id // a channel
        ];
        Work memory good = _delivery(agent, "job", 1e15);
        vm.prank(agent);
        vm.expectRevert(ComputeUnits.OnlyMiner.selector);
        units.proveDelivery(rid, good.id);
        vm.startPrank(miner);
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(ComputeUnits.WrongWork.selector);
            units.proveDelivery(rid, bad[i]);
        }
        vm.expectRevert(ComputeUnits.NotProven.selector);
        units.settleDelivery(rid);
        units.proveDelivery(rid, good.id);
        vm.expectRevert(ComputeUnits.NotOpen.selector);
        units.proveDelivery(rid, good.id);
        vm.stopPrank();
        assertEq(units.workOf(rid), good.id);
        vm.expectRevert(ComputeUnits.NotOpen.selector);
        units.claimRefund(rid);
        vm.prank(agent);
        units.confirmDelivery(rid, ""); // the holder may still pay early

        vm.prank(agent);
        rid = units.redeem(id, 1, "job");
        vm.prank(miner);
        vm.expectRevert(ComputeUnits.WorkAlreadyUsed.selector);
        units.proveDelivery(rid, good.id);
        // Work recorded after the deadline does not count.
        vm.warp(vm.getBlockTimestamp() + 1 days + 1);
        Work memory late = _delivery(agent, "job", 1e15);
        vm.prank(miner);
        vm.expectRevert(ComputeUnits.WrongWork.selector);
        units.proveDelivery(rid, late.id);
    }

    function stranger2() internal returns (address a) {
        (a,) = _account("second agent");
        _fund(a, 1_000e18);
    }

    function test_ReentrancyThroughTransferHook() public {
        vm.warp(start);
        ReenteringBuyer b = new ReenteringBuyer(units, id, token);
        token.transfer(address(b), 100e18);
        b.go();
        assertTrue(b.blocked());
        assertEq(units.balanceOf(address(b), id), 1);
    }

    function test_Params() public {
        vm.expectRevert();
        units.setParams(ComputeUnits.Params(1 hours));
        vm.startPrank(address(governor));
        units.setParams(ComputeUnits.Params(1 hours));
        assertEq(units.deliveryGrace(), 1 hours);
        vm.expectRevert();
        units.setParams(ComputeUnits.Params(8 days));
        vm.stopPrank();
    }

    function testFuzz_EveryUnitIsBacked(uint256 bought, uint256 redeemed, uint256 delivered) public {
        bought = bound(bought, 1, 100);
        redeemed = bound(redeemed, 1, bought);
        vm.prank(agent);
        units.buy(id, bought);
        vm.warp(start);
        vm.startPrank(agent);
        bytes32 a = units.redeem(id, redeemed, "job");
        vm.stopPrank();
        vm.warp(end + 2 days);
        vm.prank(agent);
        if (delivered % 2 == 0) units.confirmDelivery(a, "");
        else units.claimRefund(a);
        vm.prank(miner);
        units.settleReservation(id);
        assertEq(token.balanceOf(address(units)), 0);
        assertEq(units.totalEscrowed(), 0);
    }
}
