"""What strangers and unreliable RPC nodes can do to a miner."""

import http.server
import json
import threading
import time

import pytest
from conftest import BUYER_KEY, MINER, MINER_KEY, OTHER_KEY, WORK, deployment_json

from infer_miner import protocol as p
from infer_miner.chain import Chain, ChainError, Event
from infer_miner.config import load_deployment
from infer_miner.engine import ApiError
from infer_miner.limits import MAX_CLIENTS, RateLimiter
from infer_miner.models.transformers_backend import restore_message

DEEP = b"[" * 100_000 + b"]" * 100_000


def code(r):
    return r.status_code, r.json()["error"]["code"]


# --- deep JSON ---------------------------------------------------------------------------------------------------------
@pytest.mark.parametrize("path", [f"/channels/{WORK}/turns", f"/sessions/{WORK}/turns", f"/channels/{WORK}/state", f"/channels/{WORK}/close", f"/sessions/{WORK}/cosign"])
def test_deep_bodies_are_refused(node, path):
    assert code(node.client.post(path, content=DEEP)) == (400, "invalid_json")
    assert code(node.client.post(path, content=b'{"request":' * 100_000)) == (400, "invalid_json")
    assert node.client.get("/health").status_code == 200


def test_deep_json_inside_a_message_stays_text():
    """Message text that looks like the canonical form of a message with tool calls is parsed once more."""
    content = '{"content":"x","name":' + DEEP.decode() + "}"
    assert restore_message({"role": "user", "content": content}) == {"role": "user", "content": content}
    call = json.dumps({"content": "", "tool_calls": [{"function": {"name": "f", "arguments": DEEP.decode()}}]})
    assert restore_message({"role": "assistant", "content": call})["tool_calls"][0]["function"]["arguments"] == DEEP.decode()


# --- strangers and the lock of a channel -----------------------------------------------------------------------------------
def test_strangers_cannot_keep_a_channel_busy(make_node):
    node = make_node(UNKNOWN_REQUESTS_PER_MINUTE="1000000")
    node.open_channel()
    node.client.post(f"/channels/{WORK}/state", json=node.sign_state(node.turn().json()["infer"]["nextState"]))
    calls = []

    def slow(fn, name):
        def call(*args):
            calls.append((threading.current_thread().name, name))
            time.sleep(0.05)
            return fn(*args)
        return call

    node.chain.channel = slow(node.chain.channel, "channel")
    real_verify = node.chain.verify_signature
    node.chain.verify_signature = lambda signer, message, signature: real_verify(signer, message, signature) or slow(lambda: False, "code")()
    stop, codes = threading.Event(), set()

    def attack(path, body):
        while not stop.is_set():
            codes.add(code(node.client.post(path, json=body))[1])

    forged = {"nonce": "9", "expiresAt": int(time.time()) + 60, "signature": "0x" + "11" * 65}
    request = {"model": "m", "messages": [{"role": "user", "content": "Hello"}]}
    state = node.sign_state({"channelId": WORK, "nonce": "0", "cumulativeAmount": "0", "transcriptRoot": p.ZERO_HASH, "turnCount": 0}, OTHER_KEY)
    threads = [threading.Thread(target=attack, args=a) for a in [(f"/channels/{WORK}/turns", {"request": request, "auth": forged})] * 3 + [(f"/channels/{WORK}/close", state)] * 3]
    for t in threads:
        t.start()
    time.sleep(0.2)
    try:
        signed = None
        for _ in range(8):
            r = node.turn("hello", state=signed)
            assert r.status_code == 200, r.text
            signed = node.sign_state(r.json()["infer"]["nextState"])
        assert node.client.post(f"/channels/{WORK}/close", json=signed).status_code == 200
    finally:
        stop.set()
        for t in threads:
            t.join()
    assert codes == {"invalid_signature"}
    assert all(name == "code" for thread, name in calls if thread.startswith("unknown-buyer"))


def test_unknown_requests_are_limited_and_known_buyers_are_not(make_node):
    node = make_node(UNKNOWN_REQUESTS_PER_MINUTE="3")
    node.open_channel()
    forged = {"nonce": "9", "expiresAt": int(time.time()) + 60, "signature": "0x" + "11" * 65}
    state = node.turn().json()["infer"]["nextState"]
    codes = [code(node.turn(auth=forged))[0] for _ in range(4)]
    assert codes == [401, 401, 429, 429]  # the first turn of a new channel counts too
    assert node.turn(state=node.sign_state(state)).status_code == 200


@pytest.mark.parametrize("value", [str(2**256), str(2**300), "x", None])
def test_states_with_impossible_numbers(node, value):
    state = node.turn().json()["infer"]["nextState"]
    body = {"state": {**state, "cumulativeAmount": value}, "signature": "0x" + "11" * 65}
    assert node.client.post(f"/channels/{WORK}/state", json=body).status_code in (400, 401)


def test_session_result_waits_for_the_lock(node):
    node.open_session({"model": "infer-ref-a", "messages": [{"role": "user", "content": "What is a miner?"}], "max_tokens": 64})
    assert node.turn(kind="sessions").status_code == 200
    node.engine._lock_work(WORK)
    threading.Timer(0.3, node.engine._unlock_work, [WORK]).start()
    node.engine.submit_session(WORK)
    assert node.chain.sent[-1][1] == "submitResult"
    node.engine._lock_work(WORK)
    with pytest.raises(ApiError):
        node.engine._lock_work(WORK)


def test_rate_limiter():
    now = [0.0]
    limit = RateLimiter(2, lambda: now[0])
    assert [limit.allow("a") for _ in range(3)] == [True, True, False] and limit.allow("b")
    now[0] = 61
    assert limit.allow("a")
    for i in range(MAX_CLIENTS + 5):
        limit.allow(str(i))
    assert len(limit._counts) <= MAX_CLIENTS + 1


# --- the RPC address is a secret -----------------------------------------------------------------------------------------------
def test_rpc_address_is_never_shown(node, caplog):
    class Refuse(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["content-length"]))
            self.send_response(429)
            self.end_headers()

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Refuse)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        chain = Chain(f"http://127.0.0.1:{server.server_port}/v2/SECRETKEY123", 31337, load_deployment(deployment_json()), MINER_KEY)
        ticker = node.worker.ticker
        ticker._jobs = []
        ticker.every(1, "send", lambda: chain.send("MinerRegistry", "heartbeat", 0))
        ticker.every(1, "read", chain.head)

        def other():
            raise RuntimeError("no answer from https://rpc.example/v2/SECRETKEY123?x=1")

        ticker.every(1, "other", other)
        ticker.run_once()
    finally:
        server.shutdown()
    assert "HTTP 429" in ticker.errors["send"] and set(ticker.errors) == {"send", "read", "other"}
    health = node.client.get("/health").text
    assert "SECRETKEY" not in json.dumps(ticker.errors) + health + caplog.text and "127.0.0.1" not in health
    assert set(json.loads(health)["problems"]) == {"send", "read", "other"}
    assert "SECRET" not in str(ChainError("x reverted: wss://a.b/SECRET"))


# --- events ------------------------------------------------------------------------------------------------------------------------
class Log:
    """eth_getLogs of a provider whose nodes are not all at the same height."""

    def __init__(self, node):
        self.events, self.visible, self.head, self.handled = [], True, 100, []
        node.chain.events, node.chain.head = self.read, lambda: self.head
        real = node.worker._on_event
        node.worker._on_event = lambda e: (self.handled.append(e), real(e))

    def read(self, start, end, contracts):
        yield end, [e for e in self.events if start <= e.block <= end and self.visible]


def opened(block, dispute="0x" + "aa" * 32):
    return Event("DisputeManager", "DisputeOpened", {"disputeId": dispute, "miner": MINER, "workId": WORK, "turnIndex": 0}, block, 0, "0x" + f"{block:064x}")


def test_late_logs_and_moved_events_are_found(node):
    log = Log(node)
    node.worker.journal.put("next_block", "90")
    log.events, log.visible = [opened(100)], False
    node.worker.scan_events()
    assert node.worker.journal.open_disputes() == [] and node.worker.journal.get("next_block") == "101"
    log.visible, log.head = True, 105
    node.worker.scan_events()
    assert len(node.worker.journal.open_disputes()) == 1
    log.events.append(opened(98, "0x" + "bb" * 32))  # a reorganisation put it into a block that was read before
    node.worker.scan_events()
    node.worker.scan_events()
    assert len(node.worker.journal.open_disputes()) == 2 and len(log.handled) == 2
    log.head = 50  # another node, far behind
    node.worker.scan_events()
    assert node.worker.journal.get("next_block") == "106"


def test_an_unknown_channel_does_not_stop_the_others(node):
    other = "0x" + "22" * 32
    node.turn()
    node.open_channel(work=other, miner=MINER)
    state = node.turn(work=other).json()["infer"]["nextState"]
    signed = p.sign(p.channel_state_message(node.chain.ctx("ComputeChannel"), p.ChannelState.from_json(state)), BUYER_KEY)
    assert node.client.post(f"/channels/{other}/state", json={"state": state, "signature": signed}).status_code == 204
    del node.chain.channels[WORK]
    node.chain.time += 86400 - 60
    node.worker.settle_channels()
    assert node.chain.sent[-1][:2] == ("ComputeChannel", "closeByMiner")


# --- sessions without a prompt ----------------------------------------------------------------------------------------------------------
def test_accepted_session_without_a_prompt_is_handed_back(node):
    request = {"model": "infer-ref-a", "messages": [{"role": "user", "content": "What is a miner?"}], "max_tokens": 64}
    served, silent = "0x" + "01" * 32, "0x" + "02" * 32
    for work in (served, silent):
        node.open_session(request, work=work, status="Requested", miner=p.ZERO_ADDRESS)
    node.worker._requests = {served: {}, silent: {}}
    node.worker.accept_requests()
    assert [s[1] for s in node.chain.sent] == ["accept", "accept"]
    for work in (served, silent):
        node.open_session(request, work=work)
    assert node.turn(kind="sessions", work=served).status_code == 200
    node.worker.release_unserved_sessions()
    assert len(node.chain.sent) == 2  # there is still time for the prompt
    node.chain.time += 600 - 100
    node.engine._lock_work(silent)
    node.worker.release_unserved_sessions()
    assert len(node.chain.sent) == 2  # its first turn is running right now
    node.engine._unlock_work(silent)
    node.worker.release_unserved_sessions()
    node.worker.release_unserved_sessions()
    assert node.chain.sent[2:] == [("SessionEscrow", "releaseByMiner", (p.bytes32(silent),))]


def test_late_result_is_still_submitted_until_the_timeout(node):
    request = {"model": "infer-ref-a", "messages": [{"role": "user", "content": "What is a miner?"}], "max_tokens": 64}
    node.open_session(request)
    assert node.turn(kind="sessions").status_code == 200
    node.chain.time += 700
    node.open_session(request, status="Refunded")
    node.engine.journal.update_work(WORK, submit_by=node.chain.time - 100)
    node.worker.submit_due_sessions()
    assert not node.chain.sent and node.engine.journal.work(WORK)["status"] == "Refunded"
    node.engine.journal.update_work(WORK, status="Accepted")
    node.open_session(request)
    node.worker.submit_due_sessions()
    assert node.chain.sent[-1][1] == "submitResult"
