// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "../../src/interfaces/IInference.sol";
import {Fixture} from "../integration/Fixture.sol";

/// Random walks over the whole system with several miners and agents. The test contract is its own handler: only the
/// `act*` functions are called by the fuzzer.
contract SystemInvariants is Fixture {
    uint256 internal constant N = 6;
    address[N] internal ms;
    address[2] internal as_;
    Work[] internal works;
    bytes32[] internal open;
    bytes32[] internal opened;
    bytes32[] internal openSessions;
    mapping(string => uint256) internal calls;

    // Set by actions when something happens that must never happen.
    bool internal ejectedMinerAccepted;
    bool internal stakeLeftEarly;
    bool internal overpaid;
    bool internal slashedTooMuch;

    function setUp() public override {
        super.setUp();
        ms[0] = miner;
        for (uint256 i = 1; i < N; ++i) {
            (ms[i],) = _account(string.concat("miner", vm.toString(i)));
            _registerMiner(ms[i], STAKE);
        }
        as_[0] = agent;
        (as_[1],) = _account("agent1");
        _fund(as_[1], 1_000_000e18);
        token.transfer(address(reserve), 5_000_000e18);
        bytes4[] memory s = new bytes4[](14);
        s[0] = this.actWarp.selector;
        s[1] = this.actSession.selector;
        s[2] = this.actChannel.selector;
        s[3] = this.actDispute.selector;
        s[4] = this.actRespond.selector;
        s[5] = this.actVerdict.selector;
        s[6] = this.actTimeoutOrExecute.selector;
        s[7] = this.actWithdrawEarnings.selector;
        s[8] = this.actUnstakeMiner.selector;
        s[9] = this.actStaker.selector;
        s[10] = this.actRelease.selector;
        s[11] = this.actUndelivered.selector;
        s[12] = this.actAudit.selector;
        s[13] = this.actHashlock.selector;
        targetSelector(FuzzSelector({addr: address(this), selectors: s}));
        targetContract(address(this));
    }

    // --- actions ---

    function actWarp(uint256 dt) external {
        vm.warp(vm.getBlockTimestamp() + (dt % 3 == 0 ? bound(dt, 1 days, 3 days) : bound(dt, 1 minutes, 1 hours)));
    }

    function _canWork(address m) internal view returns (bool) {
        return miners.stateOf(m) == MinerState.Active && miners.isActiveMiner(m);
    }

    function actSession(uint256 a, uint256 m, uint256 fee, uint256 turns, bool confirmIt) external {
        address ag = as_[a % 2];
        address mi = ms[m % N];
        fee = bound(fee, 1, 3_000e18);
        vm.prank(ag);
        bytes32 id = sessions.postRequest(_request(ag, fee));
        vm.prank(mi);
        try sessions.accept(id) {
            if (miners.stateOf(mi) == MinerState.Ejected) ejectedMinerAccepted = true;
        } catch {
            vm.prank(ag);
            sessions.cancel(id);
            return;
        }
        Work memory w = _transcript(id, mi, ag, uint32(bound(turns, 1, 5)), fee);
        bytes32 digest = sessions.resultDigest(id, w.result);
        bytes memory s1 = _sign(keyOf[ag], digest);
        bytes memory s2 = _sign(keyOf[mi], digest);
        vm.prank(mi);
        sessions.submitResult(id, w.result, s1, s2);
        if (confirmIt) {
            vm.prank(ag);
            sessions.confirm(id);
        }
        _remember(w);
        ++calls["session"];
    }

    function actUndelivered(uint256 a, uint256 m, uint256 fee) external {
        address ag = as_[a % 2];
        address mi = ms[m % N];
        vm.prank(ag);
        bytes32 id = sessions.postRequest(_request(ag, bound(fee, 1, 3_000e18)));
        vm.prank(mi);
        try sessions.accept(id) {
            if (fee % 2 == 0) {
                uint256 stake = miners.stakeOf(mi);
                vm.prank(mi);
                sessions.releaseByMiner(id);
                if (miners.stakeOf(mi) != stake) slashedTooMuch = true;
                ++calls["released"];
                return;
            }
        } catch {}
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        uint256 before = token.balanceOf(ag);
        sessions.timeout(id);
        (SessionRequest memory r,,,,,) = sessions.sessionOf(id);
        if (token.balanceOf(ag) - before != r.fee) overpaid = true;
        ++calls["undelivered"];
    }

    function actChannel(uint256 a, uint256 m, uint256 deposit, uint256 paid, uint256 turns) external {
        address ag = as_[a % 2];
        address mi = ms[m % N];
        if (!_canWork(mi)) return;
        deposit = bound(deposit, 1, 10_000e18);
        paid = bound(paid, 1, deposit);
        uint256 before = token.balanceOf(ag);
        Work memory w = _channelWork(ag, mi, deposit, paid, uint32(bound(turns, 1, 5)));
        if (before - token.balanceOf(ag) != paid) overpaid = true;
        _remember(w);
        ++calls["channel"];
    }

    function _remember(Work memory m) internal {
        Work storage w = works.push();
        w.id = m.id;
        w.result = m.result;
        for (uint256 i; i < m.entries.length; ++i) {
            w.entries.push(m.entries[i]);
            w.leaves.push(m.leaves[i]);
        }
    }

    function actDispute(uint256 i, uint256 turn, bool byAgent, uint256 answer) external {
        if (works.length == 0) return;
        Work storage w = works[i % works.length];
        address who = byAgent ? w.entries[0].agent : stranger;
        uint256 bond = byAgent && !disputes.freeDisputeUsed(w.id) ? 0 : 100e18;
        vm.prank(who);
        try disputes.openDispute(w.id, uint32(turn % w.entries.length), Claim.WrongModel, bond) returns (bytes32 id) {
            opened.push(id);
            ++calls["dispute"];
            if (answer % 4 != 0) {
                _respond(id, w, uint32(turn % w.entries.length));
                ++calls["respond"];
            }
        } catch {}
    }

    function actAudit(uint256 i, uint256 turn, uint256 outcome) external {
        bool pass = outcome % 5 != 0;
        if (works.length == 0) return;
        Work storage w = works[i % works.length];
        uint32 t = uint32(turn % w.entries.length);
        bytes32 digest = _auditDigest(w.id, t, pass ? Verdict.Frivolous : Verdict.Fraud, 2, "audit");
        bytes[] memory sigs = _sigs(operatorKey, digest);
        try disputes.reportAudit(w.id, t, pass, keccak256("report"), "audit", sigs) {
            // A failed audit takes over a dispute with a silent miner; that one is on the list already.
            bytes32 id = disputes.activeDisputeOf(w.id);
            bool known;
            for (uint256 k; k < opened.length; ++k) {
                if (opened[k] == id) known = true;
            }
            if (!pass && !known) opened.push(id);
            ++calls["audit"];
        } catch {}
    }

    function _pick(uint256 i, DisputeStatus want) internal view returns (bytes32) {
        uint256 n = opened.length;
        for (uint256 k; k < n; ++k) {
            bytes32 id = opened[(i % n + k) % n];
            if (disputes.disputeOf(id).status == want) return id;
        }
        return 0;
    }

    function actRespond(uint256 i) external {
        if (opened.length == 0) return;
        bytes32 id = _pick(i, DisputeStatus.AwaitingResponse);
        if (id == 0) {
            // Late: the verdict that rests on silence falls away.
            id = _pick(i, DisputeStatus.VerdictPending);
            if (id == 0 || !disputes.progressOf(id).silent) return;
            if (vm.getBlockTimestamp() >= disputes.disputeOf(id).executableAt) return;
            ++calls["late"];
        }
        IDisputeManager.Dispute memory d = disputes.disputeOf(id);
        for (uint256 k; k < works.length; ++k) {
            if (works[k].id == d.workId) _respond(id, works[k], d.turnIndex);
        }
        ++calls["respond"];
    }

    function actVerdict(uint256 i, uint256 fraud) external {
        if (opened.length == 0) return;
        bytes32 id = _pick(i, DisputeStatus.AwaitingVerdict);
        if (id == 0) return;
        _resolve(id, fraud % 3 == 0 ? Verdict.Fraud : Verdict.Frivolous);
        ++calls["verdict"];
    }

    function actTimeoutOrExecute(uint256 i, bool waitForIt) external {
        if (opened.length == 0) return;
        bytes32 id = opened[i % opened.length];
        IDisputeManager.Dispute memory d = disputes.disputeOf(id);
        if (waitForIt && d.status == DisputeStatus.VerdictPending && vm.getBlockTimestamp() < d.executableAt) {
            vm.warp(d.executableAt);
        }
        uint256 stakeBefore = miners.stakeOf(d.miner);
        uint256 agentBefore = token.balanceOf(d.agent);
        uint256 minersBefore = token.balanceOf(address(miners));
        try disputes.execute(id) {
            if (d.verdict == Verdict.Fraud) {
                if (minersBefore - token.balanceOf(address(miners)) != stakeBefore) slashedTooMuch = true;
                (,, uint256 gross,,,,,) = earnings.earningOf(d.workId);
                if (token.balanceOf(d.agent) - agentBefore > gross + d.bond) overpaid = true;
                ++calls["slash"];
            } else {
                ++calls["frivolous"];
            }
        } catch {
            try disputes.resolveTimeout(id) {
                ++calls["timeout"];
            } catch {}
        }
    }

    function actWithdrawEarnings(uint256 i, bool waitForIt) external {
        if (works.length == 0) return;
        if (waitForIt) {
            uint64 windowEnd = proofs.challengeDeadlineOf(works[i % works.length].id);
            if (vm.getBlockTimestamp() <= windowEnd) vm.warp(windowEnd + 1);
        }
        bytes32 id = works[i % works.length].id;
        (address m,,, uint256 held,, bool frozen,,) = earnings.earningOf(id);
        uint256 before = token.balanceOf(m);
        try earnings.withdraw(id) {
            if (frozen || token.balanceOf(m) - before != held) overpaid = true;
            ++calls["withdraw"];
        } catch {}
    }

    function actUnstakeMiner(uint256 i, bool leave) external {
        address m = ms[i % N];
        if (leave && i % 5 == 0) {
            vm.prank(m);
            try miners.requestUnstake() {} catch {}
        }
        for (uint256 k; k < works.length; ++k) {
            try earnings.releaseExposure(works[k].id) {} catch {}
        }
        uint256 allowedAt = miners.withdrawableAtOf(m);
        bool blocked = miners.isFrozen(m) || miners.activeWorkOf(m) != 0 || vm.getBlockTimestamp() < allowedAt
            || miners.stateOf(m) != MinerState.Unstaking;
        vm.prank(m);
        try miners.withdrawStake() {
            if (blocked) stakeLeftEarly = true;
            ++calls["unstaked"];
            token.transfer(m, STAKE); // earlier liveness penalties may have left it short
            ModelListing[] memory list = new ModelListing[](1);
            list[0] = ModelListing(MODEL, "org/model", 1, 1);
            vm.prank(m);
            miners.register("https://miner.example", list, Tier.SOFT, 1_000, STAKE);
        } catch {}
    }

    function actStaker(uint256 amount, uint256 what) external {
        vm.startPrank(stranger);
        if (what % 4 == 0) staking.stake(bound(amount, 1, 1_000e18));
        else if (what % 4 == 1) try staking.requestUnstake(bound(amount, 1, 1_000e18)) {} catch {}
        else if (what % 4 == 2) try staking.withdraw() {} catch {}
        else staking.claim();
        vm.stopPrank();
    }

    function actRelease() external {
        uint256 have = reserve.reserveBalance();
        if (reserve.release() > have) overpaid = true;
        uint256 epoch = reserve.currentEpoch();
        uint256 budget = reserve.epochBudget();
        (bytes32 root,,,) = reserve.rootOf(epoch == 0 ? 0 : epoch - 1);
        if (epoch > 0 && budget > 0 && root == 0) {
            bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(epoch - 1, miner, budget / 2 + 1))));
            vm.prank(rewardSigner);
            reserve.postRoot(epoch - 1, leaf, budget / 2 + 1, "u");
        }
        if (epoch > 4) {
            (, uint256 total,,) = reserve.rootOf(epoch - 4);
            try reserve.claim(epoch - 4, miner, total, new bytes32[](0)) {} catch {}
        }
    }

    function actHashlock(uint256 amount, uint256 i, bool claimIt) external {
        if (i % 3 == 0) {
            bytes32 h = sha256(abi.encodePacked(bytes32("s")));
            vm.prank(agent);
            open.push(
                hashlocks.lock(
                    address(token), bound(amount, 1, 1_000e18), miner, h, uint64(vm.getBlockTimestamp() + 1 days)
                )
            );
        } else if (open.length > 0) {
            bytes32 id = open[i % open.length];
            if (claimIt) try hashlocks.claim(id, "s") {} catch {}
            else try hashlocks.refund(id) {} catch {}
        }
    }

    // --- invariants ---

    /// forge-config: default.invariant.fail-on-revert = true
    /// forge-config: default.invariant.depth = 150
    function invariant_NothingForbiddenHappened() public view {
        assertFalse(ejectedMinerAccepted, "ejected miner accepted work");
        assertFalse(stakeLeftEarly, "stake left during delay, open work or dispute");
        assertFalse(slashedTooMuch, "a slash moved something other than that miner's stake");
        assertFalse(overpaid, "someone was paid more than owed");
    }

    /// forge-config: default.invariant.fail-on-revert = true
    /// forge-config: default.invariant.depth = 150
    function invariant_TokensAreConserved() public view {
        uint256 users = token.balanceOf(address(this)) + token.balanceOf(stranger) + token.balanceOf(operator);
        for (uint256 i; i < N; ++i) {
            users += token.balanceOf(ms[i]);
        }
        users += token.balanceOf(as_[0]) + token.balanceOf(as_[1]);
        assertEq(users + _systemBalance(), SUPPLY);
        assertEq(token.totalSupply(), SUPPLY);
    }

    /// forge-config: default.invariant.fail-on-revert = true
    /// forge-config: default.invariant.depth = 150
    function invariant_EveryPoolIsBacked() public view {
        uint256 stakes;
        for (uint256 i; i < N; ++i) {
            stakes += miners.stakeOf(ms[i]);
        }
        assertEq(token.balanceOf(address(miners)), stakes, "miner stakes");
        assertEq(token.balanceOf(address(earnings)), earnings.totalHeld(), "held earnings");
        assertEq(token.balanceOf(address(disputes)), disputes.totalBonds(), "bonds");
        assertGe(token.balanceOf(address(staking)), staking.totalStaked() + staking.totalPending(), "stakers");
        assertGe(token.balanceOf(address(reserve)), reserve.epochBudget() + reserve.owedToRoots(), "reserve");
        uint256 fees;
        for (uint256 i; i < works.length; ++i) {
            (SessionRequest memory r, SessionStatus s,,,,) = sessions.sessionOf(works[i].id);
            if (s == SessionStatus.Submitted) fees += r.fee;
        }
        assertEq(token.balanceOf(address(sessions)), fees, "open sessions");
        assertEq(token.balanceOf(address(channels)), 0, "settled channels leave nothing behind");
    }

    /// forge-config: default.invariant.fail-on-revert = true
    /// forge-config: default.invariant.depth = 150
    function invariant_FreezeCountsMatchOpenDisputes() public view {
        for (uint256 i; i < N; ++i) {
            uint256 count;
            uint256 fraud;
            for (uint256 k; k < opened.length; ++k) {
                IDisputeManager.Dispute memory d = disputes.disputeOf(opened[k]);
                if (d.miner != ms[i] || d.status == DisputeStatus.Resolved) continue;
                ++count;
                if (d.status == DisputeStatus.VerdictPending && d.verdict == Verdict.Fraud) ++fraud;
            }
            assertEq(miners.openDisputesOf(ms[i]), count);
            assertEq(disputes.pendingFraud(ms[i]), fraud);
            assertEq(miners.isSuspended(ms[i]), fraud > 0);
        }
    }

    /// Prints how often each action did something, so a green run cannot hide a handler that never gets anywhere.
    function afterInvariant() public {
        string[14] memory names = [
            "session", "undelivered", "channel", "dispute", "audit", "respond", "verdict", "slash", "timeout", "withdraw", "frivolous", "unstaked", "late", "released"
        ];
        for (uint256 i; i < names.length; ++i) {
            emit log_named_uint(names[i], calls[names[i]]);
        }
    }
}
