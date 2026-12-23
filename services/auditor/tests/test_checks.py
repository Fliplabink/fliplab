"""Sampling arithmetic, evidence transport and the check of one recorded turn."""

import base64
import json
from dataclasses import replace

import httpx
import pytest
from conftest import nf
from eth_abi import encode
from eth_utils import keccak

from infer_auditor.checker import EvidenceMissing, EvidenceUnreachable, ModelLibrary, check_recorded_turn, fetch_evidence
from infer_auditor.config import load_settings
from infer_auditor.sampling import Work, pick_turn, select
from infer_miner import protocol as p
from infer_miner.chain import Proof
from infer_miner.config import ConfigError
from infer_miner.models.registry import known_models

SEED = "0x" + "5a" * 32


def work_id(i: int) -> str:
    return "0x" + keccak(i.to_bytes(4, "big")).hex()


# --- sampling -----------------------------------------------------------------------------------------------------------
def test_selection_can_be_repeated_by_hand():
    works = [Work(work_id(i), 1 + i % 7, 1 + i % 5) for i in range(400)]
    picked = select(SEED, 2500, reversed(works))
    total, by_hand = sum(w.value for w in works), []
    for w in works:
        h = int.from_bytes(keccak(encode(["bytes32", "bytes32"], [bytes.fromhex(SEED[2:]), bytes.fromhex(w.work_id[2:])])), "big")
        if h * total * 10_000 < len(works) * 2500 * w.value * 2**256:
            by_hand.append((w.work_id, pick_turn(SEED, w.work_id, w.turns)))
    assert sorted(by_hand) == [(s.work_id, s.turn_index) for s in picked]
    assert select("0x" + "5b" * 32, 2500, works) != picked


def test_selection_rate_and_weight():
    works = [Work(work_id(i), 3 if i % 2 else 1, 1) for i in range(8000)]
    picked = {s.work_id for s in select(SEED, 1000, works)}
    heavy = sum(w.work_id in picked for w in works if w.value == 3)
    light = len(picked) - heavy
    assert 650 < len(picked) < 950  # expected 800
    assert 2.2 < heavy / light < 4  # expected 3


def test_selection_edges():
    works = [Work(work_id(1), 0, 3), Work(work_id(2), 5, 3)]
    assert select(SEED, 0, works) == [] == select(SEED, 250, [])
    assert len(select(SEED, 10_000, works)) == 2
    assert all(s.work_id != work_id(1) for s in select(SEED, 9999, works))
    assert select(SEED, 9999, [works[0]]) == []
    with pytest.raises(ValueError):
        select(SEED, 10_001, works)


def test_immediate_mode_is_local_only(tmp_path):
    deployment = json.loads(nf.deployment_json())
    env = {"RPC_URL": "http://127.0.0.1:1", "EVIDENCE_URL": "http://e.test", "AUDITOR_KEY": nf.OTHER_KEY, "AUDIT_EPOCH_MODE": "immediate"}
    for chain_id in (4663, 46630):
        with pytest.raises(ConfigError, match="only for the local demo chain"):
            load_settings({**env, "CHAIN_ID": str(chain_id), "DEPLOYMENTS_JSON": json.dumps({**deployment, "chainId": chain_id})})


# --- evidence transport ------------------------------------------------------------------------------------------------------
def fetch(handler, data=b"bundle", limit=100):
    http = httpx.Client(transport=httpx.MockTransport(handler))
    return fetch_evidence(http, "http://e.test", p.sha256_hex(data), limit)


def test_fetch_tells_missing_from_unreachable():
    assert fetch(lambda r: httpx.Response(200, content=b"bundle")) == b"bundle"
    for handler in (lambda r: httpx.Response(404), lambda r: httpx.Response(200, content=b"other")):
        with pytest.raises(EvidenceMissing):
            fetch(handler)

    def refuse(request):
        raise httpx.ConnectError("refused")

    for handler in (lambda r: httpx.Response(500), refuse, lambda r: httpx.Response(200, content=b"x" * 200)):
        with pytest.raises(EvidenceUnreachable):
            fetch(handler)


# --- one turn ---------------------------------------------------------------------------------------------------------------------
class Served:
    """A channel of three turns served by the real miner app, with the record its result would create."""

    def __init__(self, tmp_path, **env):
        node = nf.Node(tmp_path, **env)
        node.open_channel()
        state = None
        for q in ("What is a miner?", "What is 3 plus 4?", "What is a stake?"):
            state = node.sign_state(node.turn(q, state=state).json()["infer"]["nextState"])
        close = node.client.post(f"/channels/{nf.WORK}/close", json=state).json()
        self.result = p.WorkResult.from_json(close["result"])
        self.data = node.evidence.blobs[self.result.evidence_hash[2:]]
        self.model_hash = node.model.model_hash

    def check(self, library, turn=1, data=None, result=None, model_hash=None):
        proof = Proof(result or self.result, nf.MINER, nf.BUYER, nf.BUYER, 0, 0, True, True)
        return check_recorded_turn(data or self.data, proof, nf.WORK, model_hash or self.model_hash, turn, library)

    def rebuilt(self, change):
        """A bundle whose turn 1 was changed by a careful cheater: every hash in the bundle and on-chain fits again."""
        bundle = json.loads(self.data)
        change(bundle["turns"][1])
        data = p.canonical_json(bundle).encode()
        report = p.verify_evidence(data)
        root, commitment = report.transcript_root, report.fingerprint_commitment
        return data, replace(self.result, transcript_root=root, fingerprint_commitment=commitment, evidence_hash=p.sha256_hex(data))


@pytest.fixture(scope="module")
def served(tmp_path_factory):
    return Served(tmp_path_factory.mktemp("honest"))


def test_honest_turns_pass(served, library):
    for turn in range(3):
        f = served.check(library, turn)
        assert f.outcome == "pass", f.reason
        assert f.detail["greedyTokenAgreement"].split("/")[0] == f.detail["greedyTokenAgreement"].split("/")[1]


def test_other_model_fails(tmp_path, library):
    f = Served(tmp_path, DEMO_CHEAT="1").check(library)
    limit = known_models()[next(h for h, m in known_models().items() if m.model_id == "infer-ref-a")].tolerance.max_exp_mismatches
    assert f.outcome == "fail" and f.detail["chunks"][0]["exp_mismatches"] + f.detail["chunks"][0]["sign_mismatches"] > limit


def test_careless_tampering_fails(served, library):
    bundle = json.loads(served.data)
    bundle["turns"][1]["response"]["content"] = "Something else"
    data = p.canonical_json(bundle).encode()
    f = served.check(library, data=data, result=replace(served.result, evidence_hash=p.sha256_hex(data)))
    assert f.outcome == "fail" and "contradicts" in f.reason
    f = served.check(library, result=replace(served.result, output_tokens=served.result.output_tokens + 1))
    assert f.outcome == "fail"
    f = served.check(library, result=replace(served.result, flops_used=served.result.flops_used * 2))
    assert f.outcome == "fail" and "compute" in f.reason


@pytest.mark.parametrize("change, words", [
    (lambda t: t["response"].update(content="Something else"), "reply text"),
    (lambda t: t["request"]["messages"][0].update(content="What is 5 plus 5?"), "prompt tokens"),
    (lambda t: t["request"].update(max_tokens=1), "more output tokens"),
    (lambda t: t["response"]["tokens"].__setitem__(0, 10**6), "cannot have produced|reply text"),
    (lambda t: t.update(fingerprints=base64.b64encode(bytes(len(base64.b64decode(t["fingerprints"])))).decode()), "Turn 1"),
])
def test_careful_tampering_fails(served, library, change, words):
    import re

    data, result = served.rebuilt(change)
    f = served.check(library, data=data, result=result)
    assert f.outcome == "fail" and re.search(words, f.reason), f.reason


def test_unchanged_rebuild_passes(served, library):
    """Guards the helper above: without a change it must not cause a failure by itself."""
    data, result = served.rebuilt(lambda t: None)
    assert result == served.result and served.check(library, data=data, result=result).outcome == "pass"


def test_unknown_model_or_missing_weights_is_inconclusive(served, library, monkeypatch):
    empty = ModelLibrary(None, "transformers")
    empty._paths.clear()
    f = served.check(empty)
    assert f.outcome == "inconclusive" and "no copy" in f.reason
    monkeypatch.setattr("infer_auditor.checker.known_models", dict)
    assert served.check(library).outcome == "inconclusive"
