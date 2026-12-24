// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import "./interfaces/IInference.sol";

/// @notice Adapter for a hardware attestation service. Until one is set, the HARD tier does not exist.
interface IAttestationVerifier {
    function isAttested(address miner) external view returns (bool);
}

/// @title MinerRegistry
/// @notice Miner identity, stake, model list, and the amount of open work each stake is covering.
/// Stake can only leave through the miner's own withdrawal, a liveness penalty, or a fraud verdict.
contract MinerRegistry is IMinerRegistry, Wired, Bounded, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 minMinerStake;
        uint256 capacityBondPerGn;
        uint256 maxOpenExposureBps;
        uint256 unstakeDelay;
        uint256 livenessSlashBps;
    }

    struct Miner {
        MinerState state;
        Tier tier;
        bool suspended;
        uint64 withdrawableAt;
        uint64 lastSeen;
        uint256 stake;
        uint256 lockedExposure;
        uint256 activeWork;
        uint256 openDisputes;
        uint256 capacityGn;
        uint256 load;
        string endpoint;
        ModelListing[] models;
    }

    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_ENDPOINT_BYTES = 200;
    uint256 public constant MAX_MODEL_ID_BYTES = 100;
    uint256 public constant MAX_MODELS = 32;

    uint256 public constant MIN_STAKE_LOWER = 1e18;
    uint256 public constant MIN_STAKE_UPPER = 10_000_000e18;
    uint256 public constant CAPACITY_BOND_UPPER = 1_000_000e18;
    uint256 public constant EXPOSURE_BPS_LOWER = 100;
    uint256 public constant EXPOSURE_BPS_UPPER = 10_000;
    /// @dev Zero is safe: `withdrawStake` also needs every recorded job past its challenge window and no open dispute.
    uint256 public constant UNSTAKE_DELAY_LOWER = 0;
    uint256 public constant UNSTAKE_DELAY_UPPER = 60 days;
    uint256 public constant LIVENESS_BPS_UPPER = 500;

    /// @dev Chains that exist on one computer only: a plain test node, and our own chain with local validators.
    uint256 private constant LOCAL_CHAIN_ID = 31337;
    uint256 private constant LOCAL_OWN_CHAIN_ID = 35472;

    IERC20 public immutable token;
    Params private _params;
    address public sessionEscrow;
    address public computeChannel;
    address public earningsVault;
    address public disputeManager;
    IAuditPool public slashingSink;
    IAttestationVerifier public attestationVerifier;

    mapping(address => Miner) private _miners;
    /// index + 1 in Miner.models
    mapping(address => mapping(bytes32 => uint256)) private _modelIndex;

    event ParamsUpdated(Params params);
    event AttestationVerifierSet(address indexed verifier);
    event MinerSuspended(address indexed miner, bool suspended);

    error AlreadyRegistered();
    error Banned();
    error NotActive();
    error NotUnstaking();
    error Suspended();
    error StakeTooLow(uint256 have, uint256 need);
    error HardTierUnavailable();
    error NotAttested();
    error BadEndpoint();
    error BadModel();
    error TooManyModels();
    error UnknownModel();
    error ZeroAmount();
    error StillLocked(uint256 withdrawableAt);
    error OpenWorkRemaining(uint256 activeWork);
    error DisputeOpen();
    error ExposureExceeded(uint256 wouldBe, uint256 max);

    constructor(address owner_, IERC20 token_, Params memory params_) Wired(owner_) {
        token = IERC20(_nonZero(address(token_)));
        _setParams(params_);
    }

    // ---------------------------------------------------------------- admin

    function wire(address sessionEscrow_, address computeChannel_, address earningsVault_, address disputeManager_, address slashingSink_)
        external
        onlyOwner
        onlyOnce
    {
        sessionEscrow = _nonZero(sessionEscrow_);
        computeChannel = _nonZero(computeChannel_);
        earningsVault = _nonZero(earningsVault_);
        disputeManager = _nonZero(disputeManager_);
        slashingSink = IAuditPool(_nonZero(slashingSink_));
    }

    /// @notice One-time switch that makes the HARD tier available.
    function setAttestationVerifier(address verifier) external onlyOwner {
        if (address(attestationVerifier) != address(0)) revert AlreadyWired();
        attestationVerifier = IAttestationVerifier(_nonZero(verifier));
        emit AttestationVerifierSet(verifier);
    }

    function setParams(Params calldata params_) external onlyOwner {
        _setParams(params_);
    }

    function _setParams(Params memory p) private {
        _bound("minMinerStake", p.minMinerStake, MIN_STAKE_LOWER, MIN_STAKE_UPPER);
        _bound("capacityBondPerGn", p.capacityBondPerGn, 0, CAPACITY_BOND_UPPER);
        _bound("maxOpenExposureBps", p.maxOpenExposureBps, EXPOSURE_BPS_LOWER, EXPOSURE_BPS_UPPER);
        _bound("unstakeDelay", p.unstakeDelay, UNSTAKE_DELAY_LOWER, UNSTAKE_DELAY_UPPER);
        _bound("livenessSlashBps", p.livenessSlashBps, 0, LIVENESS_BPS_UPPER);
        _params = p;
        emit ParamsUpdated(p);
    }

    // ---------------------------------------------------------------- miner

    /// @inheritdoc IMinerRegistry
    function register(string calldata endpoint, ModelListing[] calldata models, Tier tier, uint256 capacityGn, uint256 stakeAmount)
        external
        nonReentrant
    {
        Miner storage m = _miners[msg.sender];
        if (m.state == MinerState.Ejected) revert Banned();
        if (m.state != MinerState.None) revert AlreadyRegistered();
        if (tier == Tier.HARD) {
            if (address(attestationVerifier) == address(0)) revert HardTierUnavailable();
            if (!attestationVerifier.isAttested(msg.sender)) revert NotAttested();
        }
        uint256 need = requiredStake(capacityGn);
        if (stakeAmount < need) revert StakeTooLow(stakeAmount, need);
        if (models.length > MAX_MODELS) revert TooManyModels();
        _checkEndpoint(endpoint);

        m.state = MinerState.Active;
        m.tier = tier;
        m.endpoint = endpoint;
        m.capacityGn = capacityGn;
        m.stake = stakeAmount;
        m.lastSeen = uint64(block.timestamp);
        emit MinerRegistered(msg.sender, endpoint, tier, capacityGn, stakeAmount);
        for (uint256 i; i < models.length; ++i) {
            _setModel(m, models[i]);
        }
        token.safeTransferFrom(msg.sender, address(this), stakeAmount);
    }

    /// @inheritdoc IMinerRegistry
    function updateMiner(string calldata endpoint, uint256 capacityGn) external {
        Miner storage m = _active(msg.sender);
        _checkEndpoint(endpoint);
        if (capacityGn > m.capacityGn) {
            uint256 need = requiredStake(capacityGn);
            if (m.stake < need) revert StakeTooLow(m.stake, need);
        }
        m.endpoint = endpoint;
        m.capacityGn = capacityGn;
        emit MinerUpdated(msg.sender, endpoint, capacityGn);
    }

    /// @inheritdoc IMinerRegistry
    function setModel(ModelListing calldata listing) external {
        _setModel(_active(msg.sender), listing);
    }

    /// @inheritdoc IMinerRegistry
    function removeModel(bytes32 modelHash) external {
        Miner storage m = _active(msg.sender);
        uint256 idx = _modelIndex[msg.sender][modelHash];
        if (idx == 0) revert UnknownModel();
        uint256 last = m.models.length;
        if (idx != last) {
            ModelListing storage moved = m.models[last - 1];
            _modelIndex[msg.sender][moved.modelHash] = idx;
            m.models[idx - 1] = moved;
        }
        m.models.pop();
        delete _modelIndex[msg.sender][modelHash];
        emit ModelRemoved(msg.sender, modelHash);
    }

    /// @inheritdoc IMinerRegistry
    function addStake(uint256 amount) external nonReentrant {
        Miner storage m = _active(msg.sender);
        if (amount == 0) revert ZeroAmount();
        m.stake += amount;
        emit StakeAdded(msg.sender, amount, m.stake);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    /// @inheritdoc IMinerRegistry
    function heartbeat(uint256 load) external {
        Miner storage m = _active(msg.sender);
        m.load = load;
        m.lastSeen = uint64(block.timestamp);
        emit Heartbeat(msg.sender, load, block.timestamp);
    }

    /// @inheritdoc IMinerRegistry
    /// @dev Work already accepted can still be finished while unstaking; new work cannot be taken.
    function requestUnstake() external {
        Miner storage m = _active(msg.sender);
        m.state = MinerState.Unstaking;
        m.withdrawableAt = uint64(block.timestamp + _params.unstakeDelay);
        emit UnstakeRequested(msg.sender, m.withdrawableAt);
    }

    /// @inheritdoc IMinerRegistry
    function withdrawStake() external nonReentrant {
        Miner storage m = _miners[msg.sender];
        if (m.state != MinerState.Unstaking) revert NotUnstaking();
        if (block.timestamp < m.withdrawableAt) revert StillLocked(m.withdrawableAt);
        if (m.activeWork != 0) revert OpenWorkRemaining(m.activeWork);
        if (m.openDisputes != 0 || m.suspended) revert DisputeOpen();
        uint256 amount = m.stake;
        for (uint256 i; i < m.models.length; ++i) {
            delete _modelIndex[msg.sender][m.models[i].modelHash];
        }
        delete _miners[msg.sender];
        emit StakeWithdrawn(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    // ---------------------------------------------------------------- work accounting

    /// @inheritdoc IMinerRegistry
    function openWork(address miner, uint256 exposure) external {
        if (msg.sender != sessionEscrow && msg.sender != computeChannel) revert Unauthorized(msg.sender);
        Miner storage m = _active(miner);
        if (m.suspended) revert Suspended();
        if (exposure != 0) {
            uint256 next = m.lockedExposure + exposure;
            uint256 max = (m.stake * _params.maxOpenExposureBps) / BPS;
            if (next > max) revert ExposureExceeded(next, max);
            m.lockedExposure = next;
        }
        ++m.activeWork;
    }

    /// @inheritdoc IMinerRegistry
    function closeWork(address miner, uint256 exposure) external {
        if (msg.sender != sessionEscrow && msg.sender != computeChannel && msg.sender != earningsVault) {
            revert Unauthorized(msg.sender);
        }
        Miner storage m = _miners[miner];
        m.lockedExposure -= exposure;
        --m.activeWork;
    }

    /// @inheritdoc IMinerRegistry
    /// @dev Never more than `cap`, the fee of the missed job. Otherwise a buyer could post tiny jobs, withhold the prompt and
    /// grind down a large stake.
    function slashLiveness(address miner, bytes32 workId, uint256 cap) external nonReentrant returns (uint256 slashed) {
        if (msg.sender != sessionEscrow) revert Unauthorized(msg.sender);
        Miner storage m = _miners[miner];
        slashed = (m.stake * _params.livenessSlashBps) / BPS;
        if (slashed > cap) slashed = cap;
        m.stake -= slashed;
        emit MinerSlashed(miner, workId, slashed, true);
        if (slashed != 0) {
            token.forceApprove(address(slashingSink), slashed);
            slashingSink.deposit(slashed);
        }
    }

    // ---------------------------------------------------------------- disputes

    modifier onlyDisputeManager() {
        if (msg.sender != disputeManager) revert Unauthorized(msg.sender);
        _;
    }

    /// @inheritdoc IMinerRegistry
    function freeze(address miner) external onlyDisputeManager {
        Miner storage m = _miners[miner];
        emit MinerFrozen(miner, true, ++m.openDisputes);
    }

    /// @inheritdoc IMinerRegistry
    function unfreeze(address miner) external onlyDisputeManager {
        Miner storage m = _miners[miner];
        uint256 left = --m.openDisputes;
        emit MinerFrozen(miner, left != 0, left);
    }

    /// @inheritdoc IMinerRegistry
    function setSuspended(address miner, bool suspended) external onlyDisputeManager {
        _miners[miner].suspended = suspended;
        emit MinerSuspended(miner, suspended);
    }

    /// @inheritdoc IMinerRegistry
    function slashAll(address miner, bytes32 workId, address to) external onlyDisputeManager nonReentrant returns (uint256 slashed) {
        _nonZero(to);
        Miner storage m = _miners[miner];
        slashed = m.stake;
        m.stake = 0;
        emit MinerSlashed(miner, workId, slashed, false);
        if (m.state != MinerState.Ejected) {
            m.state = MinerState.Ejected;
            emit MinerEjected(miner, workId);
        }
        if (slashed != 0) token.safeTransfer(to, slashed);
    }

    // ---------------------------------------------------------------- views

    function getParams() external view returns (Params memory) {
        return _params;
    }

    /// @inheritdoc IMinerRegistry
    function isActiveMiner(address miner) external view returns (bool) {
        Miner storage m = _miners[miner];
        return m.state == MinerState.Active && !m.suspended;
    }

    /// @inheritdoc IMinerRegistry
    /// @dev False unless the miner is Active, so a stale listing is never matched.
    function servesModel(address miner, bytes32 modelHash) external view returns (bool) {
        return _miners[miner].state == MinerState.Active && _modelIndex[miner][modelHash] != 0;
    }

    function tierOf(address miner) external view returns (Tier) {
        return _miners[miner].tier;
    }

    function stateOf(address miner) external view returns (MinerState) {
        return _miners[miner].state;
    }

    function isFrozen(address miner) external view returns (bool) {
        return _miners[miner].openDisputes != 0;
    }

    function isSuspended(address miner) external view returns (bool) {
        return _miners[miner].suspended;
    }

    function openDisputesOf(address miner) external view returns (uint256) {
        return _miners[miner].openDisputes;
    }

    function withdrawableAtOf(address miner) external view returns (uint256) {
        return _miners[miner].withdrawableAt;
    }

    function stakeOf(address miner) external view returns (uint256) {
        return _miners[miner].stake;
    }

    /// @inheritdoc IMinerRegistry
    function requiredStake(uint256 capacityGn) public view returns (uint256) {
        return _params.minMinerStake + capacityGn * _params.capacityBondPerGn;
    }

    function lockedExposureOf(address miner) external view returns (uint256) {
        return _miners[miner].lockedExposure;
    }

    function activeWorkOf(address miner) external view returns (uint256) {
        return _miners[miner].activeWork;
    }

    function modelsOf(address miner) external view returns (ModelListing[] memory) {
        return _miners[miner].models;
    }

    function capacityOf(address miner) external view returns (uint256 capacityGn, uint256 load, uint256 lastSeen) {
        Miner storage m = _miners[miner];
        return (m.capacityGn, m.load, m.lastSeen);
    }

    function endpointOf(address miner) external view returns (string memory) {
        return _miners[miner].endpoint;
    }

    // ---------------------------------------------------------------- internals

    function _active(address miner) private view returns (Miner storage m) {
        m = _miners[miner];
        if (m.state != MinerState.Active) revert NotActive();
    }

    function _setModel(Miner storage m, ModelListing calldata l) private {
        uint256 idLen = bytes(l.modelId).length;
        if (l.modelHash == bytes32(0) || idLen == 0 || idLen > MAX_MODEL_ID_BYTES) revert BadModel();
        uint256 idx = _modelIndex[msg.sender][l.modelHash];
        if (idx == 0) {
            if (m.models.length == MAX_MODELS) revert TooManyModels();
            m.models.push(l);
            _modelIndex[msg.sender][l.modelHash] = m.models.length;
        } else {
            m.models[idx - 1] = l;
        }
        emit ModelListed(msg.sender, l.modelHash, l.modelId, l.priceInPerM, l.priceOutPerM);
    }

    /// @dev https only, printable ASCII without spaces. Plain http to loopback is accepted on the local dev chain alone.
    function _checkEndpoint(string calldata endpoint) private view {
        bytes calldata b = bytes(endpoint);
        if (b.length > MAX_ENDPOINT_BYTES) revert BadEndpoint();
        for (uint256 i; i < b.length; ++i) {
            if (b[i] < 0x21 || b[i] > 0x7e) revert BadEndpoint();
        }
        if (_hostAfter(b, "https://")) return;
        bool local = block.chainid == LOCAL_CHAIN_ID || block.chainid == LOCAL_OWN_CHAIN_ID;
        if (local && (_loopback(b, "http://127.0.0.1") || _loopback(b, "http://localhost"))) return;
        revert BadEndpoint();
    }

    function _startsWith(bytes calldata b, bytes memory prefix) private pure returns (bool) {
        return b.length >= prefix.length && keccak256(b[:prefix.length]) == keccak256(prefix);
    }

    function _hostAfter(bytes calldata b, bytes memory scheme) private pure returns (bool) {
        return b.length > scheme.length && _startsWith(b, scheme) && b[scheme.length] != "/";
    }

    function _loopback(bytes calldata b, bytes memory origin) private pure returns (bool) {
        if (!_startsWith(b, origin)) return false;
        return b.length == origin.length || b[origin.length] == ":" || b[origin.length] == "/";
    }
}
