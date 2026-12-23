import json
from pathlib import Path

import pytest

import infer_sdk as S

KATS = Path(__file__).resolve().parents[2] / "protocol" / "kats"


def kat(name):
    return json.loads((KATS / f"{name}.json").read_text())


def ctx(k):
    return S.Eip712Context(k["chainId"], k["verifyingContract"])


def test_transcript_leaf():
    for c in kat("transcript-leaf")["cases"]:
        e = S.TranscriptEntry.from_json(c["entry"])
        assert e.leaf() == c["leaf"]
        assert e.to_json() == c["entry"]


def test_merkle():
    k = kat("merkle")
    assert S.merkle_root([]) == k["emptyRoot"]
    for c in k["cases"]:
        assert S.merkle_root(c["leaves"]) == c["root"]
        for i, leaf in enumerate(c["leaves"]):
            assert S.merkle_proof(c["leaves"], i) == c["proofs"][i]
            assert S.verify_merkle_proof(c["root"], leaf, c["proofs"][i])


def _verdict(v):
    return S.VerdictData(v["disputeId"], v["workId"], v["turnIndex"], v["verdict"], v["round"], v["evidenceHash"], v["reasonHash"])


MESSAGES = {
    "channel-state": lambda k: S.channel_state_message(ctx(k), S.ChannelState.from_json(k["state"])),
    "session-result": lambda k: S.session_result_message(ctx(k), k["sessionId"], S.WorkResult.from_json(k["result"])),
    "channel-close": lambda k: S.channel_close_message(ctx(k), k["channelId"], int(k["nonce"]), int(k["cumulativeAmount"]), S.WorkResult.from_json(k["result"])),
    "verdict": lambda k: S.verdict_message(ctx(k), _verdict(k["verdict"])),
    "transcript-leaf-signature": lambda k: S.transcript_leaf_message(ctx(k), k["leaf"]),
    "unavailable": lambda k: S.unavailable_message(ctx(k), k["workId"], k["deadline"]),
    "delivery": lambda k: S.delivery_message(ctx(k), k["redemptionId"]),
    "request-auth": lambda k: S.request_auth_message(ctx(k), k["auth"]["channelId"], k["auth"]["bodyHash"], int(k["auth"]["nonce"]), k["auth"]["expiresAt"]),
    "evidence-upload": lambda k: S.upload_message(ctx(k), k["upload"]["contentHash"], k["upload"]["workId"], k["upload"]["expiresAt"]),
    "market-message": lambda k: S.market_message(
        ctx(k), k["message"]["roomId"], k["message"]["author"], k["message"]["kind"], k["message"]["bodyHash"], int(k["message"]["nonce"]), k["message"]["sentAt"]
    ),
}


@pytest.mark.parametrize("name", MESSAGES)
def test_digests(name):
    k = kat(name)
    msg = MESSAGES[name](k)
    assert S.digest(msg) == k["digest"]
    assert S.recover(msg, k["signature"]) == k["signer"]
    key = "0x" + "11" * 32
    from eth_account import Account

    assert S.recover(msg, S.sign(msg, key)) == Account.from_key(key).address.lower()


def test_work_result_hash():
    k = kat("channel-close")
    assert S.work_result_hash(S.WorkResult.from_json(k["result"])) == k["resultHash"]


def test_canonical_json():
    for c in kat("canonical-json")["cases"]:
        assert S.canonical_json(c["value"]) == c["canonical"]
        assert S.canonical_hash(c["value"]) == c["keccak256"]
        assert S.sha256_hex(S.canonical_bytes(c["value"])) == c["sha256"]
    for bad in (0.5, 2**53, {1: 2}, {"a": object()}):
        with pytest.raises((ValueError, TypeError)):
            S.canonical_json(bad)
    assert S.canonical_json("\ud800") == '"\\ud800"'


def test_wire_and_turns_match_typescript():
    assert S.to_wire({"temperature": 0.7, "top_p": 1.0, "tiny": 1e-7, "big": 1e21, "neg": -1.5e-3}) == {
        "temperature": "0.7", "top_p": 1, "tiny": "0.0000001", "big": "1000000000000000000000", "neg": "-0.0015",
    }
    assert S.normal_decimal("0.70") == "0.7" and S.normal_decimal("-0.0") == "0"
    calls = [{"id": "c", "type": "function", "function": {"name": "ls", "arguments": "{}"}}]
    r = S.turn_request({
        "model": "m", "stream": True, "max_tokens": 5, "temperature": "0.70",
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "a"}, {"type": "text", "text": "b"}]},
            {"role": "assistant", "content": None, "tool_calls": calls}, {"role": "tool", "tool_call_id": "c", "content": "ok"},
        ],
        "tools": [{"type": "function", "function": {"name": "ls"}}],
    })
    assert r == {
        "model": "m", "max_tokens": 5, "seed": 0, "temperature": "0.7", "tools": '[{"function":{"name":"ls"},"type":"function"}]',
        "messages": [
            {"role": "user", "content": "ab"},
            {"role": "assistant", "content": '{"content":"","tool_calls":[{"function":{"arguments":"{}","name":"ls"},"id":"c","type":"function"}]}'},
            {"role": "tool", "content": '{"content":"ok","tool_call_id":"c"}'},
        ],
    }


def test_streamed_tool_calls_hash_like_complete_ones():
    a = S.turn_response(None, "tool_calls", [1], [{"index": 0, "id": "c", "type": "function", "function": {"name": "ls", "arguments": "{}"}}])
    b = S.turn_response("", "tool_calls", [1], [{"id": "c", "function": {"arguments": {}, "name": "ls"}}])
    assert a == b
    assert a["tool_calls"] == '[{"function":{"arguments":"{}","name":"ls"},"id":"c","type":"function"}]'


def test_evidence():
    k = kat("evidence")
    b = k["bundle"]
    bundle, data, digest = S.build_evidence(work_id=b["workId"], model_hash=b["modelHash"], model_id=b["modelId"], miner=b["miner"], agent=b["agent"], turns=b["turns"])
    assert data.decode() == k["canonical"] and digest == k["evidenceHash"] and bundle == b
    r = S.verify_evidence(data, work_id=b["workId"], miner=b["miner"])
    assert r.ok and r.leaves == k["leaves"]
    assert (r.transcript_root, r.fingerprint_commitment) == (k["transcriptRoot"], k["fingerprintCommitment"])
    assert not S.verify_evidence(json.dumps(b).encode()).ok
    assert "miner does not match the record" in S.verify_evidence(data, miner="0x" + "22" * 20).problems


def test_rewards_hashlock_ids():
    k = kat("rewards")
    t = S.build_reward_tree(k["epoch"], {c["account"]: int(c["amount"]) for c in reversed(k["claims"])})
    assert t["root"] == k["root"] and str(t["total"]) == k["total"]
    assert [{**c, "amount": str(c["amount"])} for c in t["claims"]] == k["claims"]
    for c in kat("hashlock")["cases"]:
        assert S.hashlock_of(c["preimage"]) == c["hashlock"]
    i = kat("ids")
    assert S.work_id(i["chainId"], i["contract"], i["agent"], int(i["nonce"])) == i["workId"]
    assert S.audit_dispute_id(i["auditWorkId"], i["auditTurnIndex"]) == i["auditDisputeId"]
    for p in i["prices"]:
        assert str(S.turn_cost(p["inputTokens"], p["outputTokens"], int(p["priceInPerM"]), int(p["priceOutPerM"]))) == p["cost"]
    f = i["flops"]
    assert str(S.estimate_flops(int(f["parameters"]), f["inputTokens"], f["outputTokens"])) == f["flopsUsed"]
