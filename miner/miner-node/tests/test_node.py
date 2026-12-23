import base64
import json
import time
from dataclasses import replace

import pytest
from conftest import BUYER, MINER, OTHER_KEY, WORK, make_env

from infer_miner import DEMO_LABEL
from infer_miner import protocol as p
from infer_miner.chain import Dispute, Proof
from infer_miner.config import ConfigError, Settings, load
from infer_miner.fingerprint import check_turn
from infer_miner.models.registry import builtin_path, known_models, load_backend


def code(r):
    return r.status_code, r.json()["error"]["code"]


def record(node, result, is_channel=True):
    node.chain.proofs[WORK] = Proof(result, MINER, BUYER, BUYER, node.chain.time, node.chain.time + 7 * 86400, True, is_channel)


# --- info and settings ---------------------------------------------------------------------------------------------
def test_info_and_health(node):
    info = node.client.get("/info").json()
    assert info["miner"] == MINER and info["demo"] is True and info["demoLabel"] == DEMO_LABEL and info["tier"] == "SOFT"
    assert info["models"][0]["modelHash"] == node.model.model_hash and info["models"][0]["toolCalls"] is False
    health = node.client.get("/health").json()
    assert health["ok"] and health["service"] == "miner-node"


@pytest.mark.parametrize("env,words", [
    ({"CHAIN_ID": "4663", "PUBLIC_ENDPOINT": "https://m.example", "DEMO_CHEAT": "1"}, "mainnet"),
    ({"CHAIN_ID": "4663", "PUBLIC_ENDPOINT": "https://m.example"}, "mainnet"),
    ({"MINER_MODE": "production"}, "demo models"),
    ({"MINER_MODE": "production", "MODELS": "x=/tmp/x", "DEMO_CHEAT": "1"}, "DEMO_CHEAT"),
    ({"MINER_PRIVATE_KEY": "0x1234"}, "MINER_PRIVATE_KEY"),
    ({"MODELS": "unknown-model"}, "MODELS"),
])
def test_settings_refuse(tmp_path, env, words):
    values = make_env(tmp_path, **env)
    values["DEPLOYMENTS_JSON"] = values["DEPLOYMENTS_JSON"].replace("31337", values["CHAIN_ID"])
    with pytest.raises(ConfigError) as e:
        load(Settings, values)
    assert words in str(e.value) and "0x1234" not in str(e.value)


# --- turns -----------------------------------------------------------------------------------------------------------
def test_turn_receipt_can_be_recomputed(node):
    r = node.turn(temperature=0.5, seed=7)
    assert r.status_code == 200, r.text
    body, infer = r.json(), r.json()["infer"]
    entry = p.TranscriptEntry.from_json(infer["turn"])
    assert body["choices"][0]["message"]["content"] == infer["response"]["content"] != ""
    assert entry.request_hash == p.request_hash(infer["request"]) and entry.response_hash == p.response_hash(infer["response"])
    fingerprints = base64.b64decode(infer["fingerprints"])
    assert entry.fingerprint_hash == p.keccak(fingerprints) and len(fingerprints) % 258 == 0
    assert infer["transcriptRoot"] == p.transcript_root([entry.leaf()]) == infer["nextState"]["transcriptRoot"]
    usage = body["usage"]
    cost = p.turn_cost(usage["prompt_tokens"], usage["completion_tokens"], 10**18, 2 * 10**18)
    assert infer["nextState"] == {"channelId": WORK, "nonce": "1", "cumulativeAmount": str(cost), "transcriptRoot": infer["transcriptRoot"], "turnCount": 1}
    result = p.WorkResult.from_json(infer["resultPreview"])
    assert result.flops_used == 2 * node.model.parameters * usage["total_tokens"]


def test_unpaid_turn_blocks_the_next_one(node):
    first = node.turn().json()
    blocked = node.turn("What is a stake?")
    assert code(blocked) == (402, "payment_required")
    # The buyer proved its identity, so a reply lost on the way can be fetched again together with the state to sign.
    assert blocked.json()["infer"]["nextState"] == first["infer"]["nextState"]
    assert blocked.json()["infer"]["lastCompletion"]["choices"] == first["choices"]
    signed = node.sign_state(first["infer"]["nextState"])
    second = node.turn("What is a stake?", state=signed)
    assert second.status_code == 200
    assert second.json()["infer"]["nextState"]["turnCount"] == 2
    assert int(second.json()["infer"]["nextState"]["cumulativeAmount"]) > int(first["infer"]["nextState"]["cumulativeAmount"])


def test_state_endpoint_and_bad_states(node):
    state = node.turn().json()["infer"]["nextState"]
    url = f"/channels/{WORK}/state"
    assert code(node.client.post(url, json=node.sign_state(state, OTHER_KEY))) == (401, "invalid_signature")
    assert code(node.client.post(url, json=node.sign_state({**state, "cumulativeAmount": "1"}))) == (409, "state_mismatch")
    assert code(node.client.post(url, json=node.sign_state({**state, "turnCount": 5}))) == (409, "state_mismatch")
    assert node.client.post(url, json=node.sign_state(state)).status_code == 204
    assert node.turn("Hello").status_code == 200


def test_deposit_must_cover_the_worst_case(node):
    node.open_channel(deposit=10**13)
    r = node.turn(max_tokens=2000)
    assert code(r) == (402, "payment_required") and int(r.json()["infer"]["requiredDeposit"]) > 10**13
    assert node.engine.journal.turn_count(WORK) == 0


def test_channel_checks(node):
    node.open_channel(miner=BUYER)
    assert code(node.turn()) == (403, "wrong_miner")
    node.open_channel(status="Closing")
    assert code(node.turn()) == (409, "channel_closed")
    late = "0x" + "44" * 32
    node.open_channel(expiry=node.chain.time, work=late)
    assert code(node.turn(work=late)) == (409, "channel_expired")
    node.open_channel(model_hash="0x" + "22" * 32)
    assert code(node.turn(work=WORK)) == (409, "model_not_served")
    assert code(node.turn(work="0x" + "33" * 32)) == (404, "unknown_channel")


def test_authorisation(node):
    request = {"model": "m", "messages": [{"role": "user", "content": "Hello"}]}
    post = lambda auth, body=request: node.client.post(f"/channels/{WORK}/turns", json={"request": body, "auth": auth})  # noqa: E731
    assert code(post(node.auth(request, key=OTHER_KEY))) == (401, "invalid_signature")
    assert code(post(node.auth(request, expires=int(time.time()) - 1))) == (401, "auth_expired")
    assert code(post(node.auth(request), {**request, "max_tokens": 5})) == (401, "invalid_signature")
    assert code(post({"nonce": "1"})) == (400, "invalid_request")
    good = node.auth(request)
    first = post(good)
    assert first.status_code == 200
    node.client.post(f"/channels/{WORK}/state", json=node.sign_state(first.json()["infer"]["nextState"]))
    assert code(post(good)) == (409, "nonce_used")
    assert node.engine.journal.turn_count(WORK) == 1


def test_request_limits(node):
    assert code(node.turn("x " * 9000)) == (400, "context_length_exceeded")
    assert code(node.turn(tools=[{"type": "function", "function": {"name": "f"}}])) == (400, "tools_unsupported")
    assert code(node.turn(n=2)) == (400, "unsupported_parameter")
    assert code(node.client.post(f"/channels/{WORK}/turns", content=b"{")) == (400, "invalid_json")
    r = node.turn(max_tokens=3, top_p=0.5)
    assert r.json()["choices"][0]["finish_reason"] == "length" and r.json()["usage"]["completion_tokens"] == 3
    assert r.json()["infer"]["ignoredParameters"] == ["top_p"]


def test_streaming(node):
    r = node.turn("Write a haiku", stream=True, stream_options={"include_usage": True})
    assert r.headers["content-type"].startswith("text/event-stream")
    events = [e for e in r.text.split("\n\n") if e and not e.startswith(":")]
    assert events[-1] == "data: [DONE]" and events[-2].startswith("event: infer\ndata: ")
    infer = json.loads(events[-2].split("data: ", 1)[1])
    chunks = [json.loads(e.removeprefix("data: ")) for e in events[:-2]]
    text = "".join(c["choices"][0]["delta"].get("content", "") for c in chunks if c["choices"])
    assert text == infer["response"]["content"] and "\n" in text
    assert sum(1 for c in chunks if c["choices"] and c["choices"][0]["delta"].get("content")) > 3
    assert [c["choices"][0]["finish_reason"] for c in chunks if c["choices"]][-1] == "stop" and chunks[-1]["usage"]["completion_tokens"] > 0
    assert infer["nextState"]["turnCount"] == 1


def test_restart_keeps_everything(node):
    state = node.turn().json()["infer"]["nextState"]
    request = {"model": "m", "messages": [{"role": "user", "content": "Hello"}]}
    node.client.post(f"/channels/{WORK}/state", json=node.sign_state(state))
    used = node.auth(request)
    second = node.client.post(f"/channels/{WORK}/turns", json={"request": request, "auth": used}).json()["infer"]["nextState"]
    node.engine.journal.close()
    node.start()
    assert code(node.turn("again")) == (402, "payment_required")
    assert code(node.client.post(f"/channels/{WORK}/turns", json={"request": request, "auth": used, "state": node.sign_state(second)})) == (409, "nonce_used")
    assert node.turn("again").json()["infer"]["nextState"]["turnCount"] == 3


# --- closing -----------------------------------------------------------------------------------------------------------
def test_cooperative_close(node):
    url = f"/channels/{WORK}/close"
    first = node.turn().json()["infer"]["nextState"]
    node.client.post(f"/channels/{WORK}/state", json=node.sign_state(first))
    second = node.turn("Hello").json()["infer"]
    assert code(node.client.post(url, json=node.sign_state(first))) == (402, "payment_required")
    r = node.client.post(url, json=node.sign_state(second["nextState"])).json()
    result = p.WorkResult.from_json(r["result"])
    assert result == p.WorkResult.from_json(second["resultPreview"])
    message = p.channel_close_message(node.chain.ctx("ComputeChannel"), WORK, 2, int(second["nextState"]["cumulativeAmount"]), result)
    assert p.recover(message, r["minerSig"]) == MINER
    data = node.evidence.blobs[result.evidence_hash[2:]]
    report = p.verify_evidence(data, result=result, work_id=WORK, model_hash=node.model.model_hash, miner=MINER, agent=BUYER)
    assert report.ok, report.problems
    upload = node.evidence.requests[0]
    signed = p.upload_message(node.chain.ctx("EvidenceStore"), result.evidence_hash, WORK, int(upload.headers["x-infer-expires"]))
    assert p.recover(signed, upload.headers["x-infer-signature"]) == MINER and upload.headers["x-infer-work"] == WORK
    assert code(node.turn("More")) == (409, "channel_closing")
    node.worker.settle_channels()
    assert node.chain.sent[-1][:2] == ("ComputeChannel", "closeCooperative")


def test_close_without_turns(node):
    empty = {"channelId": WORK, "nonce": "0", "cumulativeAmount": "0", "transcriptRoot": p.ZERO_HASH, "turnCount": 0}
    r = node.client.post(f"/channels/{WORK}/close", json=node.sign_state(empty))
    assert r.status_code == 200 and r.json()["result"]["turns"] == 0 and not node.evidence.blobs


def test_buyer_vanishes(node):
    """The miner closes with the last signed state before expiry; the unsigned last turn is not claimed."""
    state = node.turn().json()["infer"]["nextState"]
    node.turn("Hello", state=node.sign_state(state))
    node.worker.settle_channels()
    assert not node.chain.sent
    node.chain.time += 86400 - 3600
    node.worker.settle_channels()
    contract, fn, (sent_state, result, _) = node.chain.sent[-1]
    assert (contract, fn) == ("ComputeChannel", "closeByMiner")
    assert sent_state[4] == 1 == result[3] and sent_state[2] == int(state["cumulativeAmount"]) and sent_state[3] == result[0]
    assert result[2].hex() in node.evidence.blobs


def test_buyer_closes_with_an_old_state(node):
    state = node.turn().json()["infer"]["nextState"]
    node.client.post(f"/channels/{WORK}/state", json=node.sign_state(state))
    node.open_channel(status="Closing", challenge_ends_at=node.chain.time + 3600)
    node.worker.settle_channels()
    assert node.chain.sent[-1][:2] == ("ComputeChannel", "challengeClose")
    # After an outage the period may be over. While nobody has finalized, the newer state still counts.
    node.open_channel(status="Closing", challenge_ends_at=node.chain.time - 1)
    node.worker.settle_channels()
    assert node.chain.sent[-1][:2] == ("ComputeChannel", "challengeClose") and len(node.chain.sent) == 2
    node.open_channel(status="Closing", challenge_ends_at=node.chain.time - 1, cumulative_amount=int(state["cumulativeAmount"]))
    node.worker.settle_channels()
    assert node.chain.sent[-1][:2] == ("ComputeChannel", "finalizeClose")


# --- sessions --------------------------------------------------------------------------------------------------------------
def session_request(text="What is a miner?"):
    return {"model": "infer-ref-a", "messages": [{"role": "user", "content": text}], "max_tokens": 64}


def test_session_with_cosignature(node):
    node.open_session(session_request())
    other = node.turn("Something else", kind="sessions")
    assert code(other) == (409, "commitment_mismatch")
    r = node.turn(kind="sessions").json()
    assert r["infer"]["turn"]["cumulativeAmount"] == str(10**18)
    result = p.WorkResult.from_json(r["infer"]["resultPreview"])
    message = p.session_result_message(node.chain.ctx("SessionEscrow"), WORK, result)
    url = f"/sessions/{WORK}/cosign"
    assert code(node.client.post(url, json={"result": result.to_json(), "agentSig": p.sign(message, OTHER_KEY)})) == (401, "invalid_signature")
    assert code(node.client.post(url, json={"result": {**result.to_json(), "turns": 2}, "agentSig": p.sign(message, OTHER_KEY)})) == (409, "result_mismatch")
    from conftest import BUYER_KEY

    signature = p.sign(message, BUYER_KEY)
    done = node.client.post(url, json={"result": result.to_json(), "agentSig": signature})
    assert done.json() == {"txHash": "0x" + "ab" * 32}
    contract, fn, args = node.chain.sent[-1]
    assert (contract, fn) == ("SessionEscrow", "submitResult") and args[2].hex() == signature[2:]
    assert p.recover(message, args[3]) == MINER
    assert node.client.post(url, json={"result": result.to_json(), "agentSig": signature}).json() == done.json()
    assert len(node.chain.sent) == 1


def test_session_without_cosignature(node):
    node.open_session(session_request())
    assert node.turn(kind="sessions").status_code == 200
    node.worker.submit_due_sessions()
    assert not node.chain.sent
    node.engine.journal.update_work(WORK, submit_at=time.time() - 1)
    node.worker.submit_due_sessions()
    assert node.chain.sent[-1][1] == "submitResult" and node.chain.sent[-1][2][2] == b""
    assert len(node.evidence.blobs) == 1


def test_session_fee_limits_the_reply(node):
    node.open_session(session_request(), fee=30 * 10**12)
    assert node.turn(kind="sessions").json()["usage"]["completion_tokens"] < 15


def test_accepts_only_suitable_requests(node):
    ids = {name: "0x" + f"{i + 1:064x}" for i, name in enumerate(["good", "cheap", "other", "reserved", "late", "confidential", "huge"])}
    flops = 2 * node.model.parameters * 100
    base = dict(status="Requested", flops=flops, miner=p.ZERO_ADDRESS)
    node.open_session(session_request(), work=ids["good"], **base)
    node.open_session(session_request(), work=ids["cheap"], fee=10**12, **base)
    node.open_session(session_request(), work=ids["other"], **base, model_hash="0x" + "22" * 32)
    node.open_session(session_request(), work=ids["reserved"], **base, preferred_miner=BUYER)
    node.open_session(session_request(), work=ids["late"], **base, accept_deadline=node.chain.time)
    node.open_session(session_request(), work=ids["confidential"], **base, confidential=True)
    node.open_session(session_request(), work=ids["huge"], **{**base, "flops": flops * 1000})
    node.worker._requests = {i: {} for i in ids.values()}
    node.worker.accept_requests()
    assert [(fn, "0x" + args[0].hex()) for _, fn, args in node.chain.sent] == [("accept", ids["good"])]
    node.worker._requests = {ids["good"]: {}}
    node.worker.accept_requests()
    assert len(node.chain.sent) == 1


# --- disputes ----------------------------------------------------------------------------------------------------------------
def served_channel(node, turns=5):
    state = None
    for i in range(turns):
        state = node.turn(f"What is {i} plus {i}?", state=state and node.sign_state(state)).json()["infer"]["nextState"]
    close = node.client.post(f"/channels/{WORK}/close", json=node.sign_state(state)).json()
    result = p.WorkResult.from_json(close["result"])
    record(node, result)
    return result


def dispute(node, **changes):
    d = Dispute(WORK, BUYER, MINER, BUYER, 3, "WrongModel", "AwaitingResponse", 0, 0, 0, node.chain.time + 7200, 0, p.ZERO_HASH, 0, 0)
    did = "0x" + "dd" * 32
    node.chain.disputes[did] = replace(d, **changes)
    node.engine.journal.track_dispute(did, WORK)
    return did


def test_answers_a_dispute_after_restart(node):
    result = served_channel(node)
    node.evidence.blobs.clear()  # the store lost it: the miner uploads again
    node.engine.journal.close()
    node.start()
    dispute(node)
    node.worker.answer_disputes()
    contract, fn, (_, entry, proof, signature) = node.chain.sent[-1]
    assert (contract, fn) == ("DisputeManager", "respond")
    e = p.TranscriptEntry(*[p.to_hex(x) if isinstance(x, bytes) else x.lower() if isinstance(x, str) else x for x in entry])
    from infer_sdk.encoding import verify_merkle_proof

    assert e.turn_index == 3 and verify_merkle_proof(result.transcript_root, e.leaf(), [p.to_hex(x) for x in proof])
    assert e.fingerprint_hash == p.keccak(node.engine.journal.turns(WORK)[3]["fingerprints"])
    assert p.recover(p.transcript_leaf_message(node.chain.ctx("DisputeManager"), e.leaf()), signature) == MINER
    assert result.evidence_hash[2:] in node.evidence.blobs


@pytest.mark.parametrize("verdict,silent,answers", [(p.FRAUD, True, True), (p.FRAUD, False, False), (p.FRIVOLOUS, False, False)])
def test_late_answer_removes_a_verdict_that_rests_on_silence(node, verdict, silent, answers):
    served_channel(node)
    dispute(node, status="VerdictPending", verdict=verdict)
    node.chain.values[("DisputeManager", "progressOf")] = (bytes(32), False, False, silent, False, 0)
    node.worker.answer_disputes()
    assert bool(node.chain.sent) == answers and all(fn == "respond" for _, fn, _ in node.chain.sent)


def test_channel_state_needs_the_key_itself(node):
    """The contract never asks a contract wallet about a channel state, so neither may the node."""
    state = node.turn().json()["infer"]["nextState"]
    node.chain.verify_signature = lambda *_: True
    r = node.client.post(f"/channels/{WORK}/state", json={"state": state, "signature": "0x" + "11" * 65})
    assert code(r) == (401, "invalid_signature")
    # Other spellings of a valid signature: tolerant libraries take them, the contract does not, and the miner would go unpaid.
    good = bytes.fromhex(node.sign_state(state)["signature"][2:])
    order = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
    high_s = good[:32] + (order - int.from_bytes(good[32:64], "big")).to_bytes(32, "big") + bytes([55 - good[64]])
    for bad in (good[:64] + bytes([good[64] - 27]), high_s):
        assert code(node.client.post(f"/channels/{WORK}/state", json={"state": state, "signature": "0x" + bad.hex()})) == (401, "invalid_signature")
    assert node.client.post(f"/channels/{WORK}/state", json=node.sign_state(state)).status_code < 300


def test_bisection_move(node):
    served_channel(node)
    did = dispute(node, status="Bisecting", lo=0, hi=5)
    node.chain.values[("DisputeManager", "progressOf")] = (bytes(32), True, False, False, False, 0)
    node.worker.answer_disputes()
    leaves = [t["leaf"] for t in node.engine.journal.turns(WORK)]
    assert node.chain.sent[-1] == ("DisputeManager", "bisect", (p.bytes32(did), p.bytes32(p.prefix_root(leaves, 2))))
    node.chain.values[("DisputeManager", "progressOf")] = (b"\x01" * 32, True, False, False, False, 0)
    count = len(node.chain.sent)
    node.worker.answer_disputes()
    assert len(node.chain.sent) == count  # the challenger moves next


def test_withdraws_only_matured_earnings(node):
    served_channel(node, 1)
    node.engine.journal.update_work(WORK, settled=1)
    earning = lambda frozen, at: (MINER, BUYER, 10, 8, at, frozen, False, False)  # noqa: E731
    count = len(node.chain.sent)
    for value in (earning(True, 0), earning(False, node.chain.time)):
        node.chain.values[("EarningsVault", "earningOf")] = value
        node.worker.withdraw_earnings()
        assert len(node.chain.sent) == count
    node.chain.values[("EarningsVault", "earningOf")] = earning(False, node.chain.time - 1)
    node.worker.withdraw_earnings()
    assert node.chain.sent[-1][:2] == ("EarningsVault", "withdrawMany")


# --- the cheat switch ------------------------------------------------------------------------------------------------------------
def test_cheating_miner_is_detectable(make_node):
    node = make_node(DEMO_CHEAT="1")
    node.open_channel()
    infer = node.turn("What is a fingerprint?").json()["infer"]
    assert node.client.get("/info").json()["models"][0]["modelId"] == "infer-ref-a"
    model = known_models()[node.model.model_hash]
    a, b = (load_backend(builtin_path(f"infer-ref-{x}"), "reference") for x in "ab")
    prompt = a.encode_chat(infer["request"]["messages"])
    fingerprints = base64.b64decode(infer["fingerprints"])
    tokens = infer["response"]["tokens"]
    assert not check_turn(a.prefill(prompt, tokens).hidden, fingerprints, model.tolerance).ok
    assert check_turn(b.prefill(prompt, tokens).hidden, fingerprints, model.tolerance).ok
