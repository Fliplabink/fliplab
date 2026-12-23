// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {SystemCheck} from "./SystemCheck.sol";
import {NativeGate} from "../src/bridge/NativeGate.sol";

/// @notice Puts the whole system and the bridge gate into the first block of our own chain. Nothing is broadcast: the
/// contracts are set up here in memory and their code and storage are written to a file for `inferd genesis build`.
/// GENESIS_SWAP=<swap.json> GENESIS_TIME=<unix> GENESIS_CHAIN_ID=<id> GENESIS_OUT=<file> forge script script/Genesis.s.sol --tc Genesis
/// @dev The deployer is an address without a known key, and it hands everything to the timelock in the same step.
contract Genesis is Script, SystemCheck {
    using stdJson for string;

    /// @dev Where our chain offers its native coin as an ERC-20.
    address private constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;

    /// @dev Amounts on our own chain are a tenth, like its supply.
    function paramsPath() internal view override returns (string memory) {
        return string.concat(vm.projectRoot(), "/../config/params.own.json");
    }

    function run() external {
        string memory swap = vm.readFile(vm.envString("GENESIS_SWAP"));
        vm.chainId(vm.envUint("GENESIS_CHAIN_ID"));
        vm.warp(vm.envUint("GENESIS_TIME"));
        address deployer = address(uint160(uint256(keccak256("infer/genesis-deployer/v1"))));

        // Only answers what constructors ask. On the chain itself the real one is built in, so this is not written out.
        vm.etch(NATIVE, address(new NativeStandIn(swap.readUint(".supply"))).code);

        Config memory c;
        c.existingToken = NATIVE;
        c.deployer = deployer;
        c.multisig = vm.envAddress("GOV_MULTISIG");
        c.guardian = vm.envAddress("GUARDIAN");
        c.operatorVerifier = vm.envAddress("OPERATOR_VERIFIER");
        c.rewardSigner = vm.envAddress("REWARD_SIGNER");
        c.rewardStart = uint64(block.timestamp);
        require(
            c.multisig != address(0) && c.guardian != address(0) && c.operatorVerifier != address(0)
                && c.rewardSigner != address(0),
            "a role is the zero address"
        );

        vm.startPrank(deployer);
        deploySystem(c);
        NativeGate gate = new NativeGate(
            c.guardian,
            swap.readUint(".dailyLimit"),
            swap.readUint(".minAmount"),
            swap.readUint(".count"),
            swap.readUint(".total"),
            swap.readAddressArray(".signers"),
            swap.readUintArray(".powers")
        );
        vm.stopPrank();
        checkSystem(c);

        string memory list = "contracts";
        vm.serializeAddress(list, "NativeGate", address(gate));
        vm.serializeAddress(list, "InferenceToken", NATIVE);
        vm.serializeAddress(list, "InferenceGovernor", address(governor));
        vm.serializeAddress(list, "MinerRegistry", address(miners));
        vm.serializeAddress(list, "VerifierRegistry", address(verifiers));
        vm.serializeAddress(list, "ProofRegistry", address(proofs));
        vm.serializeAddress(list, "EvidenceStore", address(evidence));
        vm.serializeAddress(list, "EarningsVault", address(earnings));
        vm.serializeAddress(list, "AuditPool", address(auditPool));
        vm.serializeAddress(list, "StakingPool", address(staking));
        vm.serializeAddress(list, "RewardReserve", address(reserve));
        vm.serializeAddress(list, "SessionEscrow", address(sessions));
        vm.serializeAddress(list, "ComputeChannel", address(channels));
        vm.serializeAddress(list, "SpendVault", address(spendVault));
        vm.serializeAddress(list, "DisputeManager", address(disputes));
        vm.serializeAddress(list, "HashlockEscrow", address(hashlocks));
        string memory contracts = vm.serializeAddress(list, "ComputeUnits", address(units));

        string memory out = vm.envString("GENESIS_OUT");
        vm.writeFile(out, string.concat('{"chainId":', vm.toString(block.chainid), ',"time":', vm.toString(block.timestamp), ',"contracts":', contracts, "}"));
        vm.dumpState(string.concat(out, ".state"));
        console2.log("Wrote", out);
    }
}

contract NativeStandIn {
    uint256 public immutable totalSupply;

    constructor(uint256 supply) {
        totalSupply = supply;
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function balanceOf(address) external pure returns (uint256) {
        return 0;
    }
}
