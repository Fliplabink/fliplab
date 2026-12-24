"""Real contracts on a private anvil. Skipped when the Foundry tools or the deploy script are missing."""

import json
import time

import pytest
from conftest import E18, outcomes

from infer_auditor import service
from infer_miner import protocol as p
from infer_miner.chain import ChainError

HOUR, DAY = 3600, 86400


def run(service) -> None:
    """One pass over every job, failing on errors that a job would only log."""
    service.ticker.run_once()
    assert not service.ticker.errors


def test_honest_channel_is_audited_and_paid(net):
    miner, auditor = net.miner(), net.auditor()
    work = net.serve_channel(miner)
    run(auditor)
    assert outcomes(auditor) == ["pass"]
    row = auditor.store.rows("SELECT * FROM audits")[0]
    assert row["tx_hash"] and row["weak"] and "tolerance" in row["detail"]
    assert auditor.chain.call("EvidenceStore", "attestedBy", p.bytes32(work), auditor.chain.account.address)
    run(auditor)
    assert len(outcomes(auditor)) == 1

    before = net.balance(miner.chain)
    run(miner.worker)
    assert net.balance(miner.chain) == before
    _, _, gross, held, *_ = miner.chain.call("EarningsVault", "earningOf", p.bytes32(work))
    net.advance(net.operator.call("ProofRegistry", "challengeDeadlineOf", p.bytes32(work)) - net.operator.now() + 60)
    run(miner.worker)
    assert net.balance(miner.chain) - before == held == gross * 8500 // 10_000 > 0


@pytest.mark.parametrize("cosigned", [True, False])
def test_session(net, cosigned):
    miner, auditor = net.miner(COSIGN_WAIT_SECONDS="60" if cosigned else "0"), net.auditor()
    request = {"model": "infer-ref-a", "messages": [{"role": "user", "content": "What is a miner?"}], "max_tokens": 64}
    work = net.request_session(miner, request)
    miner.worker.scan_events()
    miner.worker.accept_requests()
    assert miner.chain.session(work).status == "Accepted"
    infer = miner.turn(kind="sessions", work=work).json()["infer"]
    if cosigned:
        result = p.WorkResult.from_json(infer["resultPreview"])
        signature = p.sign(p.session_result_message(net.buyer.ctx("SessionEscrow"), work, result), net.buyer.key)
        r = miner.client.post(f"/sessions/{work}/cosign", json={"result": result.to_json(), "agentSig": signature})
        assert r.status_code == 200, r.text
    else:
        time.sleep(1)
        miner.worker.submit_due_sessions()
    proof = miner.chain.proof(work)
    assert proof.co_signed is cosigned and proof.result.turns == 1
    run(auditor)
    assert outcomes(auditor) == ["pass"]


def test_session_without_a_prompt_costs_the_miner_nothing(net):
    miner = net.miner()
    me = miner.chain.account.address
    stake, funds = miner.chain.call("MinerRegistry", "stakeOf", me), net.balance(net.buyer)
    work = net.request_session(miner, {"model": "infer-ref-a", "messages": [{"role": "user", "content": "never sent"}], "max_tokens": 64})
    miner.worker.scan_events()
    miner.worker.accept_requests()
    miner.worker.release_unserved_sessions()
    assert miner.chain.session(work).status == "Accepted"  # there is still time for the buyer
    submit_by, _ = miner.chain.call("SessionEscrow", "deadlinesOf", p.bytes32(work))
    net.advance(submit_by - miner.chain.now() - 100)
    miner.worker.release_unserved_sessions()
    assert miner.chain.session(work).status == "Refunded"
    assert miner.chain.call("MinerRegistry", "stakeOf", me) == stake and net.balance(net.buyer) == funds


def test_cheating_miner_is_ejected_and_the_buyer_refunded(net):
    """The miner lists model a and runs model b. Its transcript is internally consistent, only the activations differ."""
    miner, auditor = net.miner(DEMO_CHEAT="1"), net.auditor()
    work = net.serve_channel(miner)
    paid = miner.chain.channel(work).cumulative_amount
    run(auditor)
    assert outcomes(auditor) == ["fail"]
    did = p.to_hex(auditor.chain.call("DisputeManager", "activeDisputeOf", p.bytes32(work)))
    assert auditor.chain.dispute(did).claim == "FailedAudit"
    miner.worker.scan_events()
    miner.worker.answer_disputes()
    assert auditor.chain.dispute(did).status == "AwaitingVerdict"
    run(auditor)
    d = auditor.chain.dispute(did)
    assert (d.status, d.verdict) == ("VerdictPending", p.FRAUD)
    before = net.balance(net.buyer)
    run(auditor)
    assert auditor.chain.dispute(did).status == "VerdictPending"  # the appeal window is respected
    net.advance(48 * HOUR + 1)
    run(auditor)
    assert auditor.chain.dispute(did).status == "Resolved"
    assert net.balance(net.buyer) - before >= paid
    assert not miner.chain.call("MinerRegistry", "isActiveMiner", miner.chain.account.address)


def test_unfounded_dispute_costs_the_challenger_its_bond(net):
    miner, auditor = net.miner(), net.auditor()
    work = net.serve_channel(miner)
    bond = net.challenger.call("DisputeManager", "challengeBond")
    net.challenger.ensure_allowance("DisputeManager", bond)
    before = net.balance(net.challenger)
    net.challenger.send("DisputeManager", "openDispute", p.bytes32(work), 0, p.CLAIMS.index("WrongModel"), bond)
    did = p.to_hex(net.challenger.call("DisputeManager", "activeDisputeOf", p.bytes32(work)))
    # The challenger asks for a bisection and then lies about the first turn.
    net.challenger.send("DisputeManager", "startBisection", p.bytes32(did))
    miner.worker.scan_events()
    miner.worker.answer_disputes()
    net.challenger.send("DisputeManager", "bisect", p.bytes32(did), p.bytes32("0x" + "77" * 32))
    miner.worker.answer_disputes()
    assert auditor.chain.dispute(did).status == "AwaitingVerdict"
    run(auditor)
    assert auditor.chain.dispute(did).verdict == p.FRIVOLOUS
    assert "challenger posted a false root" in auditor.store.rows("SELECT note FROM disputes")[0]["note"]
    net.advance(48 * HOUR + 1)
    run(auditor)
    assert auditor.chain.dispute(did).status == "Resolved" and net.balance(net.challenger) == before - bond
    assert miner.chain.call("MinerRegistry", "isActiveMiner", miner.chain.account.address)


def test_evidence_that_is_not_served(net):
    miner, auditor = net.miner(), net.auditor()
    work = net.serve_channel(miner)
    net.evidence.blobs.clear()
    run(auditor)
    assert outcomes(auditor) == ["pending"] and not any(auditor.chain.call("DisputeManager", "activeDisputeOf", p.bytes32(work)))

    net.buyer.send("DisputeManager", "openDispute", p.bytes32(work), 0, p.CLAIMS.index("EvidenceUnavailable"), 0)
    did = p.to_hex(net.buyer.call("DisputeManager", "activeDisputeOf", p.bytes32(work)))
    run(auditor)
    assert auditor.chain.dispute(did).status == "AwaitingResponse"
    net.advance(2 * HOUR + 1)
    run(auditor)
    assert auditor.chain.call("EvidenceStore", "isUnavailable", p.bytes32(work))
    assert auditor.chain.dispute(did).verdict == p.FRAUD


def test_miner_restores_lost_evidence(net):
    miner, auditor = net.miner(), net.auditor()
    work = net.serve_channel(miner)
    blobs = dict(net.evidence.blobs)
    net.evidence.blobs.clear()
    net.buyer.send("DisputeManager", "openDispute", p.bytes32(work), 1, p.CLAIMS.index("WrongModel"), 0)
    did = p.to_hex(net.buyer.call("DisputeManager", "activeDisputeOf", p.bytes32(work)))
    run(miner.worker)
    assert net.evidence.blobs == blobs
    run(auditor)
    assert auditor.chain.dispute(did).verdict == p.FRIVOLOUS


def test_epoch_seed_is_committed_before_the_work_and_revealed_after(net):
    miner, auditor = net.miner(), net.auditor(AUDIT_EPOCH_MODE="commit")
    now, length = net.buyer.now(), auditor.epoch_length
    net.advance(length - now % length + 5)
    epoch = net.buyer.now() // length
    run(auditor)
    commitment, anchor, seed, *_ = auditor.chain.call("AuditPool", "epochOf", epoch)
    assert any(commitment) and not any(anchor)
    net.mine(30)
    run(auditor)
    assert any(auditor.chain.call("AuditPool", "epochOf", epoch)[1])
    work = net.serve_channel(miner)
    run(auditor)
    assert outcomes(auditor) == []
    with pytest.raises(ValueError):
        auditor.draw_epoch(epoch)
    net.advance(length)
    auditor.scan_events()
    net.advance(service.SETTLE_SECONDS)
    run(auditor)
    seed, weak, samples, works = auditor.draw_epoch(epoch)
    stored = json.loads(auditor.store.get(f"sample:{epoch}"))
    assert stored["seed"] == seed and stored["samples"] == [{"workId": work, "turnIndex": samples[0].turn_index}]
    assert works == 1 and not weak and [s.work_id for s in samples] == [work]
    run(auditor)
    assert outcomes(auditor) == ["pass"]
    # Anyone with only the chain gets the same sample.
    other = net.auditor(AUDIT_EPOCH_MODE="commit", DATA_DIR=str(net.path / "observer"))
    other.scan_events()
    assert other.draw_epoch(epoch) == (seed, weak, samples, works)


def test_nothing_is_sent_while_there_is_nothing_to_do(net):
    auditor = net.auditor(AUDIT_EPOCH_MODE="commit")
    sent = lambda: auditor.chain._w3s[0].eth.get_transaction_count(auditor.chain.account.address)  # noqa: E731
    next_day = lambda: net.advance(auditor.epoch_length - net.buyer.now() % auditor.epoch_length + 5)  # noqa: E731
    seen, auditor._miner_seen = auditor._miner_seen, lambda: False
    before = sent()
    next_day()
    run(auditor)
    assert sent() == before
    auditor._miner_seen = seen
    net.miner()
    next_day()
    run(auditor)
    assert sent() == before + 1  # the commitment
    epoch = net.buyer.now() // auditor.epoch_length
    net.mine(30)
    run(auditor)
    assert sent() == before + 2  # the anchor
    next_day()
    net.advance(service.SETTLE_SECONDS)
    run(auditor)
    # No work, so no reveal: the only new transaction is the next commitment.
    assert sent() == before + 3
    assert auditor.store.rows("SELECT sampled FROM epochs WHERE epoch=?", epoch)[0]["sampled"] == 1
    assert not any(auditor.chain.call("AuditPool", "epochOf", epoch)[2])


def test_outsider_key_reports_nothing(net):
    miner = net.miner(DEMO_CHEAT="1")
    from conftest import CHALLENGER_KEY

    auditor = net.auditor(AUDITOR_KEY=CHALLENGER_KEY)
    work = net.serve_channel(miner)
    run(auditor)
    assert auditor.role() == "none" and outcomes(auditor) == ["fail"]
    assert auditor.store.rows("SELECT tx_hash FROM audits")[0]["tx_hash"] is None
    assert not any(auditor.chain.call("DisputeManager", "activeDisputeOf", p.bytes32(work)))
    with pytest.raises(ChainError):
        auditor.chain.send("EvidenceStore", "attestAvailable", p.bytes32(work))
