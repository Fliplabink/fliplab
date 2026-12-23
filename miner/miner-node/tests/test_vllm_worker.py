"""The bookkeeping of vllm_worker.py with a stand-in for vLLM's model runner."""

from types import SimpleNamespace

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from infer_miner.fingerprint import build_fingerprints  # noqa: E402
from infer_miner.fingerprint.core import encode_fingerprints  # noqa: E402
from infer_miner.models.vllm_worker import FingerprintExtension  # noqa: E402

WIDTH = 160


class Runner:
    def __init__(self):
        self.execute_model_state = None
        self.buffer = torch.zeros(400, WIDTH, dtype=torch.bfloat16)  # reused by every step, like the output of a CUDA graph

    def sample_tokens(self, _grammar):
        self.execute_model_state = None
        self.buffer.fill_(float("nan"))
        return "output"


def row(name: str, position: int, version: int = 0):
    seed = hash((name, position, version)) % 2**31
    return torch.from_numpy(np.random.default_rng(seed).normal(size=WIDTH).astype(np.float32)).to(torch.bfloat16)


def worker():
    class Worker(FingerprintExtension):
        model_runner = Runner()

    w = Worker()
    w.infer_install()
    return w


def step(w, *parts, version=0):
    """parts: (request, tokens computed before, tokens in this step)"""
    runner, i = w.model_runner, 0
    for name, computed, count in parts:
        for position in range(computed, computed + count):
            runner.buffer[i] = row(name, position, version)
            i += 1
    batch = SimpleNamespace(req_ids=[f"{n}-abcd1234" for n, _, _ in parts], num_scheduled_tokens=np.array([c for _, _, c in parts]), num_computed_tokens_np=np.array([c for _, c, _ in parts]))
    runner.execute_model_state = SimpleNamespace(input_batch=batch, hidden_states=runner.buffer[:i])
    assert runner.sample_tokens(None) == "output"


def expected(name, prompt, tokens):
    return build_fingerprints(torch.stack([row(name, prompt - 1 + i) for i in range(tokens)]).view(torch.uint16).numpy())


def test_turns_that_run_together_keep_their_own_rows():
    w = worker()
    w.infer_begin("a", 5)
    w.infer_begin("b", 9)
    step(w, ("a", 0, 5), ("other", 0, 3), ("b", 0, 4))  # the prompt of b comes in two parts
    step(w, ("a", 5, 1), ("b", 4, 5))
    for i in range(1, 40):
        step(w, ("b", 8 + i, 1), ("other", 2 + i, 1), ("a", 5 + i, 1))
    assert encode_fingerprints(w.infer_finish("a", 35)) == expected("a", 5, 35)  # steps past the end are ignored
    data, width = w.infer_finish_hidden("b", 40)
    assert np.frombuffer(data, np.uint16).reshape(-1, width).tolist() == torch.stack([row("b", 8 + i) for i in range(40)]).view(torch.uint16).tolist()
    assert not w._infer_turns


def test_a_recomputed_position_replaces_the_first_one():
    w = worker()
    w.infer_begin("a", 3)
    step(w, ("a", 0, 3), version=1)
    step(w, ("a", 3, 1), version=1)
    step(w, ("a", 0, 4))  # preempted, then computed again in one go
    assert encode_fingerprints(w.infer_finish("a", 2)) == expected("a", 3, 2)


def test_missing_rows_are_an_error_and_a_dropped_turn_leaves_nothing():
    w = worker()
    w.infer_begin("a", 3)
    step(w, ("a", 0, 3))
    with pytest.raises(RuntimeError, match="no hidden state for 1 of 2"):
        w.infer_finish("a", 2)
    w.infer_begin("b", 3)
    w.infer_drop("b")
    step(w, ("b", 0, 3))
    assert not w._infer_turns
