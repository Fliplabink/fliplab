"""The measuring part of the GPU test. Runs inside the test's own Python environment, started by runner.py.

    gpu_test.py versions
    gpu_test.py measure DIR NAME OUT    speed with 1, 8 and 32 answers at once, and answers with their fingerprints

The answers are kept with their tokens and fingerprints, so that any other machine can check them later the way an
auditor does: that comparison, and not the one on the same machine, decides which tolerance a model gets.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

RUNTIME = os.environ.get("GPU_TEST_RUNTIME", "vllm")
OPTIONS = json.loads(os.environ.get("GPU_TEST_OPTIONS", "{}"))
#: (answers at once, answers in total, tokens per answer)
LOADS = json.loads(os.environ.get("GPU_TEST_LOADS", "[[1, 4, 128], [8, 32, 128], [32, 128, 128]]"))
#: Tokens per kept answer: most are of ordinary length, a few are long.
SHORT, LONG = json.loads(os.environ.get("GPU_TEST_LENGTHS", "[160, 900]"))
LONG_PROMPTS = (
    "Write a detailed guide to growing tomatoes at home, from seed to harvest.", "Tell a long story about a lighthouse keeper who finds a map.",
    "Explain in detail how the internet works, from typing an address to seeing a page.", "Write a Python program for a text adventure game with comments.",
)


def say(text: str) -> None:
    print(f"PROGRESS: {text}", flush=True)


def versions() -> None:
    from importlib.metadata import PackageNotFoundError, version

    import torch

    found = {"python": sys.version.split()[0], "cudaOfTorch": torch.version.cuda, "cudaAvailable": torch.cuda.is_available()}
    for name in ("vllm", "torch", "transformers", "numpy"):
        try:
            found[name] = version(name)
        except PackageNotFoundError:
            found[name] = None
    if torch.cuda.is_available():
        p = torch.cuda.get_device_properties(0)
        found["gpu"] = {"name": p.name, "memoryMiB": p.total_memory >> 20, "computeCapability": f"{p.major}.{p.minor}", "bfloat16": torch.cuda.is_bf16_supported()}
    print(json.dumps(found, indent=1))
    Path("versions.json").write_text(json.dumps(found))
    if RUNTIME == "vllm":
        import vllm  # noqa: F401
        from vllm.v1.engine.async_llm import AsyncLLM  # noqa: F401
    if not found["cudaAvailable"] and "GPU_TEST_RUNTIME" not in os.environ:
        raise SystemExit("error: torch does not see the graphics card")


def ask(backend, text: str) -> list[int]:
    return backend.encode_chat([{"role": "user", "content": text}])


def under_load(backend, at_once: int, answers: int, max_tokens: int, fingerprints: bool = True) -> dict:
    """Tokens per second of all answers together, and how long one customer waits for the first text."""
    from infer_miner.calibrate import PROMPTS

    first: list[float] = []

    def one(i: int) -> int:
        prompt = ask(backend, PROMPTS[i % len(PROMPTS)])
        if not fingerprints:
            from vllm import SamplingParams

            params = SamplingParams(temperature=0.7, seed=i, max_tokens=max_tokens, stop_token_ids=sorted(backend.stops), detokenize=False)
            return len(backend._await(backend._tokens(prompt, params, None)))
        begun, seen = time.perf_counter(), []
        g = backend.generate(prompt, max_tokens=max_tokens, temperature=0.7, seed=i, on_text=lambda _: seen or seen.append(time.perf_counter()))
        first.extend(t - begun for t in seen)
        return len(g.tokens)

    start = time.perf_counter()
    with ThreadPoolExecutor(at_once) as pool:
        tokens = sum(pool.map(one, range(answers)))
    seconds = time.perf_counter() - start
    out = {"atOnce": at_once, "answers": answers, "outputTokens": tokens, "seconds": round(seconds, 2), "tokensPerSecond": round(tokens / seconds, 1)}
    if first:
        out["secondsToFirstText"] = {"mean": round(sum(first) / len(first), 3), "worst": round(max(first), 3)}
    return out


def keep_answers(backend) -> tuple[list, list[dict]]:
    """Answers made eight at a time, with everything an auditor needs to check them."""
    from infer_miner.calibrate import PROMPTS

    jobs = [(text, SHORT, 0.7 if i % 4 else 0.0) for i, text in enumerate(PROMPTS)] + [(text, LONG, 0.7) for text in LONG_PROMPTS]

    def one(job):
        i, (text, limit, temperature) = job
        prompt = ask(backend, text)
        return prompt, backend.generate(prompt, max_tokens=limit, temperature=temperature, seed=i)

    with ThreadPoolExecutor(8) as pool:
        turns = list(pool.map(one, enumerate(jobs)))
    kept = [
        {"prompt": text, "temperature": temperature, "promptTokens": prompt, "tokens": g.tokens, "finish": g.finish_reason, "fingerprints": base64.b64encode(g.fingerprints).decode()}
        for (text, _, temperature), (prompt, g) in zip(jobs, turns)
    ]
    return turns, kept


def measure(path: str, name: str, out: str) -> None:
    from infer_miner.calibrate import compare_turns, stats
    from infer_miner.fingerprint.core import chunk_count
    from infer_miner.models.registry import ModelSpec, describe, load_backend, runtime_options

    info = describe(ModelSpec(name, Path(path), RUNTIME))
    report = {"modelId": name, "modelHash": info.model_hash, "parameters": info.parameters, "contextLength": info.context_length, "runtime": RUNTIME, "options": OPTIONS, "load": [], "measuredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}

    def save() -> None:
        Path(out).write_text(json.dumps(report))

    say(f"loading {name}")
    start = time.perf_counter()
    backend = load_backend(Path(path), RUNTIME, **runtime_options(RUNTIME, OPTIONS))
    try:
        report["loadSeconds"] = round(time.perf_counter() - start, 1)
        save()
        backend.generate(ask(backend, "Hi"), max_tokens=8, temperature=0, seed=0)  # warm up
        for at_once, answers, tokens in LOADS:
            say(f"{name}: {at_once} answer{'s' if at_once > 1 else ''} at once")
            report["load"].append(under_load(backend, at_once, answers, tokens))
            save()
        if RUNTIME == "vllm":
            say(f"{name}: the same without proofs")
            report["withoutFingerprints"] = [under_load(backend, *load, fingerprints=False) for load in (LOADS[0], LOADS[-1])]
        say(f"{name}: answers to check later")
        turns, report["answers"] = keep_answers(backend)
        save()
        say(f"{name}: checking the proofs")
        chunks, _ = compare_turns(turns, backend)
        report["sameMachine"] = stats(chunks)
        report["complete"] = len(chunks) == sum(chunk_count(len(g.tokens)) for _, g in turns) > 0
        save()
    finally:
        backend.close()
    print(json.dumps({k: v for k, v in report.items() if k != "answers"}, indent=1))


if __name__ == "__main__":
    {"versions": versions, "measure": measure}[sys.argv[1]](*sys.argv[2:])
