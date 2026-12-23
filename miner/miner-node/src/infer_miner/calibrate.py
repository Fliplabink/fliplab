"""Measures fingerprint errors for one model on this machine and derives a tolerance from them (docs/proofs.md)."""

from __future__ import annotations

import json
import math
import os
import platform
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

import numpy as np

from .fingerprint import TOPK, ChunkResult, Tolerance, chunk_count, compare_chunk, split_chunks
from .fingerprint.core import DECODE_BATCH, NO_MATCH
from .models.base import Backend

PROMPTS = (
    "Hello, who are you?", "Explain how a payment channel works.", "Write a short poem about winter.", "What is a transformer?",
    "Give me three tips for better sleep.", "Write a Python function that adds two numbers.", "What is the capital of Japan?",
    "Tell me a short story about a robot.", "Why is the sky blue?", "How do I sort a list in Python?", "What happens if a miner cheats?",
    "Explain gravity to a child.", "What is a hash function?", "How do disputes work?", "Describe the water cycle.", "What is recursion?",
    "List the planets of the solar system.", "How do I make tea?", "What is a digital signature?", "Summarize the idea of inference.",
)


def sample_turns(backend: Backend, max_tokens: int, temperature: float) -> list[tuple[list[int], Any]]:
    out = []
    for i, text in enumerate(PROMPTS):
        prompt = backend.encode_chat([{"role": "user", "content": text}])
        out.append((prompt, backend.generate(prompt, max_tokens=max_tokens, temperature=temperature, seed=i)))
    return out


def compare_turns(turns, checker: Backend) -> tuple[list[ChunkResult], float]:
    chunks, same, total = [], 0, 0
    for prompt, g in turns:
        pre = checker.prefill(prompt, g.tokens)
        for i, proof in enumerate(split_chunks(g.fingerprints)):
            chunks.append(ChunkResult(*compare_chunk(pre.hidden[i * DECODE_BATCH : (i + 1) * DECODE_BATCH], proof)))
        same += sum(a == b for a, b in zip(pre.argmax, g.tokens))
        total += len(pre.argmax)
    return chunks, same / total if total else math.nan


def stats(chunks: list[ChunkResult]) -> dict[str, Any]:
    def series(values: list[float]) -> dict[str, Any]:
        finite = [v for v in values if v < NO_MATCH]
        return {"min": round(min(finite), 4), "mean": round(float(np.mean(finite)), 4), "max": round(max(finite), 4)} if finite else {"min": None, "mean": None, "max": None}

    return {
        "chunks": len(chunks), "exponentPlusSignMismatches": series([c.exp_mismatches + c.sign_mismatches for c in chunks]),
        "mantissaMean": series([c.mantissa_mean for c in chunks]), "mantissaMedian": series([c.mantissa_median for c in chunks]),
    }


def derive_tolerance(honest: list[ChunkResult], other: list[ChunkResult]) -> Tolerance:
    """A quarter of the way from the worst honest chunk to the best chunk of another model, metric by metric."""

    def between(a: float, b: float) -> float:
        return a + max(0.0, b - a) / 4

    exp = between(max(c.exp_mismatches + c.sign_mismatches for c in honest), min(c.exp_mismatches + c.sign_mismatches for c in other))
    comparable = [c for c in other if c.mantissa_mean < NO_MATCH]
    mean = between(max(c.mantissa_mean for c in honest), min(c.mantissa_mean for c in comparable))
    median = between(max(c.mantissa_median for c in honest), min(c.mantissa_median for c in comparable))
    return Tolerance(int(exp), round(mean, 2), round(median, 2))


#: A loaded model, or a function that loads one. A model that a function loaded is closed as soon as it has done its part.
Source = Backend | Callable[[], Backend]


@contextmanager
def opened(source: Source) -> Iterator[Backend]:
    if isinstance(source, Backend):
        yield source
        return
    backend = source()
    try:
        yield backend
    finally:
        backend.close()


def calibrate(model_id: str, model_hash: str, model: Source, checkers: dict[str, Source | None], others: dict[str, Source], max_tokens: int = 96) -> dict[str, Any]:
    """checkers: honest re-runs (same weights); None is the model that served the turns, still loaded. others: models that must
    be told apart. Models given as functions are loaded one at a time, because one engine can fill the whole GPU."""
    started = time.time()
    honest_all: list[ChunkResult] = []
    honest: dict[str, Any] = {}

    def check(name: str, checker: Backend) -> None:
        chunks, _ = compare_turns(turns, checker)
        honest_all.extend(chunks)
        honest[name] = stats(chunks)

    with opened(model) as backend:
        runtime = backend.name
        turns = sample_turns(backend, max_tokens, 0.7)
        for name, source in checkers.items():
            if source is None:
                check(name, backend)
    for name, source in checkers.items():
        if source is not None:
            with opened(source) as checker:
                check(name, checker)
    report: dict[str, Any] = {
        "modelId": model_id, "modelHash": model_hash, "runtime": runtime, "measuredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "machine": f"{platform.machine()}, {os.cpu_count()} CPUs, numpy {np.__version__}", "prompts": len(turns), "outputTokens": sum(len(g.tokens) for _, g in turns),
        "chunkTopK": TOPK, "chunkTokens": DECODE_BATCH, "honest": honest, "otherModels": {},
    }
    assert all(len(g.fingerprints) == 258 * chunk_count(len(g.tokens)) for _, g in turns)
    other_all: list[ChunkResult] = []
    per_other: dict[str, list[ChunkResult]] = {}
    for name, source in others.items():
        with opened(source) as other:
            per_other[name], _ = compare_turns(turns, other)
        other_all += per_other[name]
        report["otherModels"][name] = stats(per_other[name])
    if other_all:
        t = derive_tolerance(honest_all, other_all)
        report["tolerance"] = {"maxExpMismatches": t.max_exp_mismatches, "maxMantissaMean": t.max_mantissa_mean, "maxMantissaMedian": t.max_mantissa_median}
        report["honestChunksAccepted"] = f"{sum(c.within(t) for c in honest_all)}/{len(honest_all)}"
        for name, chunks in per_other.items():
            report["otherModels"][name]["chunksRejected"] = f"{sum(not c.within(t) for c in chunks)}/{len(chunks)}"
    report["seconds"] = round(time.time() - started, 1)
    return report


def merge_measurement(path: Path, section: str, key: str, value: dict[str, Any]) -> None:
    """Adds one entry to docs/measurements.json without touching the rest."""
    data = json.loads(path.read_text()) if path.exists() else {}
    data.setdefault(section, {})[key] = value
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
    os.replace(tmp, path)
