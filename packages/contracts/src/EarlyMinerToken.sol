// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IMinerRegistry} from "./interfaces/IInference.sol";
import {MinerState} from "./interfaces/Types.sol";

/// @title EarlyMinerToken
/// @notice What miners earn with checked test work during a programme of 30 days. Balances cannot be moved or approved.
/// @dev The distributor decides who earned how much, off chain. This contract holds it to the limits: one mint for each finished
/// day, 1,000,000 tokens a day in total, 50,000 for one miner. Nobody else can mint, and there is no owner, no pause and no upgrade.
contract EarlyMinerToken is ERC20 {
    uint256 public constant DAYS = 30;
    uint256 public constant MAX_PER_DAY = 1_000_000e18;
    uint256 public constant MAX_PER_MINER_AND_DAY = 50_000e18;

    IMinerRegistry public immutable registry;
    address public immutable distributor;
    /// @notice First second of the first day.
    uint256 public immutable start;

    mapping(uint256 day => bool) public dayMinted;

    event DayMinted(uint256 indexed day, uint256 miners, uint256 total);
    event Forfeited(address indexed miner, uint256 amount);

    error BadSetup();
    error NotTransferable();
    error OnlyDistributor();
    error DayNotFinished(uint256 day);
    error DayAlreadyMinted(uint256 day);
    error BadList();
    error OverLimit();
    error MinerIsEjected(address miner);
    error MinerNotEjected(address miner);

    modifier onlyDistributor() {
        if (msg.sender != distributor) revert OnlyDistributor();
        _;
    }

    constructor(string memory name_, string memory symbol_, IMinerRegistry registry_, address distributor_, uint256 start_)
        ERC20(name_, symbol_)
    {
        if (address(registry_).code.length == 0 || distributor_ == address(0) || start_ == 0 || start_ % 1 days != 0) revert BadSetup();
        registry = registry_;
        distributor = distributor_;
        start = start_;
    }

    /// @notice Mints everything miners earned on one finished day. `day` counts from 0. Miners are in ascending order, each once.
    function mintDay(uint256 day, address[] calldata miners, uint256[] calldata amounts) external onlyDistributor {
        if (day >= DAYS || block.timestamp < start + (day + 1) * 1 days) revert DayNotFinished(day);
        if (dayMinted[day]) revert DayAlreadyMinted(day);
        if (miners.length == 0 || miners.length != amounts.length) revert BadList();
        dayMinted[day] = true;
        uint256 total;
        address last;
        for (uint256 i; i < miners.length; ++i) {
            address miner = miners[i];
            uint256 amount = amounts[i];
            if (miner <= last || amount == 0) revert BadList();
            if (amount > MAX_PER_MINER_AND_DAY) revert OverLimit();
            if (registry.stateOf(miner) == MinerState.Ejected) revert MinerIsEjected(miner);
            last = miner;
            total += amount;
            _mint(miner, amount);
        }
        if (total > MAX_PER_DAY) revert OverLimit();
        emit DayMinted(day, miners.length, total);
    }

    /// @notice Takes the whole balance of a miner that has lost its stake for cheating.
    function forfeit(address miner) external onlyDistributor {
        if (registry.stateOf(miner) != MinerState.Ejected) revert MinerNotEjected(miner);
        uint256 amount = balanceOf(miner);
        _burn(miner, amount);
        emit Forfeited(miner, amount);
    }

    function transfer(address, uint256) public pure override returns (bool) {
        revert NotTransferable();
    }

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        revert NotTransferable();
    }

    function approve(address, uint256) public pure override returns (bool) {
        revert NotTransferable();
    }
}
