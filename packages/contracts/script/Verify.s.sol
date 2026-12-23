// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {SystemCheck} from "./SystemCheck.sol";
import {InferenceToken} from "../src/InferenceToken.sol";
import {InferenceGovernor} from "../src/InferenceGovernor.sol";
import {MinerRegistry} from "../src/MinerRegistry.sol";
import {VerifierRegistry} from "../src/VerifierRegistry.sol";
import {ProofRegistry} from "../src/ProofRegistry.sol";
import {EvidenceStore} from "../src/EvidenceStore.sol";
import {EarningsVault} from "../src/EarningsVault.sol";
import {AuditPool} from "../src/AuditPool.sol";
import {StakingPool} from "../src/StakingPool.sol";
import {RewardReserve} from "../src/RewardReserve.sol";
import {SessionEscrow} from "../src/SessionEscrow.sol";
import {ComputeChannel} from "../src/ComputeChannel.sol";
import {SpendVault} from "../src/SpendVault.sol";
import {DisputeManager} from "../src/DisputeManager.sol";
import {HashlockEscrow} from "../src/HashlockEscrow.sol";
import {ComputeUnits} from "../src/ComputeUnits.sol";

/// @notice forge script script/Verify.s.sol --rpc-url <url>
/// Sends nothing. Deploy.s.sol writes deployments/<chainId>.unverified.json before its transactions are mined. This script reads
/// that file, checks what is really on the chain and only then writes deployments/<chainId>.json, which everything else reads.
/// Needs the same GOV_MULTISIG, GUARDIAN, OPERATOR_VERIFIER, REWARD_SIGNER and, when it was set, TOKEN_ADDRESS.
contract Verify is Script, SystemCheck {
    using stdJson for string;

    string private _file;

    function run() external {
        string memory base = string.concat(
            vm.envOr("DEPLOYMENTS_DIR", string.concat(vm.projectRoot(), "/../../deployments")), "/", vm.toString(block.chainid)
        );
        string memory source = string.concat(base, ".unverified.json");
        require(vm.exists(source), string.concat("Run Deploy.s.sol with --broadcast first: no ", source));
        _file = vm.readFile(source);
        require(_file.readUint(".chainId") == block.chainid, "The file is for another chain");
        _load();

        Config memory c;
        c.existingToken = vm.envOr("TOKEN_ADDRESS", address(0));
        c.multisig = vm.envAddress("GOV_MULTISIG");
        c.guardian = vm.envAddress("GUARDIAN");
        c.operatorVerifier = vm.envAddress("OPERATOR_VERIFIER");
        c.rewardSigner = vm.envAddress("REWARD_SIGNER");
        require(c.existingToken == address(0) || c.existingToken == address(token), "The file names another token than TOKEN_ADDRESS");
        checkSystem(c);

        string memory target = string.concat(base, ".json");
        vm.writeFile(target, _file);
        vm.removeFile(source);
        console2.log("Every address, wire, owner, role and parameter is as expected. Wrote", target);
    }

    function _load() private {
        token = InferenceToken(_at("InferenceToken"));
        governor = InferenceGovernor(payable(_at("InferenceGovernor")));
        miners = MinerRegistry(_at("MinerRegistry"));
        verifiers = VerifierRegistry(_at("VerifierRegistry"));
        proofs = ProofRegistry(_at("ProofRegistry"));
        evidence = EvidenceStore(_at("EvidenceStore"));
        earnings = EarningsVault(_at("EarningsVault"));
        auditPool = AuditPool(_at("AuditPool"));
        staking = StakingPool(_at("StakingPool"));
        reserve = RewardReserve(_at("RewardReserve"));
        sessions = SessionEscrow(_at("SessionEscrow"));
        channels = ComputeChannel(_at("ComputeChannel"));
        spendVault = SpendVault(_at("SpendVault"));
        disputes = DisputeManager(_at("DisputeManager"));
        hashlocks = HashlockEscrow(_at("HashlockEscrow"));
        units = ComputeUnits(_at("ComputeUnits"));
    }

    function _at(string memory name) private view returns (address) {
        return _file.readAddress(string.concat(".contracts.", name));
    }
}
