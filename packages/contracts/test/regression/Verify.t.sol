// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Fixture} from "../integration/Fixture.sol";
import {System} from "../../script/System.sol";
import {SystemCheck} from "../../script/SystemCheck.sol";
import {InferenceGovernor} from "../../src/InferenceGovernor.sol";
import {DisputeManager} from "../../src/DisputeManager.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// T-15: the deployment file was written from a simulation, so a half-finished deployment looked complete. Verify.s.sol runs
/// these checks against the chain before it writes the file that services and the site read.
contract VerifyRegressionTest is Fixture, SystemCheck {
    function paramsPath() internal view override(System, Fixture) returns (string memory) {
        return Fixture.paramsPath();
    }

    function _expected() internal view returns (Config memory c) {
        c.multisig = multisig;
        c.guardian = guardian;
        c.operatorVerifier = operator;
        c.rewardSigner = rewardSigner;
    }

    function run(Config memory c) external {
        checkSystem(c);
    }

    function _refused() internal {
        (bool ok,) = address(this).call(abi.encodeCall(this.run, (_expected())));
        assertFalse(ok);
    }

    function test_T15_CompleteDeploymentPasses() public {
        this.run(_expected());
    }

    /// Each contract missing on its own, as after a broadcast that stopped halfway.
    function test_T15_EveryMissingContractIsNoticed() public {
        address[] memory owned = ownedContracts();
        for (uint256 i; i < owned.length + 2; ++i) {
            address gone = i < owned.length ? owned[i] : i == owned.length ? address(governor) : address(hashlocks);
            uint256 snap = vm.snapshotState();
            vm.etch(gone, "");
            _refused();
            vm.revertToState(snap);
        }
    }

    /// Ownership not handed over yet, or handed to somebody else.
    function test_T15_EveryWrongOwnerIsNoticed() public {
        address[] memory owned = ownedContracts();
        for (uint256 i; i < owned.length; ++i) {
            uint256 snap = vm.snapshotState();
            vm.prank(address(governor));
            Ownable2Step(owned[i]).transferOwnership(stranger);
            _refused(); // a pending owner is enough
            vm.prank(stranger);
            Ownable2Step(owned[i]).acceptOwnership();
            _refused();
            vm.revertToState(snap);
        }
    }

    function test_T15_WrongRolesAndParametersAreNoticed() public {
        Config memory c = _expected();
        c.guardian = stranger;
        vm.expectRevert();
        this.run(c);
        c = _expected();
        c.multisig = stranger;
        vm.expectRevert("GOV_MULTISIG cannot propose");
        this.run(c);
        c = _expected();
        c.operatorVerifier = stranger;
        vm.expectRevert();
        this.run(c);
        DisputeManager.Params memory p = disputes.getParams();
        p.challengeBond += 1;
        vm.prank(address(governor));
        disputes.setParams(p);
        vm.expectRevert("parameter differs: .dispute.challengeBond");
        this.run(_expected());
    }

    function test_T15_AWireToAnotherContractIsNoticed() public {
        address[] memory a = new address[](1);
        a[0] = multisig;
        governor = new InferenceGovernor(48 hours, a, new address[](1));
        _refused(); // somebody else's timelock
    }
}
