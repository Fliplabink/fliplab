// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import {PausableNew} from "./base/PausableNew.sol";
import {SigCheck} from "./base/SigCheck.sol";
import "./interfaces/IInference.sol";

/// @title ComputeChannel
/// @notice One-way payment channels from a buyer to a miner.
///
/// Rules that carry the safety argument:
/// 1. The amount paid is the highest `cumulativeAmount` the channel signer ever signed (ties: higher nonce). Since the
///    buyer alone signs states, ordering by nonce first would let it sign a late state with a lower amount.
/// 2. Only a result the miner itself delivered (as caller, or signed in ChannelClose) becomes a proof it can be slashed for.
///    A state posted by the buyer moves the amount and nothing else.
/// 3. The channel signer is a key, never a contract: a contract could withdraw its approval of a state it already used to
///    buy service. Contract wallets pay through a SpendVault delegate key.
/// 4. A better state counts until the channel is settled, also after the challenge period. An outage of the miner or of the
///    chain therefore costs the miner its payment only if somebody finalizes first.
contract ComputeChannel is IComputeChannel, PausableNew, Bounded, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 challengePeriod;
        uint256 maxDuration;
    }

    struct Channel {
        address agent;
        uint64 expiry;
        ChannelStatus status;
        bool viaVault;
        bool hasResult;
        uint32 splitVersion; // payment split fixed at open
        address signer;
        uint64 challengeEndsAt;
        address miner;
        uint32 challengePeriod; // fixed at open
        bytes32 modelHash;
        uint256 deposit;
        uint256 nonce;
        uint256 cumulativeAmount;
        WorkResult result; // latest result delivered by the miner
    }

    bytes32 public constant CHANNEL_STATE_TYPEHASH = keccak256(
        "ChannelState(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 transcriptRoot,uint32 turnCount)"
    );
    bytes32 public constant CHANNEL_CLOSE_TYPEHASH = 
        keccak256("ChannelClose(bytes32 channelId,uint256 nonce,uint256 cumulativeAmount,bytes32 resultHash)");
    uint256 public constant CHALLENGE_PERIOD_LOWER = 6 hours;
    uint256 public constant CHALLENGE_PERIOD_UPPER = 7 days;
    uint256 public constant MAX_DURATION_LOWER = 1 days;
    uint256 public constant MAX_DURATION_UPPER = 90 days;

    IERC20 public immutable token;
    IMinerRegistry public immutable minerRegistry;
    IProofRegistry public immutable proofRegistry;
    IEarningsVault public immutable earningsVault;
    Params private _params;
    address public spendVault;

    mapping(bytes32 => Channel) private _channels;
    /// Next nonce per agent; the channelId is derived from it (SPEC section 1).
    mapping(address => uint256) public nonces;

    event ParamsUpdated(Params params);

    error BadChannel();
    error BadExpiry();
    error ZeroAmount();
    error ModelNotServed();
    error WrongStatus(ChannelStatus status);
    error ExceedsDeposit(uint256 cumulativeAmount, uint256 deposit);
    error StaleState();
    error BadResult();
    error InvalidSignature();
    error SignerMustBeKey();
    error ChallengeRunning(uint64 challengeEndsAt);
    error NotExpired();

    constructor(
        address owner_,
        address guardian_,
        IERC20 token_,
        IMinerRegistry minerRegistry_,
        IProofRegistry proofRegistry_,
        IEarningsVault earningsVault_,
        Params memory params_
    ) Wired(owner_) PausableNew(guardian_) EIP712("infer/channel/v1", "1") {
        token = IERC20(_nonZero(address(token_)));
        minerRegistry = IMinerRegistry(_nonZero(address(minerRegistry_)));
        proofRegistry = IProofRegistry(_nonZero(address(proofRegistry_)));
        earningsVault = IEarningsVault(_nonZero(address(earningsVault_)));
        _setParams(params_);
    }

    // ---------------------------------------------------------------- admin

    function wire(address spendVault_) external onlyOwner onlyOnce {
        spendVault = _nonZero(spendVault_);
    }

    function setParams(Params calldata params_) external onlyOwner {
        _setParams(params_);
    }

    function _setParams(Params memory p) private {
        _bound("challengePeriod", p.challengePeriod, CHALLENGE_PERIOD_LOWER, CHALLENGE_PERIOD_UPPER);
        _bound("maxDuration", p.maxDuration, MAX_DURATION_LOWER, MAX_DURATION_UPPER);
        _params = p;
        emit ParamsUpdated(p);
    }

    // ---------------------------------------------------------------- open

    /// @inheritdoc IComputeChannel
    function openChannel(address miner, bytes32 modelHash, uint256 deposit, uint64 expiry)
        external
        nonReentrant
        whenNewAllowed
        returns (bytes32 channelId)
    {
        return _open(msg.sender, msg.sender, miner, modelHash, deposit, expiry, false);
    }

    /// @inheritdoc IComputeChannel
    function openChannelFor(address agent, address signer, address miner, bytes32 modelHash, uint256 deposit, uint64 expiry)
        external
        nonReentrant
        whenNewAllowed
        returns (bytes32 channelId)
    {
        if (msg.sender != spendVault) revert Unauthorized(msg.sender);
        return _open(_nonZero(agent), _nonZero(signer), miner, modelHash, deposit, expiry, true);
    }

    function _open(address agent, address signer, address miner, bytes32 modelHash, uint256 deposit, uint64 expiry, bool viaVault)
        private
        returns (bytes32 channelId)
    {
        if (deposit == 0) revert ZeroAmount();
        if (!SigCheck.isKeyAccount(signer)) revert SignerMustBeKey();
        if (expiry <= block.timestamp || expiry > block.timestamp + _params.maxDuration) revert BadExpiry();
        if (!minerRegistry.servesModel(miner, modelHash)) revert ModelNotServed();
        channelId = keccak256(abi.encode(block.chainid, address(this), agent, nonces[agent]++));
        Channel storage c = _channels[channelId];
        c.agent = agent;
        c.signer = signer;
        c.miner = miner;
        c.modelHash = modelHash;
        c.deposit = deposit;
        c.expiry = expiry;
        c.viaVault = viaVault;
        c.challengePeriod = uint32(_params.challengePeriod);
        c.splitVersion = earningsVault.splitVersion();
        c.status = ChannelStatus.Open;
        emit ChannelOpened(channelId, agent, miner, signer, modelHash, deposit, expiry);
        minerRegistry.openWork(miner, 0);
        token.safeTransferFrom(msg.sender, address(this), deposit);
    }

    /// @inheritdoc IComputeChannel
    /// @dev Adds new money, so it is stopped by the emergency pause like opening is.
    function topUp(bytes32 channelId, uint256 amount) external nonReentrant whenNewAllowed {
        Channel storage c = _channels[channelId];
        _requireStatus(c, ChannelStatus.Open);
        if (msg.sender != (c.viaVault ? spendVault : c.agent)) revert Unauthorized(msg.sender);
        if (amount == 0) revert ZeroAmount();
        if (block.timestamp >= c.expiry) revert BadExpiry();
        c.deposit += amount;
        emit ChannelToppedUp(channelId, amount, c.deposit);
        token.safeTransferFrom(msg.sender, address(this), amount);
    }

    // ---------------------------------------------------------------- close

    /// @inheritdoc IComputeChannel
    /// @dev Settles at once, whoever submits: both parties signed the same nonce, amount and result. A close that is older
    /// than the state already stored is refused.
    function closeCooperative(ChannelState calldata state, WorkResult calldata result, bytes calldata agentSig, bytes calldata minerSig)
        external
        nonReentrant
    {
        Channel storage c = _channels[state.channelId];
        if (c.status != ChannelStatus.Open && c.status != ChannelStatus.Closing) revert WrongStatus(c.status);
        _checkState(c, state, agentSig);
        bytes32 digest = closeDigest(state.channelId, state.nonce, state.cumulativeAmount, result);
        if (!SigCheck.isValid(c.miner, digest, minerSig)) revert InvalidSignature();
        if (
            state.cumulativeAmount < c.cumulativeAmount
                || (state.cumulativeAmount == c.cumulativeAmount && state.nonce < c.nonce)
        ) revert StaleState();
        c.nonce = state.nonce;
        c.cumulativeAmount = state.cumulativeAmount;
        if (state.cumulativeAmount != 0) _storeResult(c, state, result);
        _settle(state.channelId, c);
    }

    /// @inheritdoc IComputeChannel
    function closeByMiner(ChannelState calldata state, WorkResult calldata result, bytes calldata agentSig) external nonReentrant {
        Channel storage c = _channels[state.channelId];
        _requireStatus(c, ChannelStatus.Open);
        if (msg.sender != c.miner) revert Unauthorized(msg.sender);
        if (state.cumulativeAmount == 0) revert ZeroAmount(); // releaseByMiner covers this case
        _checkState(c, state, agentSig);
        c.nonce = state.nonce;
        c.cumulativeAmount = state.cumulativeAmount;
        _storeResult(c, state, result);
        _startClosing(state.channelId, c);
    }

    /// @inheritdoc IComputeChannel
    function closeByAgent(bytes32 channelId) external nonReentrant {
        Channel storage c = _channels[channelId];
        _requireStatus(c, ChannelStatus.Open);
        if (msg.sender != c.agent && msg.sender != c.signer) revert Unauthorized(msg.sender);
        _startClosing(channelId, c);
    }

    function _startClosing(bytes32 channelId, Channel storage c) private {
        c.status = ChannelStatus.Closing;
        c.challengeEndsAt = uint64(block.timestamp + c.challengePeriod);
        emit ChannelClosing(channelId, msg.sender, c.nonce, c.cumulativeAmount, c.challengeEndsAt);
    }

    /// @inheritdoc IComputeChannel
    /// @dev The buyer side can only raise the amount; its `result` argument is ignored. The miner must attach a result to
    /// every state it posts, and may also attach one when none is stored yet even if the amount does not change.
    /// Accepted for as long as nobody has finalized: a higher signed amount is always the right one.
    function challengeClose(ChannelState calldata state, WorkResult calldata result, bytes calldata agentSig) external nonReentrant {
        Channel storage c = _channels[state.channelId];
        _requireStatus(c, ChannelStatus.Closing);
        bool byMiner = msg.sender == c.miner;
        if (!byMiner && msg.sender != c.agent && msg.sender != c.signer) revert Unauthorized(msg.sender);
        if (state.cumulativeAmount == 0) revert ZeroAmount();
        _checkState(c, state, agentSig);

        bool newer = state.cumulativeAmount > c.cumulativeAmount
            || (state.cumulativeAmount == c.cumulativeAmount && state.nonce > c.nonce);
        if (!newer && !(byMiner && !c.hasResult)) revert StaleState();
        if (newer) {
            c.nonce = state.nonce;
            c.cumulativeAmount = state.cumulativeAmount;
        }
        if (byMiner) _storeResult(c, state, result);
        emit ChannelStateUpdated(state.channelId, c.nonce, c.cumulativeAmount);
    }

    /// @inheritdoc IComputeChannel
    function finalizeClose(bytes32 channelId) external nonReentrant {
        Channel storage c = _channels[channelId];
        _requireStatus(c, ChannelStatus.Closing);
        if (block.timestamp <= c.challengeEndsAt) revert ChallengeRunning(c.challengeEndsAt);
        _settle(channelId, c);
    }

    /// @inheritdoc IComputeChannel
    function releaseByMiner(bytes32 channelId) external nonReentrant {
        Channel storage c = _channels[channelId];
        if (c.status != ChannelStatus.Open && c.status != ChannelStatus.Closing) revert WrongStatus(c.status);
        if (msg.sender != c.miner) revert Unauthorized(msg.sender);
        _refundAll(channelId, c);
    }

    /// @inheritdoc IComputeChannel
    function expire(bytes32 channelId) external nonReentrant {
        Channel storage c = _channels[channelId];
        _requireStatus(c, ChannelStatus.Open);
        if (block.timestamp <= uint256(c.expiry) + c.challengePeriod) revert NotExpired();
        _refundAll(channelId, c);
    }

    // ---------------------------------------------------------------- settlement

    function _settle(bytes32 channelId, Channel storage c) private {
        uint256 paid = c.cumulativeAmount;
        if (paid == 0) {
            _refundAll(channelId, c);
            return;
        }
        c.status = ChannelStatus.Settled;
        uint256 rest = c.deposit - paid;
        // Every path that stores a result also has a state signed by the buyer, so the proof is co-signed. For a channel
        // that covers transcript root, turn count and amount; the token and compute figures are the miner's statement.
        if (c.hasResult) proofRegistry.record(channelId, c.result, c.miner, c.agent, c.signer, true, true);
        token.forceApprove(address(earningsVault), paid);
        (uint256 minerShare, uint256 auditShare, uint256 networkShare) =
            earningsVault.split(channelId, c.miner, c.agent, c.viaVault ? spendVault : c.agent, c.signer, paid, 0, c.splitVersion);
        emit ChannelSettled(channelId, paid, rest, minerShare, auditShare, networkShare);
        _payBack(c, rest);
    }

    function _refundAll(bytes32 channelId, Channel storage c) private {
        c.status = ChannelStatus.Refunded;
        c.cumulativeAmount = 0;
        emit ChannelRefunded(channelId, c.deposit);
        minerRegistry.closeWork(c.miner, 0);
        _payBack(c, c.deposit);
    }

    function _payBack(Channel storage c, uint256 amount) private {
        if (amount == 0) return;
        if (c.viaVault) {
            token.safeTransfer(spendVault, amount);
            ISpendVault(spendVault).creditRefund(c.agent, c.signer, amount);
        } else {
            token.safeTransfer(c.agent, amount);
        }
    }

    // ---------------------------------------------------------------- checks

    function _checkState(Channel storage c, ChannelState calldata state, bytes calldata agentSig) private view {
        if (state.cumulativeAmount > c.deposit) revert ExceedsDeposit(state.cumulativeAmount, c.deposit);
        if (!SigCheck.isValidKey(c.signer, stateDigest(state), agentSig)) revert InvalidSignature();
    }

    function _storeResult(Channel storage c, ChannelState calldata state, WorkResult calldata r) private {
        if (
            r.turns == 0 || r.transcriptRoot == 0 || r.fingerprintCommitment == 0 || r.evidenceHash == 0
                || r.transcriptRoot != state.transcriptRoot || r.turns != state.turnCount
        ) revert BadResult();
        c.result = r;
        c.hasResult = true;
    }

    function _requireStatus(Channel storage c, ChannelStatus want) private view {
        if (c.status != want) revert WrongStatus(c.status);
    }

    // ---------------------------------------------------------------- views

    function getParams() external view returns (Params memory) {
        return _params;
    }

    /// @inheritdoc IComputeChannel
    function stateDigest(ChannelState calldata s) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(CHANNEL_STATE_TYPEHASH, s.channelId, s.nonce, s.cumulativeAmount, s.transcriptRoot, s.turnCount))
        );
    }

    /// @inheritdoc IComputeChannel
    function closeDigest(bytes32 channelId, uint256 nonce, uint256 cumulativeAmount, WorkResult calldata result)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(CHANNEL_CLOSE_TYPEHASH, channelId, nonce, cumulativeAmount, keccak256(abi.encode(result))))
        );
    }

    /// @inheritdoc IComputeChannel
    function channelOf(bytes32 channelId)
        external
        view
        returns (
            address agent,
            address signer,
            address miner,
            bytes32 modelHash,
            uint256 deposit,
            uint64 expiry,
            ChannelStatus status,
            uint256 nonce,
            uint256 cumulativeAmount,
            uint64 challengeEndsAt
        )
    {
        Channel storage c = _channels[channelId];
        return (
            c.agent, c.signer, c.miner, c.modelHash, c.deposit, c.expiry, c.status, c.nonce, c.cumulativeAmount, c.challengeEndsAt
        );
    }

    /// @notice The result the miner attached so far, if any.
    function resultOf(bytes32 channelId) external view returns (bool attached, WorkResult memory result) {
        Channel storage c = _channels[channelId];
        return (c.hasResult, c.result);
    }

    function isVaultChannel(bytes32 channelId) external view returns (bool) {
        return _channels[channelId].viaVault;
    }
}
