// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import {SigCheck} from "./base/SigCheck.sol";
import "./interfaces/IInference.sol";

/// @title VerifierRegistry
/// @notice Staked verifiers, their signing keys, quorum checks, and the pool of network fees they share equally.
/// While fewer than `minSetSize` verifiers are active, one operator key adjudicates and every surface says so.
contract VerifierRegistry is IVerifierRegistry, Wired, Bounded, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 minVerifierStake;
        uint256 quorumK;
        uint256 minSetSize;
        uint256 unstakeDelay;
    }

    enum VerifierState { None, Registered, Unstaking, Slashed }

    struct VerifierInfo {
        VerifierState state;
        bool approved;
        address signingKey;
        uint64 withdrawableAt;
        uint256 stake;
        uint256 feesOwed;     // settled, claimable
        uint256 feeCheckpoint; // feesPerVerifier when last settled; meaningful only while active
    }

    uint256 public constant MIN_STAKE_LOWER = 1e18;
    uint256 public constant MIN_STAKE_UPPER = 10_000_000e18;
    uint256 public constant MIN_QUORUM = 2;
    uint256 public constant MIN_SET_LOWER = 3;
    uint256 public constant UNSTAKE_DELAY_LOWER = 9 days;
    uint256 public constant UNSTAKE_DELAY_UPPER = 60 days;
    /// Bounds the loops over the set.
    uint256 public constant MAX_ACTIVE = 64;

    IERC20 public immutable token;
    Params private _params;
    address public operatorVerifier;
    IDisputeManager public disputeManager;
    IAuditPool public auditPool;

    mapping(address => VerifierInfo) private _verifiers;
    /// Which verifier a signing key belongs to. Never cleared, so old keys stay slashable after rotation.
    mapping(address => address) public keyOwner;
    address[] private _active;
    mapping(address => uint256) private _activeIndex; // index + 1

    uint256 public feesPerVerifier; // cumulative
    uint256 public feeRemainder;    // left over from equal division, added to the next notification

    event ParamsUpdated(Params params);

    error AlreadyRegistered();
    error NotRegistered();
    error Banned();
    error KeyInUse();
    error NotApproved();
    error SigningKeyIsContract();
    error StakeTooLow(uint256 have, uint256 need);
    error StillLocked(uint256 withdrawableAt);
    error NotUnstaking();
    error SetFull();
    error ZeroAmount();
    error NotEquivocation();
    error NothingToSlash();

    constructor(address owner_, IERC20 token_, address operatorVerifier_, Params memory params_) Wired(owner_) {
        token = IERC20(_nonZero(address(token_)));
        operatorVerifier = _nonZero(operatorVerifier_);
        emit OperatorVerifierSet(operatorVerifier_);
        _setParams(params_);
    }

    // ---------------------------------------------------------------- admin

    function wire(address disputeManager_, address auditPool_) external onlyOwner onlyOnce {
        disputeManager = IDisputeManager(_nonZero(disputeManager_));
        auditPool = IAuditPool(_nonZero(auditPool_));
    }

    function setParams(Params calldata params_) external onlyOwner {
        _setParams(params_);
    }

    function _setParams(Params memory p) private {
        _bound("minVerifierStake", p.minVerifierStake, MIN_STAKE_LOWER, MIN_STAKE_UPPER);
        _bound("minSetSize", p.minSetSize, MIN_SET_LOWER, MAX_ACTIVE);
        _bound("quorumK", p.quorumK, MIN_QUORUM, p.minSetSize);
        _bound("unstakeDelay", p.unstakeDelay, UNSTAKE_DELAY_LOWER, UNSTAKE_DELAY_UPPER);
        _params = p;
        emit ParamsUpdated(p);
    }

    /// @inheritdoc IVerifierRegistry
    /// @dev Approval comes first: only approved accounts may register, so nobody else can occupy signing keys.
    function setApproved(address verifier, bool approved) external onlyOwner {
        VerifierInfo storage v = _verifiers[_nonZero(verifier)];
        v.approved = approved;
        emit VerifierApproved(verifier, approved);
        if (approved) {
            if (v.state == VerifierState.Registered) _activate(verifier);
        } else {
            _deactivate(verifier);
        }
    }

    /// @inheritdoc IVerifierRegistry
    function setOperatorVerifier(address operator) external onlyOwner {
        operatorVerifier = _nonZero(operator);
        emit OperatorVerifierSet(operator);
    }

    // ---------------------------------------------------------------- verifier

    /// @inheritdoc IVerifierRegistry
    function register(address signingKey, uint256 stakeAmount) external nonReentrant {
        VerifierInfo storage v = _verifiers[msg.sender];
        if (v.state == VerifierState.Slashed) revert Banned();
        if (v.state != VerifierState.None) revert AlreadyRegistered();
        if (!v.approved) revert NotApproved();
        if (stakeAmount < _params.minVerifierStake) revert StakeTooLow(stakeAmount, _params.minVerifierStake);
        _claimKey(signingKey);
        v.state = VerifierState.Registered;
        v.signingKey = signingKey;
        v.stake = stakeAmount;
        emit VerifierRegistered(msg.sender, signingKey, stakeAmount);
        _activate(msg.sender);
        token.safeTransferFrom(msg.sender, address(this), stakeAmount);
    }

    /// @inheritdoc IVerifierRegistry
    function rotateSigningKey(address signingKey) external {
        VerifierInfo storage v = _verifiers[msg.sender];
        if (v.state != VerifierState.Registered) revert NotRegistered();
        if (!v.approved) revert NotApproved();
        _claimKey(signingKey);
        v.signingKey = signingKey;
        emit VerifierSigningKeyRotated(msg.sender, signingKey);
    }

    /// @inheritdoc IVerifierRegistry
    /// @dev Leaves the active set at once and stays slashable until the stake is withdrawn.
    function requestUnstake() external {
        VerifierInfo storage v = _verifiers[msg.sender];
        if (v.state != VerifierState.Registered) revert NotRegistered();
        _deactivate(msg.sender);
        v.state = VerifierState.Unstaking;
        v.withdrawableAt = uint64(block.timestamp + _params.unstakeDelay);
        emit VerifierUnstakeRequested(msg.sender, v.withdrawableAt);
    }

    /// @inheritdoc IVerifierRegistry
    function withdrawStake() external nonReentrant {
        VerifierInfo storage v = _verifiers[msg.sender];
        if (v.state != VerifierState.Unstaking) revert NotUnstaking();
        if (block.timestamp < v.withdrawableAt) revert StillLocked(v.withdrawableAt);
        uint256 amount = v.stake;
        v.stake = 0;
        v.state = VerifierState.None;
        v.signingKey = address(0);
        v.withdrawableAt = 0;
        emit VerifierStakeWithdrawn(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    // ---------------------------------------------------------------- fees

    /// @inheritdoc IVerifierRegistry
    function notifyFees(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 n = _active.length;
        token.safeTransferFrom(msg.sender, address(this), amount);
        emit FeesNotified(amount, n);
        if (n == 0) {
            // Nobody to pay yet. AuditPool.releaseSurplus is the way out of what gathers there.
            token.forceApprove(address(auditPool), amount);
            auditPool.deposit(amount);
        } else {
            uint256 total = amount + feeRemainder;
            feesPerVerifier += total / n;
            feeRemainder = total % n;
        }
    }

    /// @inheritdoc IVerifierRegistry
    function claimFees() external nonReentrant returns (uint256 amount) {
        VerifierInfo storage v = _verifiers[msg.sender];
        if (_activeIndex[msg.sender] != 0) _settleFees(v);
        amount = v.feesOwed;
        if (amount == 0) return 0;
        v.feesOwed = 0;
        emit FeesClaimed(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    function claimableFees(address verifier) external view returns (uint256) {
        VerifierInfo storage v = _verifiers[verifier];
        uint256 pending = _activeIndex[verifier] == 0 ? 0 : feesPerVerifier - v.feeCheckpoint;
        return v.feesOwed + pending;
    }

    // ---------------------------------------------------------------- slashing

    /// @inheritdoc IVerifierRegistry
    /// @dev Callable by anyone; also works against an old key and while unstaking.
    function slashEquivocation(VerdictData calldata a, bytes calldata sigA, VerdictData calldata b, bytes calldata sigB)
        external
        nonReentrant
    {
        if (a.disputeId != b.disputeId || a.round != b.round || a.verdict == b.verdict) revert NotEquivocation();
        (address keyA, ECDSA.RecoverError errA,) = ECDSA.tryRecover(disputeManager.verdictDigest(a), sigA);
        (address keyB, ECDSA.RecoverError errB,) = ECDSA.tryRecover(disputeManager.verdictDigest(b), sigB);
        if (errA != ECDSA.RecoverError.NoError || errB != ECDSA.RecoverError.NoError || keyA != keyB) revert NotEquivocation();
        address verifier = keyOwner[keyA];
        if (verifier == address(0)) revert NotRegistered();
        VerifierInfo storage v = _verifiers[verifier];
        uint256 amount = v.stake;
        if (amount == 0) revert NothingToSlash();

        _deactivate(verifier);
        v.stake = 0;
        v.approved = false;
        v.state = VerifierState.Slashed;
        emit VerifierSlashed(verifier, amount, a.disputeId);
        token.forceApprove(address(auditPool), amount);
        auditPool.deposit(amount);
    }

    // ---------------------------------------------------------------- quorum

    /// @inheritdoc IVerifierRegistry
    function checkQuorum(bytes32 digest, bytes[] calldata signatures) external view returns (bool ok, address[] memory signers) {
        if (isOperatorAdjudicated()) {
            address operator = operatorVerifier;
            for (uint256 i; i < signatures.length; ++i) {
                if (SigCheck.isValid(operator, digest, signatures[i])) {
                    signers = new address[](1);
                    signers[0] = operator;
                    return (true, signers);
                }
            }
            return (false, signers);
        }
        signers = _validSigners(digest, signatures);
        ok = signers.length >= _params.quorumK;
    }

    /// @inheritdoc IVerifierRegistry
    /// @dev Always false in the operator phase: a set below minimum size is not a full set.
    function checkFullSet(bytes32 digest, bytes[] calldata signatures) external view returns (bool) {
        if (isOperatorAdjudicated()) return false;
        return _validSigners(digest, signatures).length * 3 > _active.length * 2;
    }

    /// @dev Distinct active verifiers with a valid signature by their current key. Unusable entries are ignored.
    /// ECDSA only: `slashEquivocation` must be able to name the signer of everything that counted towards a quorum.
    function _validSigners(bytes32 digest, bytes[] calldata signatures) private view returns (address[] memory signers) {
        uint256 n = _active.length;
        signers = new address[](n);
        uint256 seen; // bit = position in the active set (n <= MAX_ACTIVE)
        uint256 count;
        for (uint256 i; i < signatures.length && count < n; ++i) {
            uint256 pos = _signerPosition(digest, signatures[i]);
            if (pos == 0 || (seen >> pos) & 1 == 1) continue;
            seen |= 1 << pos;
            signers[count++] = _active[pos - 1];
        }
        assembly ("memory-safe") {
            mstore(signers, count)
        }
    }

    /// @return pos index + 1 in the active set, 0 when the signature matches nobody
    function _signerPosition(bytes32 digest, bytes calldata signature) private view returns (uint256 pos) {
        (address key, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
        if (err != ECDSA.RecoverError.NoError) return 0;
        address owner_ = keyOwner[key];
        if (owner_ != address(0) && _verifiers[owner_].signingKey == key) pos = _activeIndex[owner_];
    }

    // ---------------------------------------------------------------- views

    function getParams() external view returns (Params memory) {
        return _params;
    }

    /// @inheritdoc IVerifierRegistry
    function isOperatorAdjudicated() public view returns (bool) {
        return _active.length < _params.minSetSize;
    }

    function isActiveVerifier(address verifier) external view returns (bool) {
        return _activeIndex[verifier] != 0;
    }

    function activeVerifierCount() external view returns (uint256) {
        return _active.length;
    }

    function activeVerifiers() external view returns (address[] memory) {
        return _active;
    }

    function verifierOf(address verifier) external view returns (VerifierInfo memory) {
        return _verifiers[verifier];
    }

    // ---------------------------------------------------------------- internals

    function _claimKey(address key) private {
        if (!SigCheck.isKeyAccount(key)) revert SigningKeyIsContract();
        address current = keyOwner[_nonZero(key)];
        if (current != address(0) && current != msg.sender) revert KeyInUse();
        keyOwner[key] = msg.sender;
    }

    function _settleFees(VerifierInfo storage v) private {
        v.feesOwed += feesPerVerifier - v.feeCheckpoint;
        v.feeCheckpoint = feesPerVerifier;
    }

    function _activate(address verifier) private {
        if (_activeIndex[verifier] != 0) return;
        if (_active.length == MAX_ACTIVE) revert SetFull();
        _verifiers[verifier].feeCheckpoint = feesPerVerifier;
        _active.push(verifier);
        _activeIndex[verifier] = _active.length;
    }

    function _deactivate(address verifier) private {
        uint256 idx = _activeIndex[verifier];
        if (idx == 0) return;
        _settleFees(_verifiers[verifier]);
        address last = _active[_active.length - 1];
        _active[idx - 1] = last;
        _activeIndex[last] = idx;
        _active.pop();
        delete _activeIndex[verifier];
    }
}
