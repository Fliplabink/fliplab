import hashlib

import httpx
import pytest

from infer_miner.models import download as d

DATA = b"weights" * 1000


@pytest.fixture
def source(monkeypatch):
    f = {"name": "model.safetensors", "size": len(DATA), "sha256": hashlib.sha256(DATA).hexdigest()}
    monkeypatch.setattr(d, "sources", lambda: {"m": {"modelId": "m", "repo": "a/m", "revision": "r1", "files": [f]}})
    monkeypatch.setattr(d.time, "sleep", lambda _: None)


def client(answers, seen):
    def handle(request):
        seen.append((str(request.url), request.headers.get("range")))
        return answers(request)

    return httpx.Client(transport=httpx.MockTransport(handle))


def test_goes_on_with_a_part_and_keeps_a_good_file(tmp_path, source):
    seen = []
    c = client(lambda r: httpx.Response(206, content=DATA[int(r.headers["range"][6:-1]):]) if "range" in r.headers else httpx.Response(200, content=DATA), seen)
    (tmp_path / "m").mkdir()
    (tmp_path / "m" / "model.safetensors.part").write_bytes(DATA[:50])
    assert (d.download("m", tmp_path, client=c) / "model.safetensors").read_bytes() == DATA
    assert seen == [("https://huggingface.co/a/m/resolve/r1/model.safetensors", "bytes=50-")]
    d.download("m", tmp_path, client=c)
    assert len(seen) == 1


def test_refuses_other_content_and_unknown_names(tmp_path, source):
    with pytest.raises(RuntimeError, match="not the expected one"):
        d.download("m", tmp_path, client=client(lambda r: httpx.Response(200, content=b"x" * len(DATA)), []))
    assert not (tmp_path / "m" / "model.safetensors").exists()
    with pytest.raises(ValueError, match="not a model of this network"):
        d.download("other", tmp_path)


def test_the_real_list_names_every_file():
    for m in d.sources().values():
        assert m["modelHash"].startswith("0x") and len(m["revision"]) == 40
        assert {"config.json", "tokenizer.json", "model.safetensors"} <= {f["name"] for f in m["files"]}
        assert all(len(f["sha256"]) == 64 and f["size"] > 0 for f in m["files"])
