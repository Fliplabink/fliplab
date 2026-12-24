// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "../../src/interfaces/IInference.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {MinerAccount, MinerAccounts} from "../../src/MinerAccounts.sol";
import {Fixture} from "./Fixture.sol";

contract OtherToken is ERC20("Other", "OTHER") {
    constructor() {
        _mint(msg.sender, 5);
    }
}

contract MinerAccountsTest is Fixture {
    MinerAccounts factory;
    MinerAccount account;
    address wallet = makeAddr("main wallet");
    address key;
    uint256 keySecret;
    bytes4 constant VALID = 0x1626ba7e;

    function setUp() public override {
        super.setUp();
        factory = new MinerAccounts(
            IERC20(address(token)), IMinerRegistry(address(miners)), ISessionEscrow(address(sessions)), IComputeChannel(address(channels)), IDisputeManager(address(disputes))
        );
        (key, keySecret) = _account("mining key");
        token.transfer(wallet, 100_000e18);
        vm.deal(wallet, 1 ether);
        vm.prank(wallet);
        token.approve(address(factory), type(uint256).max);
        account = _open(key);
    }

    function _open(address k) internal returns (MinerAccount) {
        vm.prank(wallet);
        return MinerAccount(factory.open{value: 0.001 ether}(k, STAKE));
    }

    function _models() internal pure returns (ModelListing[] memory list) {
        list = new ModelListing[](1);
        list[0] = ModelListing({modelHash: MODEL, modelId: "org/model", priceInPerM: 1e18, priceOutPerM: 2e18});
    }

    function _register() internal {
        vm.prank(key);
        account.register("https://miner.example", _models(), 1_000);
        keyOf[address(account)] = keySecret;
    }

    function _do(address target, bytes memory data) internal {
        vm.prank(key);
        account.execute(target, data);
    }

    function _work(uint256 fee) internal returns (Work memory w) {
        vm.prank(agent);
        bytes32 id = sessions.postRequest(_request(agent, fee));
        _do(address(sessions), abi.encodeCall(ISessionEscrow.accept, (id)));
        w = _transcript(id, address(account), agent, 3, fee);
        bytes32 digest = sessions.resultDigest(id, w.result);
        _do(address(sessions), abi.encodeCall(ISessionEscrow.submitResult, (id, w.result, _sign(agentKey, digest), _sign(keySecret, digest))));
    }

    function test_openMovesStakeAndGas() public view {
        assertEq(token.balanceOf(address(account)), STAKE);
        assertEq(key.balance, 0.001 ether);
        assertEq(account.owner(), wallet);
        assertEq(factory.accountOf(wallet, key), address(account));
        assertEq(factory.ownerOf(address(account)), wallet);
        assertEq(factory.accountsOf(wallet)[0], address(account));
    }

    function test_openRefusals() public {
        vm.startPrank(wallet);
        vm.expectRevert(abi.encodeWithSelector(MinerAccounts.OperatorInUse.selector, address(account)));
        factory.open(key, STAKE);
        vm.expectRevert(MinerAccounts.BadOperator.selector);
        factory.open(address(0), STAKE);
        vm.expectRevert(MinerAccount.BadOperator.selector);
        factory.open(wallet, STAKE);
        vm.expectRevert(MinerAccount.BadOperator.selector);
        factory.open(address(token), STAKE);
        uint256 need = miners.requiredStake(0);
        vm.expectRevert(abi.encodeWithSelector(MinerAccounts.StakeTooLow.selector, need - 1, need));
        factory.open(makeAddr("k"), need - 1);
        vm.stopPrank();
    }

    function test_strangerWithTheSameKeyChangesNothing() public {
        vm.startPrank(stranger);
        token.approve(address(factory), STAKE);
        address other = factory.open(key, STAKE);
        vm.stopPrank();
        assertEq(factory.accountOf(wallet, key), address(account));
        assertEq(factory.accountOf(stranger, key), other);
    }

    function test_nobodyCanTakeOver() public {
        address shared = factory.implementation();
        vm.expectRevert(MinerAccount.OnlyFactory.selector);
        account.init(stranger, stranger);
        vm.expectRevert(MinerAccount.OnlyFactory.selector);
        MinerAccount(shared).init(stranger, stranger);
        vm.expectRevert(MinerAccounts.NotAnAccount.selector);
        factory.moveOperator(key, stranger);
        for (uint256 i; i < 2; ++i) {
            vm.startPrank(i == 0 ? stranger : key);
            vm.expectRevert(MinerAccount.OnlyOwner.selector);
            account.setOperator(stranger);
            vm.expectRevert(MinerAccount.OnlyOwner.selector);
            account.withdraw();
            vm.expectRevert(MinerAccount.OnlyOwner.selector);
            account.requestUnstake();
            vm.expectRevert(MinerAccount.OnlyOwner.selector);
            account.addStake(1);
            vm.stopPrank();
        }
        vm.expectRevert(MinerAccount.OnlyOperator.selector);
        account.execute(address(miners), abi.encodeCall(IMinerRegistry.heartbeat, (1)));
        vm.expectRevert(MinerAccount.OnlyOperator.selector);
        account.register("https://x.example", _models(), 0);
    }

    function test_ownerTakesAWaitingStakeBack() public {
        vm.expectRevert(MinerAccount.StakeIsWaiting.selector);
        account.payOut();
        vm.prank(wallet);
        account.withdraw();
        assertEq(token.balanceOf(wallet), 100_000e18);
    }

    function test_wholeLife() public {
        _register();
        assertTrue(miners.isActiveMiner(address(account)));
        assertEq(miners.stakeOf(address(account)), STAKE);
        vm.startPrank(wallet);
        token.approve(address(account), 1_000e18);
        account.addStake(1_000e18);
        vm.stopPrank();
        assertEq(miners.stakeOf(address(account)), STAKE + 1_000e18);

        Work memory w = _work(FEE);
        vm.prank(agent);
        sessions.confirm(w.id);
        vm.warp(vm.getBlockTimestamp() + 3 days + 1);
        earnings.withdraw(w.id);
        uint256 before = token.balanceOf(wallet);
        vm.prank(stranger);
        account.payOut();
        assertEq(token.balanceOf(wallet) - before, 850e18);

        vm.prank(wallet);
        account.leave(new bytes32[](0)); // nothing is open: the stake is back in the same transaction
        assertEq(uint8(miners.stateOf(address(account))), uint8(MinerState.None));
        assertEq(token.balanceOf(wallet), 100_000e18 + 850e18);
        assertEq(token.balanceOf(address(account)), 0);
    }

    function test_leaveWaitsForRecentWorkAndStaysWithinReachOfADispute() public {
        _register();
        Work memory w = _work(FEE);
        vm.prank(agent);
        sessions.confirm(w.id);
        uint256 before = token.balanceOf(wallet);

        vm.prank(key);
        vm.expectRevert();
        account.leave(new bytes32[](0));
        vm.prank(wallet);
        account.leave(new bytes32[](0));
        assertEq(uint8(miners.stateOf(address(account))), uint8(MinerState.Unstaking));
        assertFalse(miners.isActiveMiner(address(account)));
        assertEq(token.balanceOf(wallet), before);

        vm.warp(vm.getBlockTimestamp() + 3 days - 1);
        vm.prank(wallet);
        account.leave(new bytes32[](0));
        assertEq(token.balanceOf(wallet), before);

        // The customer objects in the last second: the stake stays until that is decided, however long ago the job was.
        vm.prank(agent);
        disputes.openDispute(w.id, 0, Claim.WrongModel, 0);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        vm.startPrank(wallet);
        account.leave(new bytes32[](0));
        vm.expectRevert();
        account.withdraw();
        vm.stopPrank();
        assertEq(token.balanceOf(wallet), before);
        assertEq(miners.stakeOf(address(account)), STAKE);
    }

    function test_leaveAfterTheWindowPaysStakeAndEarnings() public {
        _register();
        Work memory w = _work(FEE);
        vm.prank(agent);
        sessions.confirm(w.id);
        vm.prank(wallet);
        account.leave(new bytes32[](0));
        vm.warp(vm.getBlockTimestamp() + 3 days + 1);
        earnings.withdraw(w.id);
        vm.prank(wallet);
        account.leave(new bytes32[](0));
        assertEq(token.balanceOf(wallet), 100_000e18 + 850e18);
        assertEq(token.balanceOf(address(account)), 0);
    }

    function test_leaveGivesUnwantedChannelsBack() public {
        _register();
        bytes32 tiny = _openChannel(agent, address(account), 1); // anyone can do this right before the owner leaves
        bytes32 used = _openChannel(agent, address(account), FEE);
        bytes32 foreign = _openChannel(agent, miner, FEE);
        Work memory w = _transcript(used, address(account), agent, 3, FEE);
        ChannelState memory s = _state(w, 3, FEE);
        _do(address(channels), abi.encodeCall(IComputeChannel.closeByMiner, (s, w.result, _sign(agentKey, channels.stateDigest(s)))));

        vm.prank(wallet);
        account.leave(new bytes32[](0));
        assertEq(uint8(miners.stateOf(address(account))), uint8(MinerState.Unstaking));
        assertEq(miners.activeWorkOf(address(account)), 2);

        bytes32[] memory ids = new bytes32[](3);
        (ids[0], ids[1], ids[2]) = (tiny, used, foreign);
        uint256 before = token.balanceOf(agent);
        vm.prank(wallet);
        account.leave(ids); // the channel with earnings and the one of another miner are left alone
        assertEq(token.balanceOf(agent) - before, 1);
        assertEq(miners.activeWorkOf(address(account)), 1);
        assertEq(uint8(miners.stateOf(address(account))), uint8(MinerState.Unstaking));

        vm.warp(vm.getBlockTimestamp() + 2 days);
        channels.finalizeClose(used);
        vm.warp(vm.getBlockTimestamp() + 3 days + 1);
        earnings.withdraw(used);
        vm.prank(wallet);
        account.leave(ids);
        assertEq(token.balanceOf(wallet), 100_000e18 + 850e18);
    }

    function test_leaveAtOnceDespiteATinyChannel() public {
        _register();
        bytes32[] memory ids = new bytes32[](1);
        ids[0] = _openChannel(agent, address(account), 1);
        vm.prank(wallet);
        account.leave(ids);
        assertEq(token.balanceOf(wallet), 100_000e18);
    }

    function test_leaveBeforeRegistering() public {
        vm.prank(wallet);
        account.leave(new bytes32[](0));
        assertEq(token.balanceOf(wallet), 100_000e18);
        vm.prank(key);
        vm.expectRevert(MinerAccount.NoStakeWaiting.selector);
        account.register("https://x.example", _models(), 0);
    }

    function test_channelWorkAndDisputeAnswer() public {
        _register();
        bytes32 id = _openChannel(agent, address(account), FEE);
        Work memory w = _transcript(id, address(account), agent, 3, FEE);
        ChannelState memory s = _state(w, 3, FEE);
        bytes memory agentSig = _sign(agentKey, channels.stateDigest(s));
        bytes memory minerSig = _sign(keySecret, channels.closeDigest(id, s.nonce, FEE, w.result));
        _do(address(channels), abi.encodeCall(IComputeChannel.closeCooperative, (s, w.result, agentSig, minerSig)));

        vm.prank(agent);
        bytes32 disputeId = disputes.openDispute(id, 1, Claim.WrongModel, 0); // a buyer's first dispute is free
        bytes32 digest = disputes.leafDigest(keccak256(abi.encode(w.entries[1])));
        _do(address(disputes), abi.encodeCall(IDisputeManager.respond, (disputeId, w.entries[1], _proof(w.leaves, 1), _sign(keySecret, digest))));
        assertEq(uint8(disputes.disputeOf(disputeId).status), uint8(DisputeStatus.AwaitingVerdict));
        _resolve(disputeId, Verdict.Fraud);
        vm.warp(vm.getBlockTimestamp() + 2 days + 1);
        disputes.execute(disputeId);
        assertEq(uint8(miners.stateOf(address(account))), uint8(MinerState.Ejected));
        account.payOut(); // nothing, but it does not fail
    }

    function test_keyCannotGiveEarnedMoneyBack() public {
        _register();
        bytes32 id = _openChannel(agent, address(account), FEE);
        Work memory w = _transcript(id, address(account), agent, 3, FEE);
        ChannelState memory s = _state(w, 3, FEE);
        _do(address(channels), abi.encodeCall(IComputeChannel.closeByMiner, (s, w.result, _sign(agentKey, channels.stateDigest(s)))));
        vm.warp(vm.getBlockTimestamp() + 2 days);
        vm.prank(key);
        vm.expectRevert(abi.encodeWithSelector(MinerAccount.AlreadyEarned.selector, id));
        account.execute(address(channels), abi.encodeCall(IComputeChannel.releaseByMiner, (id)));
        channels.finalizeClose(id);
        (, , uint256 gross,,,,,) = earnings.earningOf(id);
        assertEq(gross, FEE);

        bytes32 unused = _openChannel(agent, address(account), FEE);
        uint256 before = token.balanceOf(agent);
        _do(address(channels), abi.encodeCall(IComputeChannel.releaseByMiner, (unused)));
        assertEq(token.balanceOf(agent) - before, FEE);
    }

    function test_lateEarningsGoToTheOwnerAndOnlyTheOwnerStakesAgain() public {
        _register();
        vm.startPrank(wallet);
        account.requestUnstake();
        account.withdraw();
        vm.stopPrank();
        assertEq(uint8(miners.stateOf(address(account))), uint8(MinerState.None));

        token.transfer(address(account), STAKE); // stands for earnings that arrive after the owner has left
        vm.prank(key);
        vm.expectRevert(MinerAccount.NoStakeWaiting.selector);
        account.register("https://x.example", _models(), 0);
        uint256 before = token.balanceOf(wallet);
        account.payOut();
        assertEq(token.balanceOf(wallet) - before, STAKE);

        vm.startPrank(wallet);
        token.approve(address(account), STAKE);
        vm.expectRevert(abi.encodeWithSelector(MinerAccount.StakeTooLow.selector, 1, miners.requiredStake(0)));
        account.restake(1);
        account.restake(STAKE);
        vm.stopPrank();
        _register();
        assertEq(miners.stakeOf(address(account)), STAKE);
        vm.prank(wallet);
        vm.expectRevert(abi.encodeWithSelector(MinerAccount.AlreadyRegistered.selector, MinerState.Active));
        account.restake(1);
        vm.prank(key);
        vm.expectRevert(MinerAccount.OnlyOwner.selector);
        account.restake(1);
    }

    function test_otherTokensGoToTheOwner() public {
        OtherToken other = new OtherToken();
        other.transfer(address(account), 5);
        vm.prank(key);
        vm.expectRevert(MinerAccount.OnlyOwner.selector);
        account.withdrawOther(other);
        vm.startPrank(wallet);
        vm.expectRevert(MinerAccount.UseWithdraw.selector);
        account.withdrawOther(IERC20(address(token)));
        account.withdrawOther(other);
        assertEq(other.balanceOf(wallet), 5);
    }

    function test_replacedKeyCanDoNothing() public {
        _register();
        (address fresh, uint256 freshSecret) = _account("fresh");
        bytes32 h = keccak256("x");
        assertEq(account.isValidSignature(h, _sign(keySecret, h)), VALID);
        vm.prank(wallet);
        account.setOperator(fresh);
        assertTrue(account.isValidSignature(h, _sign(keySecret, h)) != VALID);
        assertEq(account.isValidSignature(h, _sign(freshSecret, h)), VALID);
        assertTrue(account.wasOperator(key));
        assertEq(factory.accountOf(wallet, key), address(0));
        assertEq(factory.accountOf(wallet, fresh), address(account));
        vm.prank(key);
        vm.expectRevert(MinerAccount.OnlyOperator.selector);
        account.execute(address(miners), abi.encodeCall(IMinerRegistry.heartbeat, (1)));

        vm.prank(wallet);
        account.setOperator(address(0));
        assertTrue(account.isValidSignature(h, _sign(freshSecret, h)) != VALID);
        assertTrue(account.isValidSignature(h, "") != VALID);
        vm.prank(wallet);
        account.setOperator(key);
        _do(address(miners), abi.encodeCall(IMinerRegistry.heartbeat, (1)));
    }

    /// Whatever the mining key sends, tokens never leave the account and the stake except to the owner.
    function testFuzz_keyCannotMoveMoney(uint256 pick, bytes4 selector, uint256 a, uint256 b, bytes32 c) public {
        _register();
        token.transfer(address(account), 500e18);
        address[9] memory targets = [
            address(token), address(miners), address(sessions), address(channels), address(disputes), address(factory), address(account), address(spendVault), address(units)
        ];
        address target = targets[pick % 9];
        uint256 keyHad = token.balanceOf(key);
        vm.prank(key);
        (bool ok,) = address(account).call(abi.encodeCall(MinerAccount.execute, (target, abi.encodePacked(selector, a, b, c))));
        if (ok) assertTrue(account.allowed(target, selector));
        assertEq(token.balanceOf(address(account)), 500e18);
        assertEq(miners.stakeOf(address(account)), STAKE);
        assertEq(token.balanceOf(key), keyHad);
    }

    function test_forbiddenCalls() public {
        _register();
        token.transfer(address(account), 500e18);
        bytes[7] memory calls = [
            abi.encodeCall(IERC20.transfer, (key, 1)),
            abi.encodeCall(IERC20.approve, (key, type(uint256).max)),
            abi.encodeCall(IMinerRegistry.withdrawStake, ()),
            abi.encodeCall(IMinerRegistry.requestUnstake, ()),
            abi.encodeCall(IMinerRegistry.addStake, (1)),
            abi.encodeCall(MinerAccount.setOperator, (key)),
            abi.encodeCall(IERC20.transferFrom, (wallet, key, 1))
        ];
        address[4] memory targets = [address(token), address(miners), address(account), address(factory)];
        for (uint256 i; i < calls.length; ++i) {
            for (uint256 t; t < targets.length; ++t) {
                vm.prank(key);
                vm.expectRevert(abi.encodeWithSelector(MinerAccount.NotAllowed.selector, targets[t], bytes4(calls[i])));
                account.execute(targets[t], calls[i]);
            }
        }
        vm.prank(key);
        vm.expectRevert(abi.encodeWithSelector(MinerAccount.NotAllowed.selector, address(token), bytes4(0)));
        account.execute(address(token), "");
    }
}
