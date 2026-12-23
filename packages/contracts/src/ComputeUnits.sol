// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Wired} from "./base/Wired.sol";
import {Bounded} from "./base/Bounded.sol";
import {SigCheck} from "./base/SigCheck.sol";
import "./interfaces/IInference.sol";

/// @title Prepaid compute reservations
/// @notice One unit of reservation `id` is a claim on `flopsPerHour` verified FLOPs (one hour of that capacity),
/// redeemable between `start` and `end`, and transferable like any ERC-1155 token. The buyer prepays, the miner posts a
/// bond per unit, and both stay here until the unit is delivered, fails, or expires unused. No protocol fee.
/// @dev Accounting: every unit ends exactly one way, and each way pays `pricePerUnit + bondPerUnit` once:
///  - delivered: both to the miner            - delivered fraudulently (proven in a dispute): both to the holder
///  - redeemed, no delivery shown: the price back to the holder, the bond back to the miner
///  - sold, never redeemed: both to the miner after `end`   - unsold: the bond back to the miner
/// Why a missing delivery does not cost the bond: the contract cannot see whether the miner refused or the holder never
/// sent the prompt, so whichever side it believed could rob the other. The bond stands for proven fraud only.
/// A delivery is a SessionEscrow session that the holder posted with the commitment named in `redeem`. The miner's record
/// of it is enough, because the holder can dispute that work like any other; the money waits until this is no longer possible.
contract ComputeUnits is IComputeUnits, ERC1155, EIP712, Wired, Bounded, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Params {
        uint256 deliveryGrace;
    }

    struct Redemption {
        uint256 id;
        address holder;
        uint256 units;
        uint64 redeemedAt;
        uint64 deliverBy;
        uint8 state;
        bytes32 requestCommitment;
        bytes32 workId; // set by proveDelivery
    }

    uint256 public constant MAX_DURATION = 30 days;
    uint256 public constant MAX_START_AHEAD = 365 days;
    bytes32 public constant DELIVERY_TYPEHASH = keccak256("Delivery(bytes32 redemptionId)");

    uint8 internal constant OPEN = 1;
    uint8 internal constant DELIVERED = 2;
    uint8 internal constant FAILED = 3;
    uint8 internal constant PROVEN = 4;

    IERC20 public immutable token;
    IMinerRegistry public immutable minerRegistry;
    IProofRegistry public immutable proofRegistry;
    ISessionEscrow public immutable sessionEscrow;
    IDisputeManager public immutable disputeManager;
    uint256 public deliveryGrace;

    /// @notice Number of reservations created; ids run from 1.
    uint256 public reservationCount;
    uint256 private _redemptionNonce;
    mapping(uint256 id => Reservation) private _reservations;
    mapping(uint256 id => uint256) public redeemedUnits;
    mapping(uint256 id => bool) public settled;
    mapping(bytes32 redemptionId => Redemption) private _redemptions;
    /// @notice Work already used to prove a delivery; each work counts once.
    mapping(bytes32 workId => bool) public workUsed;
    /// @notice Tokens this contract holds for prices and bonds; never more than its balance.
    uint256 public totalEscrowed;

    event ParamsSet(uint256 deliveryGrace);

    error NotActiveMiner();
    error ModelNotServed();
    error BadWindow();
    error ZeroValue();
    error OnlyMiner();
    error SaleClosed();
    error NotEnoughUnits();
    error NothingUnsold();
    error OutsideWindow();
    error NotOpen();
    error BadSignature();
    error WrongWork();
    error WorkAlreadyUsed();
    error NotEnoughFlops(uint256 required, uint256 provided);
    error DeliveryStillPossible(uint64 deliverBy);
    error NotProven();
    error StillChallengeable(uint64 challengeDeadline);
    error DisputeOpen(bytes32 disputeId);
    error NotEnded();
    error AlreadySettled();

    constructor(
        address owner_,
        address token_,
        address minerRegistry_,
        address proofRegistry_,
        address sessionEscrow_,
        address disputeManager_,
        Params memory p
    )
        ERC1155("")
        EIP712("infer/units/v1", "1")
        Wired(owner_)
    {
        token = IERC20(_nonZero(token_));
        minerRegistry = IMinerRegistry(_nonZero(minerRegistry_));
        proofRegistry = IProofRegistry(_nonZero(proofRegistry_));
        sessionEscrow = ISessionEscrow(_nonZero(sessionEscrow_));
        disputeManager = IDisputeManager(_nonZero(disputeManager_));
        _setParams(p);
    }

    /// @notice Applies to redemptions made afterwards.
    function setParams(Params calldata p) external onlyOwner {
        _setParams(p);
    }

    function _setParams(Params memory p) private {
        _bound("deliveryGrace", p.deliveryGrace, 10 minutes, 7 days);
        deliveryGrace = p.deliveryGrace;
        emit ParamsSet(p.deliveryGrace);
    }

    // --- miner ---

    /// @inheritdoc IComputeUnits
    function createReservation(
        bytes32 modelHash,
        uint256 flopsPerHour,
        uint64 start,
        uint64 end,
        uint256 pricePerUnit,
        uint256 bondPerUnit,
        uint256 units
    ) external nonReentrant returns (uint256 id) {
        if (!minerRegistry.isActiveMiner(msg.sender)) revert NotActiveMiner();
        if (!minerRegistry.servesModel(msg.sender, modelHash)) revert ModelNotServed();
        if (flopsPerHour == 0 || pricePerUnit == 0 || bondPerUnit == 0 || units == 0) revert ZeroValue();
        if (
            start < block.timestamp || start > block.timestamp + MAX_START_AHEAD || end <= start
                || end - start > MAX_DURATION
        ) revert BadWindow();
        // Reverts here on absurd values, so no later step of a sold unit can overflow.
        uint256 bond = bondPerUnit * units;
        (pricePerUnit + bondPerUnit) * units;
        flopsPerHour * units;

        id = ++reservationCount;
        _reservations[id] = Reservation({
            miner: msg.sender,
            modelHash: modelHash,
            flopsPerHour: flopsPerHour,
            start: start,
            end: end,
            pricePerUnit: pricePerUnit,
            bondPerUnit: bondPerUnit,
            unitsTotal: units,
            unitsSold: 0
        });
        totalEscrowed += bond;
        emit ReservationCreated(
            id, msg.sender, modelHash, flopsPerHour, start, end, pricePerUnit, bondPerUnit, units
        );
        token.safeTransferFrom(msg.sender, address(this), bond);
    }

    /// @inheritdoc IComputeUnits
    /// @dev Lowers `unitsTotal` to what was sold and returns the bond of the rest.
    function cancelUnsold(uint256 id) external nonReentrant {
        Reservation storage r = _reservations[id];
        if (msg.sender != r.miner) revert OnlyMiner();
        if (settled[id]) revert AlreadySettled();
        uint256 unsold = r.unitsTotal - r.unitsSold;
        if (unsold == 0) revert NothingUnsold();
        r.unitsTotal = r.unitsSold;
        uint256 bond = unsold * r.bondPerUnit;
        emit ReservationCancelled(id, unsold);
        _pay(msg.sender, bond);
    }

    /// @inheritdoc IComputeUnits
    /// @dev Open redemptions are not touched; each of them still ends as delivered or failed.
    function settleReservation(uint256 id) external nonReentrant {
        Reservation storage r = _reservations[id];
        if (msg.sender != r.miner) revert OnlyMiner();
        if (block.timestamp < r.end) revert NotEnded();
        if (settled[id]) revert AlreadySettled();
        settled[id] = true;
        uint256 price = (r.unitsSold - redeemedUnits[id]) * r.pricePerUnit;
        uint256 bond = (r.unitsTotal - redeemedUnits[id]) * r.bondPerUnit;
        emit MinerPaid(id, r.miner, price, bond);
        _pay(r.miner, price + bond);
    }

    // --- buyers and holders ---

    /// @inheritdoc IComputeUnits
    function buy(uint256 id, uint256 units) external nonReentrant {
        Reservation storage r = _reservations[id];
        if (units == 0) revert ZeroValue();
        if (block.timestamp >= r.end) revert SaleClosed();
        if (!minerRegistry.isActiveMiner(r.miner)) revert NotActiveMiner();
        if (units > r.unitsTotal - r.unitsSold) revert NotEnoughUnits();
        r.unitsSold += units;
        uint256 paid = units * r.pricePerUnit;
        totalEscrowed += paid;
        emit UnitsBought(id, msg.sender, units, paid);
        token.safeTransferFrom(msg.sender, address(this), paid);
        _mint(msg.sender, id, units, "");
    }

    /// @inheritdoc IComputeUnits
    function redeem(uint256 id, uint256 units, bytes32 requestCommitment)
        external
        nonReentrant
        returns (bytes32 redemptionId)
    {
        Reservation storage r = _reservations[id];
        if (units == 0 || requestCommitment == bytes32(0)) revert ZeroValue();
        if (block.timestamp < r.start || block.timestamp >= r.end) revert OutsideWindow();
        redeemedUnits[id] += units;
        redemptionId = keccak256(abi.encode(block.chainid, address(this), msg.sender, _redemptionNonce++));
        uint64 deliverBy = uint64(block.timestamp + deliveryGrace);
        _redemptions[redemptionId] = Redemption({
            id: id,
            holder: msg.sender,
            units: units,
            redeemedAt: uint64(block.timestamp),
            deliverBy: deliverBy,
            state: OPEN,
            requestCommitment: requestCommitment,
            workId: bytes32(0)
        });
        _burn(msg.sender, id, units);
        emit UnitsRedeemed(id, redemptionId, msg.sender, units, requestCommitment, deliverBy);
    }

    /// @inheritdoc IComputeUnits
    /// @dev The holder may call without a signature; anyone else needs the holder's signature. Pays the miner at once.
    function confirmDelivery(bytes32 redemptionId, bytes calldata holderSig) external nonReentrant {
        Redemption storage d = _redemptions[redemptionId];
        if (d.state != OPEN && d.state != PROVEN) revert NotOpen();
        if (msg.sender != d.holder && !SigCheck.isValid(d.holder, deliveryDigest(redemptionId), holderSig)) {
            revert BadSignature();
        }
        _delivered(redemptionId, d);
    }

    /// @inheritdoc IComputeUnits
    /// @dev Pays nothing yet. A false record is fraud: the evidence behind it must reproduce its token and compute counts.
    function proveDelivery(bytes32 redemptionId, bytes32 workId) external nonReentrant {
        Redemption storage d = _redemptions[redemptionId];
        if (d.state != OPEN) revert NotOpen();
        Reservation storage r = _reservations[d.id];
        if (msg.sender != r.miner) revert OnlyMiner();
        if (workUsed[workId]) revert WorkAlreadyUsed();
        if (!proofRegistry.exists(workId)) revert WrongWork();
        IProofRegistry.Proof memory p = proofRegistry.proofOf(workId);
        uint256 required = d.units * r.flopsPerHour;
        if (
            p.isChannel || p.miner != r.miner || p.agent != d.holder || p.submittedAt < d.redeemedAt
                || p.submittedAt > d.deliverBy
        ) revert WrongWork();
        (SessionRequest memory q,,,,,) = sessionEscrow.sessionOf(workId);
        if (q.requestCommitment != d.requestCommitment || q.modelHash != r.modelHash || q.flops < required) {
            revert WrongWork();
        }
        if (p.result.flopsUsed < required) revert NotEnoughFlops(required, p.result.flopsUsed);
        workUsed[workId] = true;
        d.state = PROVEN;
        d.workId = workId;
        emit DeliveryProven(redemptionId, workId, p.challengeDeadline);
    }

    /// @inheritdoc IComputeUnits
    function settleDelivery(bytes32 redemptionId) external nonReentrant {
        Redemption storage d = _redemptions[redemptionId];
        if (d.state != PROVEN) revert NotProven();
        bytes32 workId = d.workId;
        if (disputeManager.fraudProven(workId)) {
            Reservation storage r = _reservations[d.id];
            d.state = FAILED;
            uint256 refund = d.units * r.pricePerUnit;
            uint256 bond = d.units * r.bondPerUnit;
            emit RedemptionFailed(redemptionId, refund, bond);
            _pay(d.holder, refund + bond);
            return;
        }
        uint64 deadline = proofRegistry.challengeDeadlineOf(workId);
        if (block.timestamp <= deadline) revert StillChallengeable(deadline);
        bytes32 disputeId = disputeManager.activeDisputeOf(workId);
        if (disputeId != bytes32(0)) revert DisputeOpen(disputeId);
        _delivered(redemptionId, d);
    }

    function _delivered(bytes32 redemptionId, Redemption storage d) private {
        Reservation storage r = _reservations[d.id];
        d.state = DELIVERED;
        uint256 price = d.units * r.pricePerUnit;
        uint256 bond = d.units * r.bondPerUnit;
        emit RedemptionDelivered(redemptionId, d.workId);
        emit MinerPaid(d.id, r.miner, price, bond);
        _pay(r.miner, price + bond);
    }

    /// @inheritdoc IComputeUnits
    /// @dev Anyone may call it, so the money of a holder that never returns does not stay here forever.
    function claimRefund(bytes32 redemptionId) external nonReentrant {
        Redemption storage d = _redemptions[redemptionId];
        if (d.state != OPEN) revert NotOpen();
        if (block.timestamp <= d.deliverBy) revert DeliveryStillPossible(d.deliverBy);
        Reservation storage r = _reservations[d.id];
        d.state = FAILED;
        uint256 refund = d.units * r.pricePerUnit;
        uint256 bond = d.units * r.bondPerUnit;
        emit RedemptionFailed(redemptionId, refund, 0);
        emit MinerPaid(d.id, r.miner, 0, bond);
        _pay(d.holder, refund);
        _pay(r.miner, bond);
    }

    function _pay(address to, uint256 amount) private {
        totalEscrowed -= amount;
        if (amount > 0) token.safeTransfer(to, amount);
    }

    // --- views ---

    function deliveryDigest(bytes32 redemptionId) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(DELIVERY_TYPEHASH, redemptionId)));
    }

    /// @inheritdoc IComputeUnits
    function reservationOf(uint256 id) external view returns (Reservation memory) {
        return _reservations[id];
    }

    /// @inheritdoc IComputeUnits
    function redemptionOf(bytes32 redemptionId)
        external
        view
        returns (uint256 id, address holder, uint256 units, uint64 redeemedAt, uint64 deliverBy, uint8 state)
    {
        Redemption storage d = _redemptions[redemptionId];
        return (d.id, d.holder, d.units, d.redeemedAt, d.deliverBy, d.state);
    }

    /// @notice Session that `proveDelivery` recorded, or zero.
    function workOf(bytes32 redemptionId) external view returns (bytes32) {
        return _redemptions[redemptionId].workId;
    }

    function commitmentOf(bytes32 redemptionId) external view returns (bytes32) {
        return _redemptions[redemptionId].requestCommitment;
    }
}
