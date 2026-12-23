// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import "./CoreBase.sol";

/// Random sequences over sessions, channels, vault and disputes, always through public entry points.
contract CoreHandler is CoreBase {
    bytes32[] public sessions;
    bytes32[] public channels;
    uint256 public ok;

    function setUp() public override {}

    function boot() external {
        CoreBase.setUp();
        fund(miner, 1_000_000e18);
        vm.prank(miner);
        mr.addStake(300_000e18);
        vm.startPrank(agent);
        sv.deposit(300_000e18);
        sv.setDelegate(
            delegate,
            ISpendVault.Limits(type(uint128).max, 5000e18, type(uint128).max, uint64(T0 + 3650 days), true, true),
            new address[](0),
            new bytes32[](0)
        );
        vm.stopPrank();
    }

    function contracts() external view returns (MinerRegistry, EarningsVault, SessionEscrow, ComputeChannel, SpendVault, InferenceToken) {
        return (mr, ev, se, cc, sv, token);
    }

    function parties() external view returns (address[] memory a) {
        a = new address[](9);
        a[0] = address(this);
        a[1] = miner;
        a[2] = agent;
        a[3] = address(mr);
        a[4] = address(ev);
        a[5] = address(se);
        a[6] = address(cc);
        a[7] = address(sv);
        a[8] = address(pool);
    }

    function minerAddr() external view returns (address) {
        return miner;
    }

    function counts() external view returns (uint256, uint256) {
        return (sessions.length, channels.length);
    }

    function pick(bytes32[] storage l, uint256 seed) internal view returns (bytes32) {
        // Mostly recent entries, otherwise long runs almost never hit one that is still moving.
        if (l.length == 0) return bytes32(0);
        if (seed % 3 == 0 || l.length < 6) return l[(seed / 3) % l.length];
        return l[l.length - 1 - (seed / 3) % 6];
    }

    function warp(uint256 s) external {
        // mostly minutes (sessions time out fast), now and then days (challenge windows)
        vm.warp(block.timestamp + (s % 5 == 0 ? (s / 5) % 3 days : (s / 5) % 3 minutes));
    }

    function newSession(uint256 fee, bool vault) external {
        SessionRequest memory r = request(bound(fee, 1, 1000e18));
        try this.post_(r, vault) returns (bytes32 id) {
            sessions.push(id);
        } catch {}
    }

    function post_(SessionRequest memory r, bool vault) external returns (bytes32) {
        vm.prank(vault ? delegate : agent);
        return vault ? sv.postRequest(agent, r) : se.postRequest(r);
    }

    function accept(uint256 i) external {
        vm.prank(miner);
        try se.accept(pick(sessions, i)) {} catch {}
    }

    function submitR(uint256 i) external {
        bytes32 id = pick(sessions, i);
        WorkResult memory r = result(1);
        bytes memory m = sign(minerKey, se.resultDigest(id, r));
        vm.prank(miner);
        try se.submitResult(id, r, "", m) {} catch {}
    }

    function finish(uint256 i, uint8 how) external {
        bytes32 id = pick(sessions, i);
        how = how % 4;
        vm.prank(how == 2 ? address(dm) : agent);
        if (how == 0) try se.confirm(id) {} catch {}
        if (how == 1) try se.finalize(id) {} catch {}
        if (how == 2) try se.settleForDispute(id) {} catch {}
        if (how == 3) try se.cancel(id) {} catch {}
    }

    function timeout(uint256 i) external {
        try se.timeout(pick(sessions, i)) {} catch {}
    }

    function newChannel(uint256 amount, bool vault) external {
        amount = bound(amount, 1, 5000e18);
        uint64 e = uint64(block.timestamp + 3 days);
        if (vault) {
            vm.prank(delegate);
            try sv.openChannel(agent, miner, MODEL, amount, e) returns (bytes32 id) { channels.push(id); } catch {}
        } else {
            vm.prank(agent);
            try cc.openChannel(miner, MODEL, amount, e) returns (bytes32 id) { channels.push(id); } catch {}
        }
    }

    function closeChan(uint256 i, uint256 amount, uint8 how, uint32 nonce) external {
        bytes32 id = pick(channels, i);
        (, address signer,,, uint256 dep,,,,,) = cc.channelOf(id);
        ChannelState memory s = state(id, nonce, dep == 0 ? 0 : amount % (dep + dep / 4 + 1), 1);
        bytes memory a = sign(signer == delegate ? delegateKey : agentKey, cc.stateDigest(s));
        how = how % 7;
        bytes memory m = sign(minerKey, cc.closeDigest(id, nonce, s.cumulativeAmount, result(1)));
        vm.prank(how == 0 || how == 4 ? agent : miner);
        if (how == 0) try cc.closeByAgent(id) {} catch {}
        if (how == 1) try cc.closeByMiner(s, result(1), a) {} catch {}
        if (how == 2) try cc.challengeClose(s, result(1), a) {} catch {}
        if (how == 3) try cc.releaseByMiner(id) {} catch {}
        if (how == 4) try cc.challengeClose(s, result(1), a) {} catch {}
        if (how == 5) try cc.expire(id) {} catch {}
        if (how == 6) try cc.closeCooperative(s, result(1), a, m) {} catch {}
    }

    function finalizeChan(uint256 i) external {
        try cc.finalizeClose(pick(channels, i)) {} catch {}
    }

    function vaultOp(uint256 i, bool chan, uint8 how) external {
        if (sessions.length == 0 || channels.length == 0) return;
        bytes32 id = chan ? channels[i % channels.length] : sessions[i % sessions.length];
        how = how % 6;
        if (how == 0) try ev.withdraw(id) {} catch {}
        if (how == 1) try ev.releaseExposure(id) {} catch {}
        vm.startPrank(address(dm));
        if (how == 2) try ev.setFrozen(id, true) {} catch {}
        if (how == 3) try ev.setFrozen(id, false) {} catch {}
        if (how == 4) try ev.clear(id) {} catch {}
        if (how == 5) try ev.refund(id, 0) {} catch {}
        vm.stopPrank();
    }
}

contract CoreInvariantTest is Test {
    CoreHandler h;
    MinerRegistry mr;
    EarningsVault ev;
    SessionEscrow se;
    ComputeChannel cc;
    SpendVault sv;
    InferenceToken token;

    function setUp() public {
        h = new CoreHandler();
        h.boot();
        (mr, ev, se, cc, sv, token) = h.contracts();
        targetContract(address(h));
        bytes4[] memory s = new bytes4[](10);
        s[0] = h.warp.selector;
        s[1] = h.newSession.selector;
        s[2] = h.accept.selector;
        s[3] = h.submitR.selector;
        s[4] = h.finish.selector;
        s[5] = h.timeout.selector;
        s[6] = h.newChannel.selector;
        s[7] = h.closeChan.selector;
        s[8] = h.finalizeChan.selector;
        s[9] = h.vaultOp.selector;
        targetSelector(FuzzSelector(address(h), s));
    }

    /// Every contract holds exactly what its open work and books say; nothing leaks between them.
    function invariant_books_match_balances() public view {
        (uint256 ns, uint256 nc) = h.counts();
        uint256 escrowed;
        uint256 locked;
        uint256 work;
        for (uint256 i; i < ns; ++i) {
            bytes32 id = h.sessions(i);
            (SessionRequest memory r, SessionStatus st,,,,) = se.sessionOf(id);
            if (st == SessionStatus.Requested || st == SessionStatus.Accepted || st == SessionStatus.Submitted) escrowed += r.fee;
            if (st == SessionStatus.Accepted || st == SessionStatus.Submitted) {
                locked += r.fee;
                ++work;
            }
            if (st == SessionStatus.Settled) (locked, work) = addVaultWork(id, locked, work);
        }
        uint256 deposits;
        for (uint256 i; i < nc; ++i) {
            bytes32 id = h.channels(i);
            (,,,, uint256 dep,, ChannelStatus st,,,) = cc.channelOf(id);
            if (st == ChannelStatus.Open || st == ChannelStatus.Closing) {
                deposits += dep;
                ++work;
            }
            if (st == ChannelStatus.Settled) (locked, work) = addVaultWork(id, locked, work);
        }
        address m = h.minerAddr();
        assertEq(token.balanceOf(address(se)), escrowed, "escrow");
        assertEq(token.balanceOf(address(cc)), deposits, "channels");
        assertEq(token.balanceOf(address(ev)), ev.totalHeld(), "held");
        assertEq(token.balanceOf(address(sv)), sv.totalBalances(), "vault");
        assertEq(token.balanceOf(address(mr)), mr.stakeOf(m), "stake");
        assertEq(mr.lockedExposureOf(m), locked, "exposure");
        assertEq(mr.activeWorkOf(m), work, "work");
    }

    function addVaultWork(bytes32 id, uint256 locked, uint256 work) internal view returns (uint256, uint256) {
        (,, uint256 exposure,, bool closed) = ev.workOf(id);
        return closed ? (locked, work) : (locked + exposure, work + 1);
    }

    function invariant_supply_conserved() public view {
        address[] memory p = h.parties();
        uint256 sum;
        for (uint256 i; i < p.length; ++i) {
            sum += token.balanceOf(p[i]);
        }
        assertEq(sum, token.totalSupply());
    }

    /// The handler swallows reverts, so prove that long random runs do reach the interesting end states.
    function test_handler_reaches_end_states() public {
        for (uint256 i; i < 4000; ++i) {
            uint256 r = uint256(keccak256(abi.encode("run", i)));
            uint256 a = r >> 8;
            uint256 b = r >> 64;
            uint256 k = r % 10;
            if (k == 0) h.warp(a);
            if (k == 1) h.newSession(a, b % 2 == 0);
            if (k == 2) h.accept(a);
            if (k == 3) h.submitR(a);
            if (k == 4) h.finish(a, uint8(b));
            if (k == 5) h.timeout(a);
            if (k == 6) h.newChannel(a, b % 2 == 0);
            if (k == 7) h.closeChan(a, b, uint8(r >> 128), uint32(r >> 140));
            if (k == 8) h.finalizeChan(a);
            if (k == 9) h.vaultOp(a, b % 2 == 0, uint8(r >> 128));
            if (i % 250 == 0) invariant_books_match_balances();
        }
        invariant_books_match_balances();
        invariant_supply_conserved();
        // withdrawn, refunded by dispute, session settled, session refunded, channel settled, channel refunded
        uint256[6] memory seen;
        (uint256 ns, uint256 nc) = h.counts();
        for (uint256 i; i < ns + nc; ++i) {
            bytes32 id = i < ns ? h.sessions(i) : h.channels(i - ns);
            (,,,,,, bool withdrawn, bool refunded) = ev.earningOf(id);
            if (withdrawn) ++seen[0];
            if (refunded) ++seen[1];
            if (i < ns) {
                (, SessionStatus st,,,,) = se.sessionOf(id);
                if (st == SessionStatus.Settled) ++seen[2];
                if (st == SessionStatus.Refunded) ++seen[3];
            } else {
                (,,,,,, ChannelStatus st,,,) = cc.channelOf(id);
                if (st == ChannelStatus.Settled) ++seen[4];
                if (st == ChannelStatus.Refunded) ++seen[5];
            }
        }
        for (uint256 i; i < 6; ++i) {
            emit log_named_uint(vm.toString(i), seen[i]);
        }
        for (uint256 i; i < 6; ++i) {
            assertGt(seen[i], 0);
        }
    }

    function afterInvariant() public view {
        (uint256 ns, uint256 nc) = h.counts();
        assertGt(ns + nc, 0, "handler did nothing");
    }
}
