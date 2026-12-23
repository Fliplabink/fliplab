// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, stdError} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Wired} from "../../src/base/Wired.sol";
import {Bounded} from "../../src/base/Bounded.sol";
import {PausableNew} from "../../src/base/PausableNew.sol";
import {InferenceToken} from "../../src/InferenceToken.sol";
import {MinerRegistry} from "../../src/MinerRegistry.sol";
import {VerifierRegistry} from "../../src/VerifierRegistry.sol";
import {ProofRegistry} from "../../src/ProofRegistry.sol";
import {EvidenceStore} from "../../src/EvidenceStore.sol";
import {EarningsVault} from "../../src/EarningsVault.sol";
import {SessionEscrow} from "../../src/SessionEscrow.sol";
import {ComputeChannel} from "../../src/ComputeChannel.sol";
import {SpendVault} from "../../src/SpendVault.sol";
import "../../src/interfaces/IInference.sol";

/// Collects deposits only.
contract PoolDouble {
    IERC20 public immutable token;

    constructor(IERC20 t) {
        token = t;
    }

    function deposit(uint256 amount) external {
        require(amount != 0, "zero");
        token.transferFrom(msg.sender, address(this), amount);
    }
}

/// Provides the verdict digest; everything else is driven with vm.prank from its address.
contract DisputeDouble {
    function verdictDigest(VerdictData calldata v) external view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), v));
    }
}

/// Minimal ERC-1271 account owned by one key.
contract Wallet1271 {
    address public immutable key;

    constructor(address k) {
        key = k;
    }

    function isValidSignature(bytes32 digest, bytes calldata sig) external view returns (bytes4) {
        (address r,,) = ECDSA.tryRecover(digest, sig);
        return r == key ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    function exec(address to, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = to.call(data);
        require(ok, "call failed");
        return ret;
    }
}

contract Attestor {
    mapping(address => bool) public isAttested;

    function set(address a, bool v) external {
        isAttested[a] = v;
    }
}

abstract contract CoreBase is Test {
    InferenceToken token;
    MinerRegistry mr;
    VerifierRegistry vr;
    ProofRegistry pr;
    EvidenceStore es;
    EarningsVault ev;
    SessionEscrow se;
    ComputeChannel cc;
    SpendVault sv;
    PoolDouble pool;
    DisputeDouble dm;

    address gov = makeAddr("gov");
    address guardian = makeAddr("guardian");
    address stranger = makeAddr("stranger");
    address operator;
    uint256 operatorKey;
    address miner;
    uint256 minerKey;
    address agent;
    uint256 agentKey;
    address delegate;
    uint256 delegateKey;

    bytes32 constant MODEL = keccak256("weights");
    uint256 constant STAKE = 20_000e18;
    uint256 constant T0 = 1_800_000_000;

    function setUp() public virtual {
        vm.warp(T0);
        (operator, operatorKey) = makeAddrAndKey("operator");
        (miner, minerKey) = makeAddrAndKey("miner");
        (agent, agentKey) = makeAddrAndKey("agent");
        (delegate, delegateKey) = makeAddrAndKey("delegate");

        address[] memory to = new address[](1);
        uint256[] memory amt = new uint256[](1);
        to[0] = address(this);
        amt[0] = 1_000_000_000e18;
        // deployCode instead of `new`: otherwise via-IR optimises all nine contracts again inside every test contract.
        token = InferenceToken(vm.deployCode("InferenceToken.sol:InferenceToken", abi.encode("Token", "TKN", to, amt)));
        pool = new PoolDouble(token);
        dm = new DisputeDouble();
        mr = MinerRegistry(vm.deployCode("MinerRegistry.sol:MinerRegistry", abi.encode(gov, token, minerParams())));
        vr = VerifierRegistry(vm.deployCode("VerifierRegistry.sol:VerifierRegistry", abi.encode(gov, token, operator, VerifierRegistry.Params(25_000e18, 2, 3, 10 days))));
        pr = ProofRegistry(vm.deployCode("ProofRegistry.sol:ProofRegistry", abi.encode(gov, vr, ProofRegistry.Params(7 days))));
        es = EvidenceStore(vm.deployCode("EvidenceStore.sol:EvidenceStore", abi.encode(gov, vr, EvidenceStore.Params(2 hours))));
        ev = EarningsVault(vm.deployCode("EarningsVault.sol:EarningsVault", abi.encode(gov, token, mr, pr, EarningsVault.Params(8500, 100, 1400))));
        se = SessionEscrow(vm.deployCode("SessionEscrow.sol:SessionEscrow", abi.encode(gov, guardian, token, mr, pr, ev, SessionEscrow.Params(24 hours, 10 minutes))));
        cc = ComputeChannel(vm.deployCode("ComputeChannel.sol:ComputeChannel", abi.encode(gov, guardian, token, mr, pr, ev, ComputeChannel.Params(24 hours, 30 days))));
        sv = SpendVault(vm.deployCode("SpendVault.sol:SpendVault", abi.encode(gov, token, se, cc)));

        vm.startPrank(gov);
        mr.wire(address(se), address(cc), address(ev), address(dm), address(pool));
        vr.wire(address(dm), address(pool));
        pr.wire(address(se), address(cc), address(es));
        es.wire(address(pr), address(dm));
        ev.wire(address(se), address(cc), address(dm), address(vr), address(pool), address(sv));
        se.wire(address(dm), address(sv));
        cc.wire(address(sv));
        sv.wire(address(ev));
        vm.stopPrank();

        fund(agent, 1_000_000e18);
        registerMiner(miner);
    }

    function minerParams() internal pure returns (MinerRegistry.Params memory) {
        return MinerRegistry.Params(10_000e18, 1e18, 5000, 10 days, 100);
    }

    function fund(address who, uint256 amount) internal {
        token.transfer(who, amount);
        address[6] memory spenders = [address(mr), address(vr), address(se), address(cc), address(sv), address(ev)];
        vm.startPrank(who);
        for (uint256 i; i < spenders.length; ++i) {
            token.approve(spenders[i], type(uint256).max);
        }
        vm.stopPrank();
    }

    function listing(bytes32 h) internal pure returns (ModelListing memory) {
        return ModelListing(h, "org/model", 1e18, 2e18);
    }

    function models1() internal pure returns (ModelListing[] memory m) {
        m = new ModelListing[](1);
        m[0] = listing(MODEL);
    }

    function registerMiner(address m) internal {
        fund(m, STAKE);
        vm.prank(m);
        mr.register("https://miner.example", models1(), Tier.SOFT, 100, STAKE);
    }

    function result(uint32 turns) internal pure returns (WorkResult memory) {
        return WorkResult(keccak256("root"), keccak256("fp"), keccak256("evidence"), turns, 100, 200, 1e12);
    }

    function sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function request(uint256 fee) internal view returns (SessionRequest memory) {
        return SessionRequest(MODEL, 1500, 1e12, false, fee, agent, address(0), uint64(block.timestamp + 1 hours), keccak256("prompt"));
    }

    function post(uint256 fee) internal returns (bytes32 id) {
        SessionRequest memory r = request(fee);
        vm.prank(agent);
        id = se.postRequest(r);
    }

    function accepted(uint256 fee) internal returns (bytes32 id) {
        id = post(fee);
        vm.prank(miner);
        se.accept(id);
    }

    function submit(bytes32 id, bool coSign) internal {
        WorkResult memory r = result(1);
        bytes32 d = se.resultDigest(id, r);
        bytes memory a = coSign ? sign(agentKey, d) : bytes("");
        bytes memory m = sign(minerKey, d);
        vm.prank(miner);
        se.submitResult(id, r, a, m);
    }

    function submitted(uint256 fee) internal returns (bytes32 id) {
        id = accepted(fee);
        submit(id, true);
    }

    function settled(uint256 fee) internal returns (bytes32 id) {
        id = submitted(fee);
        vm.prank(agent);
        se.confirm(id);
    }

    function statusOf(bytes32 id) internal view returns (SessionStatus st) {
        (, st,,,,) = se.sessionOf(id);
    }

    function openChan(uint256 deposit) internal returns (bytes32 id) {
        uint64 exp = uint64(block.timestamp + 1 days);
        vm.prank(agent);
        id = cc.openChannel(miner, MODEL, deposit, exp);
    }

    function chanStatus(bytes32 id) internal view returns (ChannelStatus st) {
        (,,,,,, st,,,) = cc.channelOf(id);
    }

    function state(bytes32 id, uint256 nonce, uint256 amount, uint32 turns) internal pure returns (ChannelState memory) {
        return ChannelState(id, nonce, amount, keccak256("root"), turns);
    }

    function unauthorized(address who) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(Wired.Unauthorized.selector, who);
    }

    function notOwner(address who) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, who);
    }
}
