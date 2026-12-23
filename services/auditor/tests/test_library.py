"""Models the auditor fetches itself: work that arrives early waits, and an unused model leaves the memory."""

import shutil

import pytest
from infer_miner.fingerprint import ChunkResult, Tolerance, TurnResult
from infer_miner.models.hashing import model_hash
from infer_miner.models.registry import builtin_path

from infer_auditor import checker
from infer_auditor.checker import ModelLibrary, ModelNotReady


class Loaded:
    closed = 0

    def close(self):
        Loaded.closed += 1


@pytest.fixture
def real(monkeypatch, tmp_path):
    """A model of the list that is not built in."""
    source = tmp_path / "source"
    shutil.copytree(builtin_path("infer-ref-a"), source)
    config = source / "config.json"
    config.write_text(config.read_text() + "\n")
    h = model_hash(source)
    monkeypatch.setattr(checker, "sources", lambda: {"real": {"modelId": "real", "modelHash": h}, "unmeasured": {"modelId": "unmeasured", "modelHash": "0x11"}})
    monkeypatch.setattr(checker, "known_models", lambda: {h: object()})
    monkeypatch.setattr(checker, "load_backend", lambda path, runtime: Loaded())
    return source, h


def test_waits_for_its_copy_then_loads_and_releases_it(real, monkeypatch, tmp_path):
    source, h = real
    library = ModelLibrary(tmp_path / "models", "transformers", idle_seconds=0)
    assert library.get(h) is None  # nothing is expected: the auditor simply has no copy
    library.expect_known_models()
    assert library.expected == [h]
    with pytest.raises(ModelNotReady, match="real"):
        library.get(h)
    monkeypatch.setattr(checker, "download", lambda name, to, say: shutil.copytree(source, to / name))
    library.fetch_expected()
    assert library.expected == [] and h in library.hashes
    first, runtime = library.get(h)
    assert runtime == "transformers" and library.get(h)[0] is first
    library.release_idle()
    assert Loaded.closed == 1 and library.get(h)[0] is not first
    again = ModelLibrary(tmp_path / "models", "transformers")
    again.expect_known_models()
    assert again.expected == []  # found on the disk


def test_a_wrong_copy_is_an_error_and_stays_expected(real, monkeypatch, tmp_path):
    _, h = real
    library = ModelLibrary(tmp_path / "models", "transformers")
    library.expect_known_models()
    monkeypatch.setattr(checker, "download", lambda name, to, say: shutil.copytree(builtin_path("infer-ref-b"), to / name))
    with pytest.raises(RuntimeError, match="does not have the hash"):
        library.fetch_expected()
    assert library.expected == [h]


@pytest.mark.parametrize("runtime, means, outcome", [
    ("transformers", [2.0, 3.8, 2.0, 2.0], "inconclusive"),  # one chunk slightly high
    ("transformers", [3.8], "inconclusive"),
    ("transformers", [3.8, 2.0, 3.9, 2.0], "fail"),
    ("transformers", [2.0, 2.0, 2.0, 7.5], "fail"),  # one chunk far away
    ("transformers", [], "fail"),  # malformed proofs
    ("reference", [2.0, 3.8, 2.0, 2.0], "fail"),
])
def test_a_slightly_high_chunk_does_not_cost_a_stake(runtime, means, outcome):
    chunks = [ChunkResult(3, m, 1.0, 0) for m in means]
    assert checker.outside(TurnResult(False, chunks, ""), Tolerance(16, 3.6, 4.0), runtime) == outcome
