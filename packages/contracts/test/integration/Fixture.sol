// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Hashes} from "@openzeppelin/contracts/utils/cryptography/Hashes.sol";
import "../../src/interfaces/IInference.sol";
import {System} from "../../script/System.sol";

/// Real contracts, real parameters, no stand-ins: the same deploySystem() that Deploy.s.sol runs.
abstract contract Fixture is Test, System {
    bytes32 internal constant MODEL = keccak256("model");
    uint256 internal constant SUPPLY = 1_000_000_000e18;
    uint256 internal constant FEE = 1_000e18;
    uint256 internal constant STAKE = 20_000e18;

    address internal multisig = makeAddr("multisig");
    address internal guardian = makeAddr("guardian");
    address internal rewardSigner = makeAddr("rewardSigner");
    address internal operator;
    uint256 internal operatorKey;
    address internal miner;
    uint256 internal minerKey;
    address internal agent;
    uint256 internal agentKey;
    address internal stranger = makeAddr("stranger");

    struct Work {
        bytes32 id;
        WorkResult result;
        TranscriptEntry[] entries;
        bytes32[] leaves; // tree leaf nodes
    }

    mapping(address => uint256) internal keyOf;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        vm.roll(1_000);
        (operator, operatorKey) = _account("operator");
        (miner, minerKey) = _account("miner");
        (agent, agentKey) = _account("agent");

        Config memory c;
        c.tokenName = "Test Token";
        c.tokenSymbol = "TT";
        c.recipients = new address[](1);
        c.recipients[0] = address(this);
        c.amounts = new uint256[](1);
        c.amounts[0] = SUPPLY;
        c.existingToken = _existingToken();
        c.deployer = address(this);
        c.multisig = multisig;
        c.guardian = guardian;
        c.operatorVerifier = operator;
        c.rewardSigner = rewardSigner;
        c.rewardStart = uint64(vm.getBlockTimestamp());
        deploySystem(c);

        _fund(agent, 1_000_000e18);
        _fund(stranger, 1_000_000e18);
        _registerMiner(miner, STAKE);
    }

    /// Zero deploys InferenceToken. A fork test returns a live token whose whole supply it has moved to this contract.
    function _existingToken() internal virtual returns (address) {
        return address(0);
    }

    /// The tests check rules against the fixed amounts in test/params.json. The amounts that get deployed follow the token price
    /// and may differ; Deploy.s.sol and Verify.s.sol check those.
    function paramsPath() internal view virtual override returns (string memory) {
        return string.concat(vm.projectRoot(), "/test/params.json");
    }

    // --- accounts ---

    function _account(string memory name) internal returns (address a, uint256 k) {
        (a, k) = makeAddrAndKey(name);
        keyOf[a] = k;
    }

    function _fund(address who, uint256 amount) internal {
        token.transfer(who, amount);
        address[8] memory spenders = [
            address(sessions),
            address(channels),
            address(spendVault),
            address(disputes),
            address(staking),
            address(miners),
            address(verifiers),
            address(units)
        ];
        vm.startPrank(who);
        for (uint256 i; i < spenders.length; ++i) {
            token.approve(spenders[i], type(uint256).max);
        }
        token.approve(address(hashlocks), type(uint256).max);
        token.approve(address(auditPool), type(uint256).max);
        token.approve(address(reserve), type(uint256).max);
        vm.stopPrank();
    }

    function _registerMiner(address who, uint256 stake) internal {
        _fund(who, stake);
        ModelListing[] memory list = new ModelListing[](1);
        list[0] = ModelListing({modelHash: MODEL, modelId: "org/model", priceInPerM: 1e18, priceOutPerM: 2e18});
        vm.prank(who);
        miners.register("https://miner.example", list, Tier.SOFT, 1_000, stake);
    }

    function _govern(address target, bytes memory data) internal {
        vm.prank(multisig);
        governor.schedule(target, 0, data, bytes32(0), bytes32(0), 48 hours);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        governor.execute(target, 0, data, bytes32(0), bytes32(0));
    }

    function _newVerifier(string memory name) internal returns (address v) {
        (v,) = _account(name);
        _fund(v, 25_000e18);
        vm.prank(address(governor));
        verifiers.setApproved(v, true);
        vm.prank(v);
        verifiers.register(v, 25_000e18);
    }

    // --- transcripts ---

    function _fingerprints(uint256 turn) internal pure returns (bytes memory) {
        return abi.encodePacked("fingerprint", turn);
    }

    function _transcript(bytes32 id, address m, address a, uint32 turns, uint256 total)
        internal
        pure
        returns (Work memory w)
    {
        w.id = id;
        w.entries = new TranscriptEntry[](turns);
        w.leaves = new bytes32[](turns);
        bytes32[] memory prints = new bytes32[](turns);
        for (uint256 i; i < turns; ++i) {
            w.entries[i] = TranscriptEntry({
                sessionId: id,
                turnIndex: i,
                requestHash: keccak256(abi.encode("request", i)),
                responseHash: keccak256(abi.encode("response", i)),
                fingerprintHash: keccak256(_fingerprints(i)),
                inputTokens: 100,
                outputTokens: 50,
                cumulativeAmount: (total * (i + 1)) / turns,
                miner: m,
                agent: a
            });
            w.leaves[i] = keccak256(bytes.concat(keccak256(abi.encode(w.entries[i]))));
            prints[i] = keccak256(bytes.concat(w.entries[i].fingerprintHash));
        }
        w.result = WorkResult({
            transcriptRoot: _root(w.leaves, turns),
            fingerprintCommitment: _root(prints, turns),
            evidenceHash: sha256(abi.encode("evidence", id)),
            turns: turns,
            inputTokens: 100 * turns,
            outputTokens: 50 * turns,
            flopsUsed: 1e15 * uint256(turns)
        });
    }

    function _root(bytes32[] memory nodes, uint256 count) internal pure returns (bytes32) {
        bytes32[] memory level = new bytes32[](count);
        for (uint256 i; i < count; ++i) {
            level[i] = nodes[i];
        }
        for (uint256 len = count; len > 1; len = (len + 1) / 2) {
            for (uint256 i; i < len; i += 2) {
                level[i / 2] = i + 1 < len ? Hashes.commutativeKeccak256(level[i], level[i + 1]) : level[i];
            }
        }
        return level[0];
    }

    function _proof(bytes32[] memory nodes, uint256 index) internal pure returns (bytes32[] memory proof) {
        bytes32[] memory level = new bytes32[](nodes.length);
        for (uint256 i; i < nodes.length; ++i) {
            level[i] = nodes[i];
        }
        bytes32[] memory tmp = new bytes32[](32);
        uint256 n;
        for (uint256 len = nodes.length; len > 1; len = (len + 1) / 2) {
            uint256 sibling = index ^ 1;
            if (sibling < len) tmp[n++] = level[sibling];
            for (uint256 i; i < len; i += 2) {
                level[i / 2] = i + 1 < len ? Hashes.commutativeKeccak256(level[i], level[i + 1]) : level[i];
            }
            index /= 2;
        }
        proof = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            proof[i] = tmp[i];
        }
    }

    // --- signatures ---

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _sigs(uint256 key, bytes32 digest) internal pure returns (bytes[] memory list) {
        list = new bytes[](1);
        list[0] = _sign(key, digest);
    }

    function _verdict(bytes32 disputeId, Verdict v, uint8 round, string memory reason)
        internal
        view
        returns (VerdictData memory)
    {
        IDisputeManager.Dispute memory d = disputes.disputeOf(disputeId);
        return VerdictData({
            disputeId: disputeId,
            workId: d.workId,
            turnIndex: d.turnIndex,
            verdict: uint8(v),
            round: round,
            evidenceHash: keccak256("report"),
            reasonHash: keccak256(bytes(reason))
        });
    }

    // --- work ---

    function _request(address a, uint256 fee) internal view returns (SessionRequest memory) {
        return SessionRequest({
            modelHash: MODEL,
            maxLatencyMs: 60_000,
            flops: 1e15,
            confidential: false,
            fee: fee,
            agent: a,
            preferredMiner: address(0),
            acceptDeadline: uint64(vm.getBlockTimestamp() + 1 hours),
            requestCommitment: keccak256("prompt")
        });
    }

    function _submitted(address a, address m, uint256 fee, uint32 turns) internal returns (Work memory w) {
        vm.prank(a);
        bytes32 id = sessions.postRequest(_request(a, fee));
        w = _acceptAndSubmit(id, a, a, m, fee, turns);
    }

    function _acceptAndSubmit(bytes32 id, address a, address signer, address m, uint256 fee, uint32 turns)
        internal
        returns (Work memory w)
    {
        vm.prank(m);
        sessions.accept(id);
        w = _transcript(id, m, a, turns, fee);
        bytes32 digest = sessions.resultDigest(id, w.result);
        bytes memory agentSig = _sign(keyOf[signer], digest);
        bytes memory minerSig = _sign(keyOf[m], digest);
        vm.prank(m);
        sessions.submitResult(id, w.result, agentSig, minerSig);
    }

    function _settled(address a, address m, uint256 fee, uint32 turns) internal returns (Work memory w) {
        w = _submitted(a, m, fee, turns);
        vm.prank(a);
        sessions.confirm(w.id);
    }

    function _state(Work memory w, uint256 nonce, uint256 amount) internal pure returns (ChannelState memory) {
        return ChannelState({
            channelId: w.id,
            nonce: nonce,
            cumulativeAmount: amount,
            transcriptRoot: w.result.transcriptRoot,
            turnCount: w.result.turns
        });
    }

    function _openChannel(address a, address m, uint256 deposit) internal returns (bytes32 id) {
        vm.prank(a);
        return channels.openChannel(m, MODEL, deposit, uint64(vm.getBlockTimestamp() + 1 days));
    }

    /// Opens and cooperatively closes a channel worth `paid`.
    function _channelWork(address a, address m, uint256 deposit, uint256 paid, uint32 turns)
        internal
        returns (Work memory w)
    {
        bytes32 id = _openChannel(a, m, deposit);
        w = _transcript(id, m, a, turns, paid);
        ChannelState memory s = _state(w, turns, paid);
        bytes memory agentSig = _sign(keyOf[a], channels.stateDigest(s));
        bytes memory minerSig = _sign(keyOf[m], channels.closeDigest(id, s.nonce, paid, w.result));
        vm.prank(m);
        channels.closeCooperative(s, w.result, agentSig, minerSig);
    }

    // --- disputes ---

    function _respond(bytes32 disputeId, Work memory w, uint32 turn) internal {
        bytes32 leaf = keccak256(abi.encode(w.entries[turn]));
        address m = w.entries[turn].miner;
        disputes.respond(
            disputeId, w.entries[turn], _proof(w.leaves, turn), _sign(keyOf[m], disputes.leafDigest(leaf))
        );
    }

    /// Operator-phase verdict.
    function _resolve(bytes32 disputeId, Verdict v) internal {
        bytes32 digest = disputes.verdictDigest(_verdict(disputeId, v, 0, "checked"));
        disputes.resolve(disputeId, v, keccak256("report"), "checked", _sigs(operatorKey, digest));
    }

    function _auditDigest(bytes32 workId, uint32 turn, Verdict v, uint8 round, string memory reason)
        internal
        view
        returns (bytes32)
    {
        return disputes.verdictDigest(
            VerdictData({
                disputeId: disputes.auditId(workId, turn),
                workId: workId,
                turnIndex: turn,
                verdict: uint8(v),
                round: round,
                evidenceHash: keccak256("report"),
                reasonHash: keccak256(bytes(reason))
            })
        );
    }

    function _audit(bytes32 workId, uint32 turn, bool pass) internal {
        bytes32 digest = _auditDigest(workId, turn, pass ? Verdict.Frivolous : Verdict.Fraud, 2, "audit");
        disputes.reportAudit(workId, turn, pass, keccak256("report"), "audit", _sigs(operatorKey, digest));
    }

    /// Every token sits in a known place; the sum of balances always equals the fixed supply.
    function _systemBalance() internal view returns (uint256 sum) {
        address[9] memory holders = [
            address(sessions),
            address(channels),
            address(earnings),
            address(spendVault),
            address(miners),
            address(verifiers),
            address(auditPool),
            address(disputes),
            address(staking)
        ];
        for (uint256 i; i < holders.length; ++i) {
            sum += token.balanceOf(holders[i]);
        }
        sum += token.balanceOf(address(reserve)) + token.balanceOf(address(hashlocks)) + token.balanceOf(address(units));
    }
}
