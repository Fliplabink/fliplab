// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {EarlyMinerToken} from "../src/EarlyMinerToken.sol";
import {IMinerRegistry} from "../src/interfaces/IInference.sol";

/// @notice forge script script/EarlyMinerToken.s.sol --rpc-url <url> --broadcast
/// Needs EARLY_TOKEN_NAME, EARLY_TOKEN_SYMBOL, MINER_REGISTRY, DISTRIBUTOR (the auditor's address) and PROGRAMME_START
/// (midnight UTC of POINTS_START, in seconds). On mainnet also CONFIRM_MAINNET=yes. The address then goes into TEST_TOKEN_ADDRESS.
contract DeployEarlyMinerToken is Script {
    function run() external returns (EarlyMinerToken token) {
        if (block.chainid == 4663) {
            require(keccak256(bytes(vm.envOr("CONFIRM_MAINNET", string("")))) == keccak256("yes"), "set CONFIRM_MAINNET=yes");
        }
        vm.startBroadcast();
        token = new EarlyMinerToken(
            vm.envString("EARLY_TOKEN_NAME"),
            vm.envString("EARLY_TOKEN_SYMBOL"),
            IMinerRegistry(vm.envAddress("MINER_REGISTRY")),
            vm.envAddress("DISTRIBUTOR"),
            vm.envUint("PROGRAMME_START")
        );
        vm.stopBroadcast();
        console2.log("EarlyMinerToken", address(token));
    }
}
