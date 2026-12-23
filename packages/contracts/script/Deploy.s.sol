// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {System} from "./System.sol";

/// @notice forge script script/Deploy.s.sol --rpc-url <url> --broadcast [--account <keystore> --sender <address>]
/// Environment: see packages/contracts/README.md. Parameters come from packages/config/params.json.
contract Deploy is Script, System {
    using stdJson for string;

    uint256 private constant MAINNET = 4663;
    uint256 private constant TESTNET = 46630;
    uint256 private constant LOCAL = 31337;

    function run() external {
        require(
            block.chainid == MAINNET || block.chainid == TESTNET || block.chainid == LOCAL, "Unsupported chain id"
        );
        if (block.chainid == MAINNET) {
            require(
                keccak256(bytes(vm.envOr("CONFIRM_MAINNET", string("")))) == keccak256("yes"),
                "Mainnet needs CONFIRM_MAINNET=yes"
            );
        }
        uint256 startBlock = _rpcBlockNumber();

        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        deploySystem(_config(deployer));
        vm.stopBroadcast();

        _report(startBlock);
    }

    /// @dev On the local chain only, missing roles fall back to the deployer. Elsewhere every value must be given.
    function _config(address deployer) private view returns (Config memory c) {
        bool local = block.chainid == LOCAL;
        c.tokenSymbol = vm.envString("TOKEN_SYMBOL");
        c.existingToken = vm.envOr("TOKEN_ADDRESS", address(0));
        // On mainnet the token comes from its own launch. This script never creates one there.
        require(block.chainid != MAINNET || c.existingToken != address(0), "Mainnet needs TOKEN_ADDRESS");
        c.deployer = deployer;
        c.multisig = _role("GOV_MULTISIG", local, deployer);
        c.guardian = _role("GUARDIAN", local, deployer);
        c.operatorVerifier = _role("OPERATOR_VERIFIER", local, deployer);
        c.rewardSigner = _role("REWARD_SIGNER", local, deployer);
        c.rewardStart = uint64(vm.envOr("REWARD_START", block.timestamp));
        require(c.rewardStart >= block.timestamp - 1 days, "REWARD_START is in the past");
        c.dealTokens = vm.envOr("DEAL_TOKENS", ",", new address[](0));
        c.reserveFunding = vm.envOr("RESERVE_FUNDING", uint256(0));
        if (c.existingToken == address(0)) {
            c.tokenName = vm.envString("TOKEN_NAME");
            require(
                bytes(c.tokenName).length > 0 && bytes(c.tokenSymbol).length > 0, "TOKEN_NAME and TOKEN_SYMBOL are empty"
            );
            _allocation(c, local);
        } else {
            _checkExistingToken(c);
        }
        if (!local) require(c.multisig != deployer, "GOV_MULTISIG must not be the deployer key");
    }

    function _role(string memory name, bool local, address fallback_) private view returns (address a) {
        a = local ? vm.envOr(name, fallback_) : vm.envAddress(name);
        require(a != address(0), string.concat(name, " is the zero address"));
    }

    /// @dev The settlement token is immutable in every contract, so a wrong address cannot be corrected later.
    function _checkExistingToken(Config memory c) private view {
        address t = c.existingToken;
        require(t.code.length > 0, "TOKEN_ADDRESS has no code");
        require(
            t != 0x6a45E05B82FE3cA90e92a8b6801E27d38F41D101 && t != 0xd3FCec4E6C6bF5D7369A912Dd52AB810F9b266d1,
            "TOKEN_ADDRESS is on the deny list"
        );
        IERC20Metadata m = IERC20Metadata(t);
        require(m.decimals() == 18, "TOKEN_ADDRESS must have 18 decimals");
        require(keccak256(bytes(m.symbol())) == keccak256(bytes(c.tokenSymbol)), "TOKEN_SYMBOL does not match the token");
        uint256 supply = vm.readFile(paramsPath()).readUint(".token.totalSupply");
        // Holders may have burned some, so the live supply can be lower than at launch.
        require(m.totalSupply() <= supply && m.totalSupply() >= supply / 2, "TOKEN_ADDRESS supply is unexpected");
        require(m.balanceOf(c.deployer) >= c.reserveFunding, "Deployer does not hold RESERVE_FUNDING");
    }

    /// @dev ALLOCATION_RECIPIENTS and ALLOCATION_AMOUNTS (base units) plus RESERVE_FUNDING must add up to the supply.
    function _allocation(Config memory c, bool local) private view {
        uint256 supply = vm.readFile(paramsPath()).readUint(".token.totalSupply");
        address[] memory to = vm.envOr("ALLOCATION_RECIPIENTS", ",", new address[](0));
        uint256[] memory amounts = vm.envOr("ALLOCATION_AMOUNTS", ",", new uint256[](0));
        if (local && to.length == 0) {
            to = new address[](1);
            to[0] = c.deployer;
            amounts = new uint256[](1);
            amounts[0] = supply - c.reserveFunding;
        }
        require(to.length > 0 && to.length == amounts.length, "ALLOCATION_RECIPIENTS and ALLOCATION_AMOUNTS differ in length");
        uint256 sum = c.reserveFunding;
        for (uint256 i; i < amounts.length; ++i) {
            sum += amounts[i];
        }
        require(sum == supply, "Allocation plus RESERVE_FUNDING must equal token.totalSupply");
        uint256 extra = c.reserveFunding > 0 ? 1 : 0;
        c.recipients = new address[](to.length + extra);
        c.amounts = new uint256[](to.length + extra);
        for (uint256 i; i < to.length; ++i) {
            c.recipients[i] = to[i];
            c.amounts[i] = amounts[i];
        }
        if (extra == 1) {
            c.recipients[to.length] = c.deployer; // moved into RewardReserve in the same run
            c.amounts[to.length] = c.reserveFunding;
        }
    }

    function _report(uint256 startBlock) private {
        string memory list = "contracts";
        vm.serializeAddress(list, "InferenceToken", address(token));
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

        string memory json = string.concat(
            '{"chainId":',
            vm.toString(block.chainid),
            ',"startBlock":',
            vm.toString(startBlock),
            ',"deployedAt":',
            vm.toString(block.timestamp),
            ',"contracts":',
            contracts,
            ',"dealTokens":',
            _dealTokens(),
            "}"
        );
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) || vm.isContext(VmSafe.ForgeContext.ScriptResume)) {
            // Runs before the transactions are mined, so elsewhere than on a local chain the file is only a proposal.
            string memory path = string.concat(
                vm.envOr("DEPLOYMENTS_DIR", string.concat(vm.projectRoot(), "/../../deployments")), // set by rehearsals
                "/",
                vm.toString(block.chainid),
                block.chainid == LOCAL ? ".json" : ".unverified.json"
            );
            vm.writeJson(json, path);
            console2.log("Wrote", path);
            if (block.chainid != LOCAL) console2.log("Once everything is mined, run script/Verify.s.sol to get the final file");
        } else {
            console2.log("Dry run, no deployment file written:");
            console2.log(json);
        }
    }

    function _dealTokens() private view returns (string memory out) {
        address[] memory list = vm.envOr("DEAL_TOKENS", ",", new address[](0));
        out = "[";
        for (uint256 i; i < list.length; ++i) {
            IERC20Metadata t = IERC20Metadata(list[i]);
            out = string.concat(
                out,
                i == 0 ? "" : ",",
                '{"address":"',
                vm.toString(list[i]),
                '","symbol":"',
                t.symbol(),
                '","decimals":',
                vm.toString(t.decimals()),
                "}"
            );
        }
        out = string.concat(out, "]");
    }

    /// @dev Asked from the node, because block.number on Arbitrum-based chains is the settlement layer's block number.
    function _rpcBlockNumber() private returns (uint256 n) {
        bytes memory raw = vm.rpc("eth_blockNumber", "[]");
        for (uint256 i; i < raw.length; ++i) {
            n = (n << 8) | uint8(raw[i]);
        }
    }
}
