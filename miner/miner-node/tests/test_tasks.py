"""Prompts from the auditor of the network: who may send them, what comes back, and that customers go first."""

import base64
import threading
import time

import pytest
from conftest import MINER, OTHER_KEY, BUYER_KEY
from eth_account import Account

from infer_miner import protocol as p
from infer_miner.app import build_app
from infer_miner.engine import ApiError
from infer_miner.tasks import Interrupted, Tasks, answer_message, task_message

VERIFIER = Account.from_key(OTHER_KEY).address


@pytest.fixture
def asked(node):
    node.chain.values[("VerifierRegistry", "operatorVerifier")] = VERIFIER

    def ask(n=1, key=OTHER_KEY, seconds=60, chain=31337, miner=MINER, **changes):
        request = p.turn_request({"model": node.model.model_id, "messages": [{"role": "user", "content": "What is a miner?"}], "max_tokens": 32, "temperature": 0, **changes})
        task_id, expires = f"0x{n:064x}", int(time.time()) + seconds
        body = {"id": task_id, "request": request, "expiresAt": expires, "signature": p.sign(task_message(chain, miner, task_id, request, expires), key)}
        return node.client.post("/tasks", json=body)

    return ask


def test_answer_is_signed_and_has_fingerprints(node, asked):
    r = asked()
    assert r.status_code == 200, r.text
    a = r.json()["answer"]
    assert p.signed_by_key(answer_message(31337, MINER, r.json()["id"], a), r.json()["signature"], MINER)
    paid = node.turn(max_tokens=32, temperature=0).json()
    assert a["content"] == paid["choices"][0]["message"]["content"] and base64.b64decode(a["fingerprints"]) == base64.b64decode(paid["infer"]["fingerprints"])


def test_only_the_auditor_can_ask_and_each_task_once(node, asked):
    for wrong in ({"key": BUYER_KEY}, {"chain": 1}, {"miner": VERIFIER}, {"seconds": -5}, {"seconds": 4000}):
        assert asked(2, **wrong).status_code == 401, wrong
    assert asked(2, max_tokens=100_000).status_code == 400
    assert asked(3, model="other").status_code == 409
    assert asked(4).status_code == 200
    assert asked(4).json()["error"]["code"] == "task_repeated"
    for body in ([], {}, {"id": "0x1"}, {"id": "0x" + "00" * 32, "request": {}, "expiresAt": 1, "signature": "0x"}):
        assert node.client.post("/tasks", json=body).status_code == 400


def test_can_be_switched_off(make_node):
    assert make_node(ANSWER_TASKS="0").client.post("/tasks", json={}).json()["error"]["code"] == "no_tasks"


def test_customers_go_first(node):
    engine, model, begun = node.engine, node.models[0], threading.Event()
    request = p.turn_request({"model": model.info.model_id, "messages": [{"role": "user", "content": "Hi"}], "temperature": 0})

    class Slow:
        def generate(self, prompt, *, on_text, **_):
            begun.set()
            for _ in range(500):
                on_text("x")
                time.sleep(0.01)
            raise AssertionError("the task did not give way")

    from dataclasses import replace

    ended = []

    def task():
        try:
            engine.spare(replace(model, backend=Slow()), [1], request, Interrupted)
        except Interrupted:
            ended.append(time.monotonic())

    thread = threading.Thread(target=task)
    thread.start()
    begun.wait(5)
    assert node.turn().status_code == 200
    thread.join(5)
    assert ended
    with engine._slot(), pytest.raises(Interrupted):
        engine.spare(model, [1], request, Interrupted)
    engine.spare(model, model.backend.encode_chat(request["messages"]), request, Interrupted)  # the slot is free again
