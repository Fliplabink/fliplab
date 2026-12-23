"""The packaged GPU test (miner/gpu-test): the built files and the background runner, without a GPU, vLLM or downloads."""

import ast
import json
import subprocess
import sys
import time
from pathlib import Path

import pytest

GPU_TEST = Path(__file__).resolve().parents[2] / "gpu-test"
sys.path.insert(0, str(GPU_TEST))

import build  # noqa: E402
import runner  # noqa: E402


def test_both_files_hold_the_same_sources(tmp_path):
    notebook, script = build.build("x")
    cells = json.loads(notebook)["cells"]
    assert [c["cell_type"] for c in cells] == ["code", "markdown"]
    code = "".join(cells[0]["source"])
    ast.parse(code, feature_version=(3, 8))
    assert len(notebook) < 1_000_000
    # Unpack the script without starting anything.
    unpack = script.split('"$python" "$sources/gpu-test/runner.py" start')[0]
    subprocess.run(["bash"], input=unpack, text=True, cwd=tmp_path, check=True)
    root = next((tmp_path / "gpu-test-files").iterdir())
    files = build.sources()
    assert {str(p.relative_to(root)): p.read_text() for p in root.rglob("*") if p.is_file()} == files
    assert "miner-node/src/infer_miner/calibrate.py" in files and "sdk-py/src/infer_sdk/encoding.py" in files


def test_the_kernel_side_runs_on_old_python():
    for name in ("runner.py", "panel.py"):
        ast.parse((GPU_TEST / name).read_text(), feature_version=(3, 8))


@pytest.fixture
def rehearsal(monkeypatch):
    """Everything up to the installation works, then the test's own Python fails."""
    monkeypatch.setenv("GPU_TEST_REHEARSAL", json.dumps({"python": "/bin/false", "models": []}))


def finish(folder):
    for _ in range(200):
        if runner.status(folder)["finished"]:
            return runner.status(folder)
        time.sleep(0.05)
    raise AssertionError(runner.status(folder))


def test_a_failure_still_gives_a_result_and_never_a_second_run(tmp_path, rehearsal):
    assert runner.start(tmp_path) == "started"
    s = finish(tmp_path)
    assert s["headline"] == "FAILED" and any("PROBLEM in step 2 (install)" in line for line in s["lines"])
    result = (tmp_path / "result.json").read_text()
    steps = json.loads(result)["steps"]
    assert steps["machine"]["ok"] and "skipped" in steps["small"] and "skipped" in steps["large"]
    assert runner.start(tmp_path) == "finished"
    assert (tmp_path / "result.json").read_text() == result


def test_a_running_test_is_found_and_an_interrupted_one_continues(tmp_path, rehearsal):
    runner.write_json(tmp_path / "state.json", {"steps": {"machine": {"ok": True, "seconds": 1}}, "starts": 1})
    lock = runner.take_lock(tmp_path)
    assert runner.start(tmp_path) == "running"
    assert runner.status(tmp_path)["headline"].startswith("Step 2 of 6: installing software (about ")
    lock.close()
    assert "Stopped before the end" in runner.status(tmp_path)["headline"]
    assert runner.start(tmp_path) == "started"
    finish(tmp_path)
    state = json.loads((tmp_path / "state.json").read_text())
    assert state["starts"] == 2 and state["steps"]["machine"]["seconds"] == 1


def test_an_old_driver_stops_the_test_at_once(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "gpus", lambda: [{"name": "RTX", "memoryMiB": 24576, "usedMiB": 1, "driver": "570.86"}])
    (tmp_path / "logs").mkdir()
    runner.Test(tmp_path).work()
    result = json.loads((tmp_path / "result.json").read_text())
    assert not result["passed"] and "CUDA 13.0" in result["steps"]["machine"]["problem"] and "skipped" in result["steps"]["install"]


def test_errors_are_picked_out_of_a_log():
    log = "PROGRESS: x\n(EngineCore pid=7) ERROR 12-22 16:50:26 [core.py:1] torch.OutOfMemoryError: CUDA out of memory.\nharmless\n"
    assert runner.key_lines(log) == ["torch.OutOfMemoryError: CUDA out of memory."]


def test_a_failure_of_the_compiled_mode_is_tried_again_in_the_plain_mode(tmp_path):
    (tmp_path / "logs").mkdir()
    test = runner.Test(tmp_path)
    seen = []
    worst = {"exponentPlusSignMismatches": {"max": 9}, "mantissaMean": {"max": 3.1}, "mantissaMedian": {"max": 2.0}}

    def measured(key, *command, eager):
        seen.append((key, eager))
        if not eager:
            raise runner.Problem("the command ended with code 1")
        return {"complete": True, "sameMachine": worst}

    test.measured = measured
    assert test.model(0, "small")["complete"]
    assert test.model(1, "large")["complete"]  # does not lose time with the mode that failed
    assert seen == [("small", False), ("small", True), ("large", True)]
    worst["mantissaMean"]["max"] = 11.0
    with pytest.raises(runner.Problem, match="do not match a second run"):
        test.model(1, "large")
