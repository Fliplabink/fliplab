from __future__ import annotations

import json
from functools import partial

import pytest

from infer_miner import calibrate as module
from infer_miner.calibrate import calibrate
from infer_miner.cli import main
from infer_miner.models.registry import builtin_path, load_backend, runtime_options


@pytest.fixture
def loads(monkeypatch):
    """Loads the demo models like a GPU engine that needs the whole card: a second one fails while the first is open."""
    monkeypatch.setattr(module, "PROMPTS", module.PROMPTS[:4])
    log: list[str] = []
    active: set[str] = set()

    def load(model_id: str):
        assert not active, f"{model_id} loaded while {active} is still open"
        backend = load_backend(builtin_path(model_id), "reference")
        active.add(model_id)
        log.append(f"open {model_id}")

        def close():
            active.discard(model_id)
            log.append(f"close {model_id}")

        backend.close = close
        return backend

    return load, log, active


def test_one_engine_at_a_time(loads):
    load, log, active = loads
    a, b = partial(load, "infer-ref-a"), partial(load, "infer-ref-b")
    r = calibrate("infer-ref-a", "0x00", a, {"same engine": None, "new engine": a}, {"infer-ref-b": b}, 40)
    assert log == ["open infer-ref-a", "close infer-ref-a"] * 2 + ["open infer-ref-b", "close infer-ref-b"]
    assert not active
    assert set(r["honest"]) == {"same engine", "new engine"} and r["runtime"] == "reference"
    accepted, total = map(int, r["honestChunksAccepted"].split("/"))
    assert accepted == total > 0
    rejected, others = map(int, r["otherModels"]["infer-ref-b"]["chunksRejected"].split("/"))
    assert rejected == others > 0
    json.dumps(r)


def test_an_engine_is_closed_when_the_work_fails(loads, monkeypatch):
    load, log, active = loads
    monkeypatch.setattr(module, "compare_turns", lambda *_: 1 / 0)
    with pytest.raises(ZeroDivisionError):
        calibrate("infer-ref-a", "0x00", partial(load, "infer-ref-a"), {"same engine": None}, {}, 33)
    assert not active and log[-1] == "close infer-ref-a"


def test_loaded_models_stay_open(loads):
    load, log, _ = loads
    backend = load("infer-ref-a")
    calibrate("infer-ref-a", "0x00", backend, {"same": backend}, {}, 33)
    assert log == ["open infer-ref-a"]


def test_command(capsys, monkeypatch, tmp_path):
    monkeypatch.setattr(module, "PROMPTS", module.PROMPTS[:3])
    out = tmp_path / "m.json"
    assert main(["calibrate", "infer-ref-a", "--against", "infer-ref-b", "--max-tokens", "33", "--out", str(out)]) == 0
    assert "tolerance" in json.loads(out.read_text())["fingerprints"]["infer-ref-a"]


def test_options_reach_the_runtime_that_understands_them():
    assert runtime_options("vllm", {"max_model_len": 4096}) == {"engine_options": {"max_model_len": 4096}}
    assert runtime_options("transformers", {"device": "cpu"}) == {"device": "cpu"}
    assert runtime_options("reference", {"device": "cpu"}) == runtime_options("vllm", {}) == {}
