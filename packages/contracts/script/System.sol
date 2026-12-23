// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {CommonBase} from "forge-std/Base.sol";
import {stdJson} from "forge-std/StdJson.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import "../src/interfaces/IInference.sol";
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

/// @notice Deploys, wires and hands over the whole system. Shared by Deploy.s.sol and the integration tests, so the
/// tests exercise the exact sequence and parameters that a real deployment uses.
abstract contract System is CommonBase {
    using stdJson for string;

    struct Config {
        address existingToken; // settlement token launched elsewhere; zero deploys InferenceToken (local and testnet)
        string tokenName;
        string tokenSymbol;
        address[] recipients;
        uint256[] amounts;
        uint256 reserveFunding; // paid by the deployer into RewardReserve
        address deployer; // temporary owner during wiring
        address multisig; // proposer of the timelock and first appeal authority
        address guardian;
        address operatorVerifier;
        address rewardSigner;
        uint64 rewardStart;
        address[] dealTokens; // next to the settlement token
    }

    InferenceToken internal token;
    InferenceGovernor internal governor;
    MinerRegistry internal miners;
    VerifierRegistry internal verifiers;
    ProofRegistry internal proofs;
    EvidenceStore internal evidence;
    EarningsVault internal earnings;
    AuditPool internal auditPool;
    StakingPool internal staking;
    RewardReserve internal reserve;
    SessionEscrow internal sessions;
    ComputeChannel internal channels;
    SpendVault internal spendVault;
    DisputeManager internal disputes;
    HashlockEscrow internal hashlocks;
    ComputeUnits internal units;

    string private _json;

    /// @dev Written by `pnpm --filter @infer/config build`.
    function paramsPath() internal view virtual returns (string memory) {
        return string.concat(vm.projectRoot(), "/../config/params.json");
    }

    function _u(string memory key) private view returns (uint256) {
        return _json.readUint(key);
    }

    function deploySystem(Config memory c) internal {
        _json = vm.readFile(paramsPath());
        _deployCore(c);
        _deployPools(c);
        _deployWork(c);
        _deployDisputesAndExtras(c);
        _wire(c);
        _handOver();
    }

    function _deployCore(Config memory c) private {
        // The variable is only ever used through its ERC-20 functions, so any plain ERC-20 fits here.
        token = c.existingToken == address(0)
            ? new InferenceToken(c.tokenName, c.tokenSymbol, c.recipients, c.amounts)
            : InferenceToken(c.existingToken);

        address[] memory proposers = new address[](1);
        proposers[0] = c.multisig;
        address[] memory executors = new address[](1); // address(0): anyone may execute once the delay has passed
        governor = new InferenceGovernor(_u(".governance.timelockDelay"), proposers, executors);

        miners = new MinerRegistry(
            c.deployer,
            token,
            MinerRegistry.Params({
                minMinerStake: _u(".miner.minMinerStake"),
                capacityBondPerGn: _u(".miner.capacityBondPerGn"),
                maxOpenExposureBps: _u(".miner.maxOpenExposureBps"),
                unstakeDelay: _u(".miner.unstakeDelay"),
                livenessSlashBps: _u(".miner.livenessSlashBps")
            })
        );
        verifiers = new VerifierRegistry(
            c.deployer,
            token,
            c.operatorVerifier,
            VerifierRegistry.Params({
                minVerifierStake: _u(".verifier.minVerifierStake"),
                quorumK: _u(".verifier.quorumK"),
                minSetSize: _u(".verifier.minSetSize"),
                unstakeDelay: _u(".verifier.unstakeDelay")
            })
        );
        proofs = new ProofRegistry(
            c.deployer, verifiers, ProofRegistry.Params({challengeWindow: _u(".dispute.challengeWindow")})
        );
        evidence = new EvidenceStore(
            c.deployer, verifiers, EvidenceStore.Params({evidenceDeadline: _u(".dispute.evidenceDeadline")})
        );
    }

    function _deployPools(Config memory c) private {
        auditPool = new AuditPool(
            c.deployer,
            address(token),
            AuditPool.Params({
                perVerdictFee: _u(".audit.perVerdictFee"),
                epochLength: _u(".audit.epochLength"),
                commitGrace: _u(".audit.commitGrace"),
                revealGrace: _u(".audit.revealGrace"),
                anchorBlocks: _u(".audit.anchorBlocks")
            })
        );
        staking = new StakingPool(
            c.deployer, address(token), StakingPool.Params({stakerUnstakeDelay: _u(".staking.stakerUnstakeDelay")})
        );
        reserve = new RewardReserve(
            c.deployer,
            c.guardian,
            address(token),
            c.rewardSigner,
            c.rewardStart,
            RewardReserve.Params({
                dailyRelease0: _u(".reward.dailyRelease0"),
                rootChallengeWindow: _u(".reward.rootChallengeWindow")
            })
        );
        // These are fixed in RewardReserve; refuse a configuration that says something else.
        require(_u(".reward.eraLength") == reserve.ERA_LENGTH(), "params: eraLength is fixed on-chain");
        require(_u(".reward.eraHalvings") == reserve.ERA_HALVINGS(), "params: eraHalvings is fixed on-chain");
        require(_u(".reward.epochLength") == reserve.EPOCH_LENGTH(), "params: epochLength is fixed on-chain");
        require(_u(".reward.splitBps.stakers") == reserve.STAKER_BPS(), "params: staker share is fixed on-chain");
    }

    function _deployWork(Config memory c) private {
        earnings = new EarningsVault(
            c.deployer,
            token,
            miners,
            proofs,
            EarningsVault.Params({
                minerBps: _u(".split.minerBps"),
                auditBps: _u(".split.auditBps"),
                networkBps: _u(".split.networkBps")
            })
        );
        sessions = new SessionEscrow(
            c.deployer,
            c.guardian,
            token,
            miners,
            proofs,
            earnings,
            SessionEscrow.Params({confirmWindow: _u(".session.confirmWindow"), submitGrace: _u(".session.submitGrace")})
        );
        channels = new ComputeChannel(
            c.deployer,
            c.guardian,
            token,
            miners,
            proofs,
            earnings,
            ComputeChannel.Params({
                challengePeriod: _u(".channel.challengePeriod"),
                maxDuration: _u(".channel.maxDuration")
            })
        );
        spendVault = new SpendVault(c.deployer, token, sessions, channels);
    }

    function _deployDisputesAndExtras(Config memory c) private {
        disputes = new DisputeManager(
            c.deployer,
            address(token),
            DisputeManager.Params({
                responseDeadline: _u(".dispute.responseDeadline"),
                appealWindow: _u(".dispute.appealWindow"),
                challengeBond: _u(".dispute.challengeBond"),
                challengerBountyBps: _u(".dispute.challengerBountyBps")
            })
        );
        address[] memory allowed = new address[](c.dealTokens.length + 1);
        allowed[0] = address(token);
        for (uint256 i; i < c.dealTokens.length; ++i) {
            allowed[i + 1] = c.dealTokens[i];
        }
        hashlocks = new HashlockEscrow(allowed);
        units = new ComputeUnits(
            c.deployer,
            address(token),
            address(miners),
            address(proofs),
            address(sessions),
            address(disputes),
            ComputeUnits.Params({deliveryGrace: _u(".units.deliveryGrace")})
        );
        require(_u(".units.maxDuration") == units.MAX_DURATION(), "params: units.maxDuration is fixed on-chain");
    }

    function _wire(Config memory c) private {
        miners.wire(address(sessions), address(channels), address(earnings), address(disputes), address(auditPool));
        verifiers.wire(address(disputes), address(auditPool));
        proofs.wire(address(sessions), address(channels), address(evidence));
        evidence.wire(address(proofs), address(disputes));
        auditPool.wire(address(disputes), address(verifiers), address(reserve));
        staking.wire(address(reserve));
        reserve.wire(address(staking));
        earnings.wire(
            address(sessions),
            address(channels),
            address(disputes),
            address(verifiers),
            address(auditPool),
            address(spendVault)
        );
        sessions.wire(address(disputes), address(spendVault));
        channels.wire(address(spendVault));
        spendVault.wire(address(earnings));
        disputes.wire(
            address(miners),
            address(verifiers),
            address(proofs),
            address(evidence),
            address(earnings),
            address(sessions),
            address(auditPool)
        );
        // The timelock delay can equal the appeal window, so the multisig itself hears appeals in the operator phase.
        disputes.setAppealAuthority(c.multisig);
        if (c.reserveFunding > 0) {
            token.approve(address(reserve), c.reserveFunding);
            reserve.fund(c.reserveFunding);
        }
    }

    function ownedContracts() internal view returns (address[] memory list) {
        list = new address[](13);
        list[0] = address(miners);
        list[1] = address(verifiers);
        list[2] = address(proofs);
        list[3] = address(evidence);
        list[4] = address(earnings);
        list[5] = address(auditPool);
        list[6] = address(staking);
        list[7] = address(reserve);
        list[8] = address(sessions);
        list[9] = address(channels);
        list[10] = address(spendVault);
        list[11] = address(disputes);
        list[12] = address(units);
    }

    /// @dev Two-step transfer finished in the same run: the timelock accepts through `acceptOwnershipOf`, which needs no
    /// proposal because each current owner has just nominated it.
    function _handOver() private {
        address[] memory list = ownedContracts();
        for (uint256 i; i < list.length; ++i) {
            Ownable2Step(list[i]).transferOwnership(address(governor));
        }
        governor.acceptOwnershipOf(list);
        for (uint256 i; i < list.length; ++i) {
            require(Ownable2Step(list[i]).owner() == address(governor), "ownership handover failed");
        }
    }
}
