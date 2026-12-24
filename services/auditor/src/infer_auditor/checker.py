"""Checks one recorded turn. Answers pass, fail or inconclusive; inconclusive is never turned into a verdict."""

from __future__ import annotations

import base64
import gc
import logging
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import httpx
from infer_miner import protocol as p
from infer_miner.chain import Proof
from infer_miner.fingerprint import Tolerance, TurnResult, check_turn
from infer_miner.models.base import Backend, ContextOverflow
from infer_miner.models.download import download, sources
from infer_miner.models.hashing import model_hash
from infer_miner.models.registry import BUILTIN, builtin_path, known_models, load_backend

log = logging.getLogger("infer.auditor.checker")

Outcome = Literal["pass", "fail", "inconclusive"]
MAX_REASON = 300


@dataclass(frozen=True)
class Finding:
    outcome: Outcome
    reason: str
    detail: dict[str, Any]


def finding(outcome: Outcome, reason: str, **detail: Any) -> Finding:
    raw = reason.encode("utf-8", "replace")
    reason = raw.decode()
    if len(raw) > MAX_REASON:
        reason = raw[: MAX_REASON - 3].decode("utf-8", "ignore") + "..."
    return Finding(outcome, reason, detail)


class EvidenceMissing(Exception):
    """The store answered, and does not have content with this hash."""


class EvidenceUnreachable(Exception):
    """No usable answer. Says nothing about the miner."""


def fetch_evidence(http: httpx.Client, base_url: str, evidence_hash: str, max_bytes: int) -> bytes:
    try:
        with http.stream("GET", f"{base_url}/evidence/{evidence_hash[2:]}") as r:
            if r.status_code == 404:
                raise EvidenceMissing("the evidence store has no bundle with the recorded hash")
            if r.status_code != 200:
                raise EvidenceUnreachable(f"the evidence store answered {r.status_code}")
            data = bytearray()
            for block in r.iter_bytes():
                data += block
                if len(data) > max_bytes:
                    raise EvidenceUnreachable(f"the bundle is larger than {max_bytes} bytes")
    except httpx.HTTPError as e:
        raise EvidenceUnreachable(f"the evidence store did not answer ({type(e).__name__})") from None
    if p.sha256_hex(bytes(data)) != evidence_hash:
        raise EvidenceMissing("the evidence store served content with another hash")
    return bytes(data)


class ModelNotReady(Exception):
    """The auditor is still fetching its copy of the model. Says nothing about the miner."""


class ModelLibrary:
    """Reference copies of models, found by the hash of their files. One large model is kept in memory at a time, and only
    while it is used."""

    def __init__(self, models_dir: Path | None, runtime: str, cache_file: Path | None = None, idle_seconds: float = 600):
        self._runtime, self._dir, self._cache, self._idle = runtime, models_dir, cache_file, idle_seconds
        self._last_use = 0.0
        self._expected: dict[str, str] = {}  # models that are being fetched: hash -> name
        self._paths: dict[str, tuple[Path, str]] = {}
        for name in BUILTIN:
            self._paths[model_hash(builtin_path(name))] = (builtin_path(name), "reference")
        if models_dir:
            Path(models_dir).mkdir(parents=True, exist_ok=True)
            for d in sorted(x for x in Path(models_dir).iterdir() if x.is_dir()):
                self._add(d)
        self._loaded: dict[str, Backend] = {}
        self._lock = threading.Lock()

    def _add(self, folder: Path) -> None:
        try:
            self._paths[model_hash(folder, self._cache)] = (folder, self._runtime)
        except FileNotFoundError as e:
            log.warning("skipped %s", e)

    def expect_known_models(self) -> None:
        """Marks every model of the network that has a tolerance and no copy here. `fetch_expected` gets them."""
        for m in sources().values():
            if m["modelHash"] in known_models() and m["modelHash"] not in self._paths:
                self._expected[m["modelHash"]] = m["modelId"]

    def fetch_expected(self) -> None:
        for h, name in list(self._expected.items()):
            self._add(download(name, self._dir, log.info))
            if h not in self._paths:
                raise RuntimeError(f"the copy of {name} does not have the hash of the model list")
            del self._expected[h]
            log.info("%s is ready", name)

    def release_idle(self) -> None:
        """Gives the memory of a large model back when nothing was checked for a while."""
        with self._lock:
            if time.monotonic() - self._last_use < self._idle:
                return
            for h in [k for k in self._loaded if self._paths[k][1] != "reference"]:
                self._loaded.pop(h).close()
                gc.collect()

    @property
    def expected(self) -> list[str]:
        return sorted(self._expected)

    @property
    def hashes(self) -> list[str]:
        return sorted(self._paths)

    def get(self, h: str) -> tuple[Backend, str] | None:
        with self._lock:
            if h not in self._paths:
                if h in self._expected:
                    raise ModelNotReady(f"The auditor's copy of {self._expected[h]} is still being fetched")
                return None
            path, runtime = self._paths[h]
            self._last_use = time.monotonic()
            if h not in self._loaded:
                for other in [k for k in self._loaded if self._paths[k][1] != "reference" and runtime != "reference"]:
                    self._loaded.pop(other).close()
                self._loaded[h] = load_backend(path, runtime)
            return self._loaded[h], runtime


def check_record(data: bytes, proof: Proof, work_id: str, claimed_model: str) -> tuple[p.EvidenceReport, Finding | None]:
    """The bundle has the committed hash. It must also reproduce every other number the miner put on-chain."""
    report = p.verify_evidence(data, result=proof.result, work_id=work_id, model_hash=claimed_model, miner=proof.miner, agent=proof.agent)
    if not report.ok:
        return report, finding("fail", f"Evidence contradicts the recorded result: {'; '.join(report.problems[:3])}", problems=report.problems)
    known = known_models().get(claimed_model)
    if known and p.estimate_flops(known.parameters, proof.result.input_tokens, proof.result.output_tokens) != proof.result.flops_used:
        return report, finding("fail", "The recorded compute does not follow from the token counts and the model size")
    return report, None


def outside(result: TurnResult, tolerance: Tolerance, runtime: str) -> Outcome:
    """What a turn outside the tolerance means. A "fail" can cost a miner its stake, and the miner's GPU rounds differently
    from this processor. In our measurements every chunk of another model was outside. So one slightly high chunk is a matter
    for a person; most chunks, a very large error or a malformed proof is a fail. The reference runtime is exact."""
    if runtime == "reference" or not result.chunks:
        return "fail"
    bad = sum(not c.within(tolerance) for c in result.chunks)
    far = any(c.mantissa_mean > 2 * tolerance.max_mantissa_mean for c in result.chunks)
    return "fail" if far or (bad >= 2 and 2 * bad >= len(result.chunks)) else "inconclusive"


def check_recorded_turn(data: bytes, proof: Proof, work_id: str, claimed_model: str, turn_index: int, library: ModelLibrary) -> Finding:
    report, problem = check_record(data, proof, work_id, claimed_model)
    if problem:
        return problem
    return check_answer(report.bundle["turns"][turn_index], claimed_model, turn_index, library)


def check_answer(turn: dict[str, Any], claimed_model: str, turn_index: int, library: ModelLibrary) -> Finding:
    """Whether the claimed model gave this answer: a dict with request, response, promptTokens and fingerprints."""
    request, response, prompt, tokens = turn["request"], turn["response"], turn["promptTokens"], turn["response"]["tokens"]

    known = known_models().get(claimed_model)
    if known is None:
        return finding("inconclusive", "No calibrated tolerance is known for this model")
    loaded = library.get(claimed_model)
    if loaded is None:
        return finding("inconclusive", "This auditor has no copy of the claimed weights")
    backend, runtime = loaded

    # Prompt text -> tokens and tokens -> reply text. Other runtimes depend on library versions, so a difference there is
    # a reason for a person to look, not proof of fraud.
    strict: Outcome = "fail" if runtime == "reference" else "inconclusive"
    try:
        expected_prompt = backend.encode_chat(request["messages"], request.get("tools"))
    except ValueError as e:
        return finding(strict, f"Turn {turn_index}: the recorded request cannot be encoded ({e})")
    if expected_prompt != prompt:
        return finding(strict, f"Turn {turn_index}: the prompt tokens do not come from the recorded request")
    if "tool_calls" not in response and backend.decode(tokens) != response["content"]:
        return finding(strict, f"Turn {turn_index}: the reply text differs from the recorded output tokens")
    if len(tokens) > request["max_tokens"]:
        return finding(strict, f"Turn {turn_index}: more output tokens than the request allowed")

    try:
        pre = backend.prefill(prompt, tokens)
    except ContextOverflow as e:
        return finding("inconclusive", f"Turn {turn_index}: {e}")
    except ValueError as e:
        return finding(strict, f"Turn {turn_index}: the claimed model cannot have produced these tokens ({e})")
    result = check_turn(pre.hidden, base64.b64decode(turn["fingerprints"]), known.tolerance)
    detail: dict[str, Any] = {
        "chunks": [vars(c) for c in result.chunks],
        "tolerance": vars(known.tolerance),
    }
    if pre.argmax and request["temperature"] == "0":
        # Reported only. Tokens that the claimed model would not have chosen point to generation with another model.
        detail["greedyTokenAgreement"] = f"{sum(a == b for a, b in zip(pre.argmax, tokens))}/{len(tokens)}"
        detail["lastTokenGreedy"] = pre.argmax[-1] == tokens[-1]
    return finding("pass" if result.ok else outside(result, known.tolerance, runtime), f"Turn {turn_index}: {result.reason}", **detail)

