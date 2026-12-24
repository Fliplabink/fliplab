from __future__ import annotations

import json
from pathlib import Path

from infer_miner import doctor
from infer_miner.cli import main
from infer_miner.models.registry import ModelSpec


def states(report):
    return {c["check"]: c["state"] for c in report["checks"]}


def test_a_working_machine_passes(tmp_path, monkeypatch):
    monkeypatch.setattr(doctor, "gpus", lambda: [])
    r = doctor.examine(ModelSpec.parse("infer-ref-a"), tmp_path / "not" / "there", turns=2, max_tokens=40)
    assert r["ready"], r
    s = states(r)
    assert s["fingerprints"] == "ok" and s["model files"] == "ok"
    assert s["gpu"] == "warn" and s["model"] == "warn"  # a demo model on a CPU
    assert r["work"]["outputTokens"] > 0 and r["work"]["tokensPerSecond"] > 0
    json.dumps(r)
    assert not (tmp_path / "not").exists()


def test_a_hopeless_machine_is_told_so_after_one_reply(tmp_path, monkeypatch):
    monkeypatch.setattr(doctor, "gpus", lambda: [])
    r = doctor.examine(ModelSpec.parse("infer-ref-a"), tmp_path, turns=3, max_tokens=20, min_speed=1e9)
    assert not r["ready"] and r["work"]["turns"] == 1 and states(r)["speed"] == "fail" and states(r)["fingerprints"] == "ok"


def test_missing_weights_are_a_finding_not_a_crash(tmp_path):
    r = doctor.examine(ModelSpec("x", tmp_path / "none", "transformers"), tmp_path)
    assert not r["ready"] and states(r)["model run"] == "fail"


def test_vllm_without_a_gpu_is_not_ready(tmp_path, monkeypatch):
    monkeypatch.setattr(doctor, "gpus", lambda: [])
    r = doctor.examine(ModelSpec("x", tmp_path, "vllm"), tmp_path)
    assert states(r)["gpu"] == "fail" and not r["ready"]


def test_reads_nvidia_smi(monkeypatch):
    out = "NVIDIA GeForce RTX 4090, 24564, 312, 570.86\nbroken line\n"
    monkeypatch.setattr(doctor.shutil, "which", lambda _: "/usr/bin/nvidia-smi")
    monkeypatch.setattr(doctor.subprocess, "run", lambda *a, **k: type("R", (), {"returncode": 0, "stdout": out})())
    assert doctor.gpus() == [{"name": "NVIDIA GeForce RTX 4090", "memoryMiB": 24564, "usedMiB": 312, "driver": "570.86"}]


def test_command(capsys, tmp_path):
    assert main(["doctor", "infer-ref-a", "--turns", "1", "--max-tokens", "33", "--data-dir", str(Path(tmp_path))]) == 0
    assert "This machine can do the work." in capsys.readouterr().out
