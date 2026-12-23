"""Evidence and requests made to stop the auditor. The rulings run against the real contracts."""

import json
from dataclasses import replace

import pytest
from conftest import nf, outcomes
from fastapi.testclient import TestClient

from infer_auditor import service
from infer_auditor.app import build_app
from infer_auditor.config import load_settings
from infer_miner import protocol as p
from infer_miner.chain import Event

DEEP = b"[" * 100_000 + b"]" * 100_000


def record_blob(miner, change):
    """What a dishonest node can do: record the hash of `change(evidence)` and upload that."""
    real = miner.engine.result

    def result(work, turns):
        r, data = real(work, turns)
        blob = change(data)
        return replace(r, evidence_hash=p.sha256_hex(blob)), blob

    miner.engine.result = result
    return lambda: setattr(miner.engine, "result", real)


def huge_amount(data):
    o = json.loads(data)
    o["turns"][-1]["cumulativeAmount"] = "9" * 78
    return p.canonical_json(o).encode()


def dispute(net, work):
    bond = net.challenger.call("DisputeManager", "challengeBond")
    net.challenger.ensure_allowance("DisputeManager", bond)
    net.challenger.send("DisputeManager", "openDispute", p.bytes32(work), 0, p.CLAIMS.index("WrongModel"), bond)
    return p.to_hex(net.challenger.call("DisputeManager", "activeDisputeOf", p.bytes32(work)))


@pytest.mark.parametrize("change", [lambda d: DEEP, huge_amount, lambda d: b"\xff", lambda d: b"{}"], ids=["deep", "amount", "bytes", "empty"])
def test_unreadable_evidence_is_a_failed_audit(net, change):
    miner, auditor = net.miner(), net.auditor()
    record_blob(miner, change)
    work = net.serve_channel(miner)
    auditor.ticker.run_once()
    assert not auditor.ticker.errors and outcomes(auditor) == ["fail"]
    assert "contradicts the recorded result" in auditor.store.rows("SELECT reason FROM audits")[0]["reason"]
    did = p.to_hex(auditor.chain.call("DisputeManager", "activeDisputeOf", p.bytes32(work)))
    assert auditor.chain.dispute(did).claim == "FailedAudit"


def test_a_bisected_dispute_with_bad_evidence_is_ruled_and_does_not_block_others(net):
    miner, auditor = net.miner(), net.auditor(AUDIT_RATE_BPS="0")
    restore = record_blob(miner, huge_amount)
    bad = net.serve_channel(miner)
    restore()
    good = net.serve_channel(miner)
    dids = [dispute(net, bad), dispute(net, good)]
    net.challenger.send("DisputeManager", "startBisection", p.bytes32(dids[0]))
    miner.worker.scan_events()
    miner.worker.answer_disputes()
    net.challenger.send("DisputeManager", "bisect", p.bytes32(dids[0]), p.bytes32("0x" + "77" * 32))
    miner.worker.answer_disputes()
    auditor.ticker.run_once()
    assert not auditor.ticker.errors
    assert [auditor.chain.dispute(d).verdict for d in dids] == [p.FRAUD, p.FRIVOLOUS]


# --- failures of the auditor itself, without a chain ---------------------------------------------------------------------------------
class Quiet(nf.FakeChain):
    def check_chain_id(self):
        pass

    def call(self, contract, fn, *args):
        return {"epochLength": 86400}[fn]


@pytest.fixture
def make_app(tmp_path, library):
    def make(**env):
        s = load_settings({
            "CHAIN_ID": "31337", "RPC_URL": "http://127.0.0.1:1", "EVIDENCE_URL": "http://e.test", "AUDITOR_KEY": nf.OTHER_KEY,
            "DEPLOYMENTS_JSON": nf.deployment_json(), "DATA_DIR": str(tmp_path), **env,
        })
        return build_app(s, start=False, chain=Quiet(), library=library)

    return make


def test_one_broken_audit_does_not_stop_the_others(make_app, monkeypatch):
    auditor = make_app().state.auditor
    for i in range(3):
        auditor.store.queue_audit(f"0x{i:064x}", 0, "0x", "epoch 1", False, auditor.chain.now() + 1000)

    def check(work, turn, proof=None):
        if int(work, 16) == 0:
            raise MemoryError
        return service.finding("inconclusive", "looked at"), type("Proof", (), {"result": type("R", (), {"evidence_hash": "0x"})})

    monkeypatch.setattr(auditor, "_check", check)
    auditor.run_audits()
    rows = auditor.store.rows("SELECT * FROM audits ORDER BY work_id")
    assert [r["outcome"] for r in rows] == ["pending", "inconclusive", "inconclusive"]
    assert rows[0]["attempts"] == 1 and rows[0]["next_try"] > 0 and "MemoryError" in rows[0]["reason"]


def test_evidence_that_ends_the_process_is_given_up(make_app, monkeypatch):
    """A crash leaves no chance to write anything, so the count must be on disk before the check starts."""
    work = "0x" + "01" * 32
    seen = []
    for run in range(service.MAX_CRASHES + 1):
        auditor = make_app().state.auditor
        auditor.store.queue_audit(work, 0, "0x", "epoch 1", False, auditor.chain.now() + 1000)

        def check(*_):
            seen.append(auditor.store.get(f"checking:{work}"))
            raise SystemExit  # the finally block of the guard does not run in a real crash

        monkeypatch.setattr(auditor, "_check", check)
        real_run = auditor.store.run
        monkeypatch.setattr(auditor.store, "run", lambda sql, *a: 0 if sql.startswith("DELETE") else real_run(sql, *a))
        if run < service.MAX_CRASHES:
            with pytest.raises(SystemExit):
                auditor.run_audits()
        else:
            auditor.run_audits()
    assert seen == ["1", "2", "3"]
    row = auditor.store.rows("SELECT * FROM audits")[0]
    assert row["outcome"] == "inconclusive" and "Needs a person" in row["reason"]


def test_events_are_read_again_and_moved_records_corrected(make_app, monkeypatch):
    auditor = make_app().state.auditor
    log, visible, head = [], [False], [1000]
    monkeypatch.setattr(auditor.chain, "head", lambda: head[0], raising=False)
    monkeypatch.setattr(auditor.chain, "block_time", lambda b: b * 100, raising=False)
    monkeypatch.setattr(auditor.chain, "events", lambda start, end, _: iter([(end, [e for e in log if start <= e.block <= end and visible[0]])]), raising=False)
    args = {"workId": "0x" + "01" * 32, "miner": nf.MINER, "turns": 1, "isChannel": True, "challengeDeadline": 5}
    log.append(Event("ProofRegistry", "ProofRecorded", args, 1000, 0, "0xaa"))
    auditor.scan_events()
    assert auditor.store.rows("SELECT * FROM works") == []
    visible[0], head[0] = True, 1010
    auditor.scan_events()
    assert auditor.store.rows("SELECT block, deadline FROM works") == [{"block": 1000, "deadline": 5}]
    log[0] = Event("ProofRegistry", "ProofRecorded", {**args, "challengeDeadline": 9}, 1005, 0, "0xaa")
    auditor.scan_events()
    assert auditor.store.rows("SELECT block, deadline FROM works") == [{"block": 1005, "deadline": 9}]
    head[0] = 500
    auditor.scan_events()
    assert auditor.store.get("next_block") == "1011" and auditor.store.get("scanned_time") == "101000"


def test_sample_endpoint_reads_no_chain_and_requests_are_limited(make_app):
    app = make_app(RATE_LIMIT_PER_MIN="3")
    client, store = TestClient(app), app.state.auditor.store
    sample = {"epoch": 7, "seed": "0x" + "5a" * 32, "weak": False, "rateBps": 250, "works": 3, "samples": [{"workId": "0x" + "01" * 32, "turnIndex": 2}]}
    store.put("sample:7", json.dumps(sample))
    app.state.auditor.draw_epoch = None
    assert client.get("/epochs/7/sample").json() == sample
    assert client.get("/epochs/8/sample").status_code == 404
    assert [client.get("/audits").status_code for _ in range(2)] == [200, 429]
    assert client.get("/health").status_code == 200


def test_health_names_failing_jobs_only(make_app):
    app = make_app()
    app.state.auditor.ticker.errors["events"] = "RPC request failed: HTTPError (HTTP 429)"
    problems = TestClient(app).get("/health").json()["problems"]
    assert list(problems) == ["events"] and "429" not in problems["events"]
