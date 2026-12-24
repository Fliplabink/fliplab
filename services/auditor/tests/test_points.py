"""The points programme: a day with a real miner on a real chain, cheating, limits, and what happens without the programme."""

import base64
import json
import time
from types import SimpleNamespace

import httpx
import pytest
from conftest import E18, MINER_KEY, OPERATOR_KEY, nf
from eth_account import Account
from fastapi.testclient import TestClient

from infer_auditor import points as pt
from infer_auditor.app import build_app
from infer_auditor.config import load_settings
from infer_auditor.points import DAILY, DAY, PER_MINER, Points, public_address, share_out, text
from infer_auditor.questions import is_right, question
from infer_auditor.store import Store
from infer_miner import protocol as p
from infer_miner.fingerprint import build_fingerprints

START = 1_800_000_000 // DAY * DAY
MINER = Account.from_key(MINER_KEY).address.lower()


class Clock:
    now = START
    net = None

    def __call__(self):
        return self.now


def programme(net, miner, change=lambda path, body: body):
    """The programme with a transport that leads to the miner's app. `change` edits what the miner sends back."""

    def pass_on(request: httpx.Request) -> httpx.Response:
        r = miner.client.post("/tasks", content=request.content)
        return httpx.Response(r.status_code, json=change(request.url.path, r.json()))

    clock = Clock()
    clock.net = net
    chain = net.wallet(OPERATOR_KEY)
    return Points(START, chain, Store(":memory:"), net.library, 0, httpx.MockTransport(pass_on), clock), clock


def reach(net, at):
    """The chain's clock goes on to this time."""
    if net.operator.now() < at:
        net.rpc("evm_setNextBlockTimestamp", at)
        net.rpc("evm_mine")


def play(points, clock, days=1):
    for day in range(days):
        for round_ in range(pt.ROUNDS):
            clock.now = points.round_time(day, round_)
            points.run_rounds()
            points.run_rounds()  # nothing twice
            while points.store.rows("SELECT 1 FROM point_tasks WHERE outcome='answered'"):
                points.run_checks()
        points.settle_days()
        assert points.finished() == day  # not before the day is over
        clock.now = START + (day + 1) * DAY + pt.LATE_SECONDS
        reach(clock.net, START + (day + 1) * DAY - 1)
        points.settle_days()
        assert points.finished() == day  # the chain has not been read to the end of the day
        reach(clock.net, START + (day + 1) * DAY)
        points.settle_days()
        assert points.finished() == day + 1


def test_a_day(net, monkeypatch):
    monkeypatch.setattr(pt, "ROUNDS", 4)
    miner = net.miner()
    points, clock = programme(net, miner)
    clock.now = START - 1
    points.run_rounds()
    assert not points.store.rows("SELECT * FROM point_rounds")
    play(points, clock)
    o = points.overview()
    assert o["miners"] == [{"miner": MINER, "points": "50000", "passed": 4}] and o["given"] == "50000" and not o["final"]
    assert o["models"][0]["answers"] == 4
    tasks = points.tasks(MINER, 2**62, 10)
    assert [t["outcome"] for t in tasks] == ["pass"] * 4 and len({t["id"] for t in tasks}) == 4
    assert points.payout() == {"chainId": 31337, "start": START, "final": False, "total": str(50000 * E18), "balances": [{"address": Account.from_key(MINER_KEY).address, "amount": str(50000 * E18)}]}
    # A miner that loses its stake for cheating loses its points too.
    points._on_event(SimpleNamespace(name="MinerEjected", args={"miner": MINER}))
    assert points.totals() == [] and points.payout()["total"] == "0" and points._registered() == []


def test_a_miner_with_another_model_gets_nothing(net, monkeypatch):
    monkeypatch.setattr(pt, "ROUNDS", 2)
    points, clock = programme(net, net.miner(DEMO_CHEAT="1"))
    play(points, clock)
    assert {t["outcome"] for t in points.tasks(None, 2**62, 10)} == {"fail"} and points.totals() == []


def test_a_stake_that_moves_on_earns_nothing_for_that_day(net, monkeypatch):
    monkeypatch.setattr(pt, "ROUNDS", 2)
    miner = net.miner()
    points, clock = programme(net, miner)
    other = "0x" + "22" * 20

    def ask(day, round_):
        clock.now = points.round_time(day, round_)
        reach(net, clock.now)
        points.run_rounds()
        points.run_checks()

    ask(0, 0)
    ask(0, 1)
    reach(net, START + DAY)
    ask(1, 0)
    # The stake is free at once and goes on to another address, where it passes the next check.
    miner.chain.send("MinerRegistry", "requestUnstake")
    miner.chain.send("MinerRegistry", "withdrawStake")
    assert miner.chain.call("MinerRegistry", "stakeOf", miner.chain.account.address) == 0
    first = points.store.rows("SELECT * FROM point_tasks WHERE day=1")[0]
    points.store.run("INSERT INTO point_rounds VALUES (1,1,?,1,'')", clock.now)
    points._task(1, 1, other, [first["model_hash"]], clock.now)
    points.store.run("UPDATE point_tasks SET outcome='pass', correct=1, tokens=1, seconds=1 WHERE miner=?", other)
    reach(net, START + 2 * DAY)
    # A new process knows it too, whatever an earlier version had read.
    points.store.put("points_next_block", str(net.operator.head()))
    points = Points(START, points.chain, points.store, net.library, 0, points.transport, clock)
    clock.now = START + 2 * DAY + pt.LATE_SECONDS
    points.settle_days()
    days = {(r["day"], r["miner"]): (r["passed"], r["points"]) for r in points.store.rows("SELECT * FROM point_days")}
    assert days == {(0, MINER): (2, PER_MINER), (1, MINER): (1, 0), (1, other): (1, PER_MINER // 2)}
    assert [t["dayLost"] for t in points.tasks(MINER, 2**62, 5)] == ["The miner asked to unstake on this day", None, None]


def test_a_miner_whose_stake_belongs_to_another_wallet(net, monkeypatch):
    monkeypatch.setattr(pt, "ROUNDS", 2)
    owner = net.open_account()
    miner = net.miner(OWNER_WALLET=nf.OWNER)
    account = miner.chain.address
    points, clock = programme(net, miner)
    play(points, clock)
    assert points.overview()["miners"] == [{"miner": account, "points": "50000", "passed": 2}]
    # The coins go to the wallets of people: an account exists on this chain only. All miners of one owner are one line.
    points.store.run("INSERT INTO point_days VALUES (0,?,1,7000)", nf.OWNER.lower())
    points.store.run("INSERT INTO point_days VALUES (0,?,1,3000)", MINER)
    assert {b["address"]: int(b["amount"]) for b in points.payout()["balances"]} == {nf.OWNER: 50007 * E18, Account.from_key(MINER_KEY).address: 3 * E18}
    # Replies signed with a key that the owner has replaced count no more.
    net.as_owner(owner, account, "setOperator", Account.from_key(nf.NEXT_KEY).address)
    clock.now = points.round_time(1, 0)
    points.run_rounds()
    assert points.tasks(account, 2**62, 1)[0]["reason"] == "The reply is incomplete or not signed by the miner"
    miner.chain.account = Account.from_key(nf.NEXT_KEY)
    clock.now = points.round_time(1, 1)
    points.run_rounds()
    points.run_checks()
    assert points.tasks(account, 2**62, 1)[0]["outcome"] == "pass"


def test_replies_that_do_not_count(net, monkeypatch):
    miner = net.miner()

    def signed(answer, body):
        return {**body, "answer": answer, "signature": p.sign(pt.answer_message(31337, MINER, body["id"], answer), MINER_KEY)}

    def cut(_, body):  # the right model, but it did only a part of the work
        backend = miner.models[0].backend
        g = backend.generate(backend.encode_chat(asked[body["id"]]["messages"]), max_tokens=3, temperature=0, seed=0)
        return signed({"content": g.content, "finishReason": "stop", "tokens": g.tokens, "fingerprints": base64.b64encode(g.fingerprints).decode()}, body)

    def ended(_, body):  # nine tokens of work and an end that the model did not choose
        backend = miner.models[0].backend
        prompt = backend.encode_chat(asked[body["id"]]["messages"])
        tokens = [*backend.generate(prompt, max_tokens=12, temperature=0, seed=0).tokens, next(iter(backend.stops))]
        pre = backend.prefill(prompt, tokens)
        return signed({"content": backend.decode(tokens), "finishReason": "stop", "tokens": tokens, "fingerprints": base64.b64encode(build_fingerprints(pre.hidden)).decode()}, body)

    def chosen(_, body):  # the right model reads a text that something else has written
        backend = miner.models[0].backend
        tokens = backend.encode_chat([{"role": "user", "content": "a sentence of our own"}])[:9]
        pre = backend.prefill(backend.encode_chat(asked[body["id"]]["messages"]), tokens)
        return signed({"content": backend.decode(tokens), "finishReason": "stop", "tokens": tokens, "fingerprints": base64.b64encode(build_fingerprints(pre.hidden)).decode()}, body)

    asked = {}
    changes = {
        "unsigned": (lambda _, b: {**b, "answer": {**b["answer"], "content": "x"}}, "missed"),
        "empty": (lambda _, b: signed({**b["answer"], "tokens": []}, b), "missed"),
        "no object": (lambda _, b: [], "missed"),
        "tokens left out": (lambda _, b: signed({**b["answer"], "tokens": b["answer"]["tokens"][:-1]}, b), "unclear"),
        "cut short": (cut, "unclear"),
        "ended early": (ended, "unclear"),
        "another text": (chosen, "unclear"),
        "other tokens": (lambda _, b: signed({**b["answer"], "tokens": [10**9]}, b), "fail"),
    }
    for i, (name, (change, outcome)) in enumerate(changes.items()):
        points, clock = programme(net, miner, change)
        make = points._task
        points._task = lambda *a: (lambda t: asked.update({t["id"]: t["request"]}) or t)(make(*a))  # noqa: B023
        clock.now = points.round_time(0, i)
        points.run_rounds()
        points.run_checks()
        assert [t["outcome"] for t in points.tasks(None, 2**62, 5)] == [outcome], name


def test_only_miners_with_their_stake_are_asked(net):
    miner = net.miner()
    points, clock = programme(net, miner)
    points.scan()
    assert points._registered() == [MINER] and points._offer(MINER)[1] == [miner.model.model_hash]
    points.library = type("L", (), {"hashes": []})()
    assert points._offer(MINER) is None
    points.library = net.library
    miner.chain.send("MinerRegistry", "requestUnstake")
    assert points._offer(MINER) is None
    clock.now = points.round_time(0, 0)
    points.run_rounds()
    assert points.store.rows("SELECT miners FROM point_rounds") == [{"miners": 0}] and points.tasks(None, 2**62, 5) == []


def test_shares_never_exceed_the_limits():
    assert share_out({"a": 24}, 24) == {"a": PER_MINER} and share_out({"a": 12, "b": 0}, 24) == {"a": PER_MINER // 2} and share_out({"a": 12}, 12) == {"a": PER_MINER}
    for n in (1, 7, 19, 20, 21, 333, 5000):
        s = share_out({str(i): 1 + i % 24 for i in range(n)}, 24)
        assert sum(s.values()) <= DAILY and max(s.values()) <= PER_MINER
    assert pt.DAYS * DAILY == 30_000_000_000
    assert [text(x) for x in (0, 500_000, 1_500, 20_833, 7)] == ["0", "500", "1.5", "20.833", "0.007"]


def test_rounds_come_at_moments_of_their_own(net):
    points, _ = programme(net, net.miner())
    times = [points.round_time(0, r) - START - r * 3600 for r in range(24)]
    assert all(0 <= t < 3000 for t in times) and len(set(times)) > 20
    seeds = {points._secret("task", 0, 0, m) for m in ("a", "b")}
    assert len(seeds) == 2


def test_a_missed_round_and_a_restart(net):
    points, clock = programme(net, net.miner())
    clock.now = points.round_time(0, 0) + pt.LATE_SECONDS + 1
    points.run_rounds()
    assert "not running" in points.store.rows("SELECT note FROM point_rounds")[0]["note"]
    with pytest.raises(ValueError, match="cannot change"):
        Points(START + DAY, points.chain, points.store, net.library, 0)
    points._task(0, 1, MINER, [net.library.hashes[0]], clock.now)
    Points(START, points.chain, points.store, net.library, 0)
    assert points.tasks(None, 2**62, 5)[0]["outcome"] == "void"


def test_addresses_inside_the_server_are_refused():
    for url in ("http://example.com", "https://127.0.0.1/x", "https://localhost", "https://10.0.0.3", "https://[::1]", "https://169.254.1.1", "ftp://x", "https://"):
        assert not public_address(url, False), url
    assert public_address("https://1.1.1.1", False) and public_address("http://127.0.0.1:9", True)


def test_questions():
    kinds, seen = set(), set()
    for i in range(400):
        q = question(i.to_bytes(32, "big"))
        assert q == question(i.to_bytes(32, "big")) and q.answer
        kinds.add(q.kind)
        seen.add(q.text)
        if q.text.startswith("What does this Python"):
            out = []
            exec(q.text.split("\n\n")[1], {"print": lambda v: out.append(v), "range": range})  # noqa: S102 - our own text
            assert str(out[0]) == q.answer
        if "queue" in q.text:
            assert q.answer in q.text
        if "boxes" in q.text:
            assert int(q.answer) > 0
    assert kinds == {"evaluation", "benchmark"} and len(seen) > 380
    assert is_right("So ...\nAnswer: 1,204.", "1204") and is_right("answer: **Oslo**", "Oslo") and is_right("Answer: 3\nAnswer: <4>", "4")
    assert not is_right("Answer: 12", "1") and not is_right("4", "4") and not is_right("Answer:", "4")


def test_http(tmp_path, library):
    from test_app import Quiet

    env = {
        "CHAIN_ID": "31337", "RPC_URL": "http://127.0.0.1:1", "EVIDENCE_URL": "http://e.test", "AUDITOR_KEY": nf.OTHER_KEY,
        "DEPLOYMENTS_JSON": nf.deployment_json(), "DATA_DIR": str(tmp_path),
    }
    off = TestClient(build_app(load_settings(env), start=False, chain=Quiet(), library=library))
    assert [off.get(x).status_code for x in ("/points", "/points/list", "/points/tasks")] == [404] * 3
    app = build_app(load_settings({**env, "POINTS_START": "2027-01-15"}), start=False, chain=Quiet(), library=library)
    on = TestClient(app)
    assert on.get("/points").json()["start"] == 1799971200 and on.get("/points").json()["mostPerMinerAndDay"] == "50000"
    assert on.get("/points/list").json()["balances"] == [] and on.get("/points/tasks").json() == {"items": [], "nextCursor": None}
    assert on.get("/points/tasks", params={"miner": "x"}).status_code == 422
    assert json.dumps(on.get("/points").json()).count(nf.OTHER_KEY[2:]) == 0
    assert time.gmtime(1799971200)[:6] == (2027, 1, 15, 0, 0, 0)


def test_a_reply_sent_byte_by_byte_holds_nobody_up(net, monkeypatch):
    import socket
    import threading

    monkeypatch.setattr(pt, "REPLY_SECONDS", 1)
    server = socket.create_server(("127.0.0.1", 0))

    def drip():
        c, _ = server.accept()
        try:
            for x in b"HTTP/1.1 200 OK\r\nx: " + b"a" * 100:
                c.sendall(bytes([x]))
                time.sleep(0.2)
        except OSError:
            closed.set()

    closed = threading.Event()
    threading.Thread(target=drip, daemon=True).start()
    points, clock = programme(net, net.miner())
    points.transport, points._offer = None, lambda m: (f"http://127.0.0.1:{server.getsockname()[1]}", [net.library.hashes[0]])
    clock.now, began = points.round_time(0, 0), time.monotonic()
    points.run_rounds()
    assert time.monotonic() - began < 5 and closed.wait(3)
    assert points.tasks(None, 2**62, 5)[0]["reason"] == "No reply in time"


def test_one_unreadable_miner_is_left_out_and_an_outage_is_not(net):
    points, clock = programme(net, net.miner())
    points.store.run("INSERT INTO point_miners VALUES (?,0)", "0x" + "11" * 20)
    offer = points._offer

    def broken(m):
        if m != MINER:
            raise pt.ChainError("RPC request failed: UnicodeDecodeError")
        return offer(m)

    points._offer = broken
    clock.now = points.round_time(0, 0)
    points.chain.head, head = lambda: (_ for _ in ()).throw(pt.ChainError("down")), points.chain.head
    with pytest.raises(pt.ChainError):
        points._offers()
    points.chain.head = head
    points.run_rounds()
    assert points.store.rows("SELECT miners FROM point_rounds") == [{"miners": 1}]


def test_a_broken_text_in_an_event_stops_no_reader(net):
    miner = net.miner()
    raw = miner.chain._w3s[0]
    listing = [bytes.fromhex(miner.model.model_hash[2:]), "Zq", 1, 1]
    data = miner.chain._contracts[0]["MinerRegistry"].functions.setModel(listing).build_transaction({"from": raw.to_checksum_address(MINER)})["data"]
    assert data.count("5a71") == 1
    tx = net.rpc("eth_sendTransaction", {"from": MINER, "to": miner.chain.addresses["MinerRegistry"], "data": data.replace("5a71", "ffff"), "gas": hex(900_000)})
    net.mine(1)
    assert net.rpc("eth_getTransactionReceipt", tx)["status"] == "0x1"
    points, _ = programme(net, miner)
    points.scan()
    assert points._registered() == [MINER]
    assert points._offers() == {}


def test_the_list_is_final_only_after_the_disputes(net):
    points, clock = programme(net, net.miner())
    points.finished = lambda: pt.DAYS
    clock.now = START + pt.DAYS * DAY + 3600
    assert not points.payout()["final"]
    clock.now = START + pt.DAYS * DAY + pt.FINAL_AFTER
    assert points.payout()["final"]
