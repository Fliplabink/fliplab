"""JSON from other parties must never end the process, whatever it contains."""

import subprocess
import sys

import httpx
import pytest

from infer_sdk import encoding as enc
from infer_sdk.errors import InferError
from infer_sdk.http import post_json
from infer_sdk.session import post_turn

DEEP = b"[" * 100_000 + b"]" * 100_000


def nested(depth: int) -> str:
    return "[" * depth + "]" * depth


def test_depth_is_bounded():
    assert enc.loads_json(nested(enc.MAX_JSON_DEPTH))
    assert enc.loads_json('{"a":' * 60 + "1" + "}" * 60)
    for bad in (nested(enc.MAX_JSON_DEPTH + 1), DEEP, b"[" * 100_000, b'{"a":' * 100_000, b'"[" , ' + DEEP, b'"\\"' + DEEP, "[]]", "[}"):
        with pytest.raises(ValueError):
            enc.loads_json(bad)


def test_brackets_in_strings_do_not_count():
    text = '["' + "[{" * 500 + '", "a \\" ' + "[" * 500 + '", "\\\\", {"' + "]" * 90 + '": "\\ud83d\\ude00"}]'
    value = enc.loads_json(text.encode())
    assert value[0] == "[{" * 500 and value[2] == "\\" and value[3] == {"]" * 90: "\U0001f600"}
    assert enc.loads_json(" 1.5 ") == 1.5 and enc.loads_json('"\ud800"') == "\ud800"


@pytest.mark.parametrize("bad", ["[1]".encode("utf-16"), b"\xef\xbb\xbf[1]", b"\xff", b"", b"{", b'"abc', b"nul"])
def test_other_encodings_and_broken_text(bad):
    with pytest.raises(ValueError):
        enc.loads_json(bad)


def test_scan_time_does_not_grow_with_the_square_of_the_size():
    import time

    start = time.perf_counter()
    for bad in (b'"' + b'\\"' * 2_000_000, b'"' * 4_000_001, b"[" * 4_000_000, b"[]" * 2_000_000, b"[{" * 2_000_000):
        with pytest.raises(ValueError):
            enc.loads_json(bad)
    assert time.perf_counter() - start < 20


def test_import_does_not_raise_the_recursion_limit():
    code = "import sys; before = sys.getrecursionlimit(); import infer_sdk, web3; print(before == sys.getrecursionlimit())"
    r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=120)
    assert r.stdout.strip() == "True", r.stdout + r.stderr


def test_evidence_blob_is_invalid_not_fatal():
    report = enc.verify_evidence(DEEP)
    assert not report.ok and "not JSON" in report.problems[0]


def test_evidence_with_numbers_that_do_not_fit_is_invalid():
    bundle, _, _ = enc.build_evidence(
        work_id="0x" + "11" * 32, model_hash="0x" + "22" * 32, model_id="m", miner="0x" + "33" * 20, agent="0x" + "44" * 20,
        turns=[{
            "turnIndex": 0, "request": {"messages": [], "model": "m", "max_tokens": 1, "seed": 0, "temperature": "0"},
            "response": {"content": "", "finish_reason": "stop", "tokens": []}, "promptTokens": [], "fingerprints": b"",
            "inputTokens": 0, "outputTokens": 0, "cumulativeAmount": 2**256 - 1,
        }],
    )
    assert enc.verify_evidence(enc.canonical_bytes(bundle)).ok
    for amount in (str(2**256), "9" * 78):
        bundle["turns"][0]["cumulativeAmount"] = amount
        report = enc.verify_evidence(enc.canonical_bytes(bundle))
        assert not report.ok and "out of range" in report.problems[0]
    bundle["turns"][0]["cumulativeAmount"] = "0"
    bundle["turns"][0]["fingerprints"] = "\u00e9"
    assert not enc.verify_evidence(enc.canonical_bytes(bundle)).ok


@pytest.mark.parametrize("status,kind", [(200, "application/json"), (200, "text/event-stream"), (500, "application/json")])
def test_miner_answers_are_parsed_the_same_way(status, kind):
    body = b"data: " + DEEP + b"\n\n" if kind == "text/event-stream" else DEEP
    http = httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(status, content=body, headers={"content-type": kind})))
    for call in (lambda: post_turn(http, "http://m.test/x", {}), lambda: post_json(http, "http://m.test/x", {})):
        with pytest.raises(InferError):
            call()
