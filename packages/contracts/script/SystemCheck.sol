// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {stdJson} from "forge-std/StdJson.sol";
import {System} from "./System.sol";

/// @notice Read-only proof that a deployment is complete: code at every address, one token, every wire, every owner, every role
/// and every parameter as in packages/config/params.json. Reverts with a sentence that names the first difference.
/// @dev Cannot tell whether the code is ours. Source verification on the explorer does that.
abstract contract SystemCheck is System {
    using stdJson for string;

    string private _params;

    function checkSystem(Config memory c) internal {
        _params = vm.readFile(paramsPath());
        _checkCode();
        _checkWiring();
        _checkOwners(c);
        _checkRoles(c);
        _checkParams();
    }

    function _checkCode() private view {
        address[] memory owned = ownedContracts();
        for (uint256 i; i < owned.length; ++i) {
            require(owned[i].code.length > 0, string.concat("no code at ", vm.toString(owned[i])));
        }
        require(address(token).code.length > 0, "no code at the token");
        require(address(governor).code.length > 0, "no code at InferenceGovernor");
        require(address(hashlocks).code.length > 0, "no code at HashlockEscrow");
    }

    function _checkWiring() private view {
        address[9] memory money = [
            address(miners), address(verifiers), address(earnings), address(auditPool), address(staking), address(reserve),
            address(sessions), address(channels), address(spendVault)
        ];
        for (uint256 i; i < money.length; ++i) {
            _is(money[i], "token()", address(token));
        }
        _is(address(disputes), "token()", address(token));
        _is(address(units), "token()", address(token));
        require(hashlocks.isAllowed(address(token)), "HashlockEscrow does not allow the token");

        address[] memory owned = ownedContracts();
        for (uint256 i; i + 1 < owned.length; ++i) {
            // The last one, ComputeUnits, takes all its peers in the constructor.
            require(_word(owned[i], "wired()") == 1, string.concat("not wired: ", vm.toString(owned[i])));
        }

        _is(address(miners), "sessionEscrow()", address(sessions));
        _is(address(miners), "computeChannel()", address(channels));
        _is(address(miners), "earningsVault()", address(earnings));
        _is(address(miners), "disputeManager()", address(disputes));
        _is(address(miners), "slashingSink()", address(auditPool));
        _is(address(verifiers), "disputeManager()", address(disputes));
        _is(address(verifiers), "auditPool()", address(auditPool));
        _is(address(proofs), "verifierRegistry()", address(verifiers));
        _is(address(proofs), "sessionEscrow()", address(sessions));
        _is(address(proofs), "computeChannel()", address(channels));
        _is(address(proofs), "evidenceStore()", address(evidence));
        _is(address(evidence), "verifierRegistry()", address(verifiers));
        _is(address(evidence), "proofRegistry()", address(proofs));
        _is(address(evidence), "disputeManager()", address(disputes));
        _is(address(earnings), "minerRegistry()", address(miners));
        _is(address(earnings), "proofRegistry()", address(proofs));
        _is(address(earnings), "sessionEscrow()", address(sessions));
        _is(address(earnings), "computeChannel()", address(channels));
        _is(address(earnings), "disputeManager()", address(disputes));
        _is(address(earnings), "verifierRegistry()", address(verifiers));
        _is(address(earnings), "auditPool()", address(auditPool));
        _is(address(earnings), "spendVault()", address(spendVault));
        _is(address(auditPool), "disputeManager()", address(disputes));
        _is(address(auditPool), "verifierRegistry()", address(verifiers));
        _is(address(auditPool), "rewardReserve()", address(reserve));
        _is(address(staking), "rewardReserve()", address(reserve));
        _is(address(reserve), "stakingPool()", address(staking));
        _is(address(sessions), "minerRegistry()", address(miners));
        _is(address(sessions), "proofRegistry()", address(proofs));
        _is(address(sessions), "earningsVault()", address(earnings));
        _is(address(sessions), "disputeManager()", address(disputes));
        _is(address(sessions), "spendVault()", address(spendVault));
        _is(address(channels), "minerRegistry()", address(miners));
        _is(address(channels), "proofRegistry()", address(proofs));
        _is(address(channels), "earningsVault()", address(earnings));
        _is(address(channels), "spendVault()", address(spendVault));
        _is(address(spendVault), "sessionEscrow()", address(sessions));
        _is(address(spendVault), "computeChannel()", address(channels));
        _is(address(spendVault), "earningsVault()", address(earnings));
        _is(address(disputes), "minerRegistry()", address(miners));
        _is(address(disputes), "verifierRegistry()", address(verifiers));
        _is(address(disputes), "proofRegistry()", address(proofs));
        _is(address(disputes), "evidenceStore()", address(evidence));
        _is(address(disputes), "earningsVault()", address(earnings));
        _is(address(disputes), "sessionEscrow()", address(sessions));
        _is(address(disputes), "auditPool()", address(auditPool));
        _is(address(units), "minerRegistry()", address(miners));
        _is(address(units), "proofRegistry()", address(proofs));
        _is(address(units), "sessionEscrow()", address(sessions));
        _is(address(units), "disputeManager()", address(disputes));
    }

    function _checkOwners(Config memory c) private view {
        address[] memory owned = ownedContracts();
        for (uint256 i; i < owned.length; ++i) {
            _is(owned[i], "owner()", address(governor));
            _is(owned[i], "pendingOwner()", address(0));
        }
        require(governor.getMinDelay() == _params.readUint(".governance.timelockDelay"), "timelock delay differs");
        require(governor.hasRole(governor.PROPOSER_ROLE(), c.multisig), "GOV_MULTISIG cannot propose");
        require(governor.hasRole(governor.CANCELLER_ROLE(), c.multisig), "GOV_MULTISIG cannot cancel");
        require(governor.hasRole(governor.EXECUTOR_ROLE(), address(0)), "execution is not open to everyone");
        require(governor.hasRole(governor.DEFAULT_ADMIN_ROLE(), address(governor)), "the timelock does not administer itself");
        require(!governor.hasRole(governor.DEFAULT_ADMIN_ROLE(), c.multisig), "GOV_MULTISIG can bypass the timelock");
    }

    function _checkRoles(Config memory c) private view {
        _is(address(disputes), "appealAuthority()", c.multisig);
        _is(address(sessions), "guardian()", c.guardian);
        _is(address(channels), "guardian()", c.guardian);
        _is(address(reserve), "guardian()", c.guardian);
        _is(address(verifiers), "operatorVerifier()", c.operatorVerifier);
        _is(address(reserve), "rewardSigner()", c.rewardSigner);
    }

    function _checkParams() private view {
        string[] memory k = new string[](5);
        (k[0], k[1], k[2], k[3], k[4]) = (
            ".miner.minMinerStake", ".miner.capacityBondPerGn", ".miner.maxOpenExposureBps", ".miner.unstakeDelay", ".miner.livenessSlashBps"
        );
        _same(address(miners), k);
        k = new string[](4);
        (k[0], k[1], k[2], k[3]) =
            (".verifier.minVerifierStake", ".verifier.quorumK", ".verifier.minSetSize", ".verifier.unstakeDelay");
        _same(address(verifiers), k);
        (k[0], k[1], k[2], k[3]) =
            (".dispute.responseDeadline", ".dispute.appealWindow", ".dispute.challengeBond", ".dispute.challengerBountyBps");
        _same(address(disputes), k);
        k = new string[](3);
        (k[0], k[1], k[2]) = (".split.minerBps", ".split.auditBps", ".split.networkBps");
        _same(address(earnings), k);
        k = new string[](2);
        (k[0], k[1]) = (".session.confirmWindow", ".session.submitGrace");
        _same(address(sessions), k);
        (k[0], k[1]) = (".channel.challengePeriod", ".channel.maxDuration");
        _same(address(channels), k);
        k = new string[](1);
        k[0] = ".dispute.challengeWindow";
        _same(address(proofs), k);
        k[0] = ".dispute.evidenceDeadline";
        _same(address(evidence), k);
        _value(address(units), "deliveryGrace()", ".units.deliveryGrace");
        _value(address(staking), "stakerUnstakeDelay()", ".staking.stakerUnstakeDelay");
        _value(address(auditPool), "perVerdictFee()", ".audit.perVerdictFee");
        _value(address(auditPool), "epochLength()", ".audit.epochLength");
        _value(address(auditPool), "commitGrace()", ".audit.commitGrace");
        _value(address(auditPool), "revealGrace()", ".audit.revealGrace");
        _value(address(auditPool), "anchorBlocks()", ".audit.anchorBlocks");
        _value(address(reserve), "rootChallengeWindow()", ".reward.rootChallengeWindow");
        _value(address(reserve), "currentDailyRelease()", ".reward.dailyRelease0");
    }

    // --- helpers ---

    /// @dev `getParams()` of every contract returns a struct of uint256 only, so its words can be compared one by one.
    function _same(address at, string[] memory keys) private view {
        (bool ok, bytes memory out) = at.staticcall(abi.encodeWithSignature("getParams()"));
        require(ok && out.length == keys.length * 32, string.concat("getParams fails at ", vm.toString(at)));
        for (uint256 i; i < keys.length; ++i) {
            uint256 have;
            assembly {
                have := mload(add(add(out, 32), mul(i, 32)))
            }
            require(have == _params.readUint(keys[i]), string.concat("parameter differs: ", keys[i]));
        }
    }

    function _value(address at, string memory getter, string memory key) private view {
        require(_word(at, getter) == _params.readUint(key), string.concat("parameter differs: ", key));
    }

    function _is(address at, string memory getter, address expected) private view {
        address have = address(uint160(_word(at, getter)));
        require(
            have == expected,
            string.concat(getter, " of ", vm.toString(at), " is ", vm.toString(have), ", expected ", vm.toString(expected))
        );
    }

    function _word(address at, string memory getter) private view returns (uint256) {
        (bool ok, bytes memory out) = at.staticcall(abi.encodeWithSignature(getter));
        require(ok && out.length == 32, string.concat(getter, " fails at ", vm.toString(at)));
        return abi.decode(out, (uint256));
    }
}
