"""Checks a machine before anything is staked: memory, disk, model, one round of work and its fingerprints. Needs no wallet and no chain."""

from __future__ import annotations

import math
import shutil
import subprocess
import time
from functools import partial
from pathlib import Path
from typing import Any, Callable

from .calibrate import PROMPTS, compare_turns, stats
from .models.base import Backend
from .models.registry import ModelSpec, describe, load_backend, runtime_options

#: Room for the journal and the evidence of served turns, which must survive for weeks.
MIN_FREE_GB = 20
#: One longer prompt, about 1,500 tokens: other code paths of a graphics driver than a short question.
LONG_PROMPT = "Read these notes, then name the three most important ones.\n" + "\n".join(f"Note {i}: {PROMPTS[i % len(PROMPTS)]}" for i in range(1, 101))


def gpus() -> list[dict[str, Any]]:
    """What nvidia-smi reports. Empty when there is no NVIDIA driver."""
    if not shutil.which("nvidia-smi"):
        return []
    r = subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,memory.used,driver_version", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=30)
    rows = [[c.strip() for c in line.split(",")] for line in r.stdout.splitlines() if line.count(",") == 3] if r.returncode == 0 else []
    return [{"name": n, "memoryMiB": int(total), "usedMiB": int(used), "driver": driver} for n, total, used, driver in rows if total.isdigit() and used.isdigit()]


def work(backend: Backend, turns: int, max_tokens: int, auditor: Callable[[], Backend] | None = None, min_speed: float = 0) -> dict[str, Any]:
    """Serves a few prompts, then checks the fingerprints the way an auditor would. With `auditor` a second backend checks them;
    it is loaded after the first one is closed, so a small machine needs memory for one model only. A machine that does not even
    reach half of `min_speed` stops after its first reply, because the rest would take it most of an hour."""
    done, tokens, seconds, first = [], 0, 0.0, []
    for i, text in enumerate([*PROMPTS[:turns], *([LONG_PROMPT] if auditor else [])]):
        prompt = backend.encode_chat([{"role": "user", "content": text}])
        start = time.perf_counter()
        seen: list[float] = []
        g = backend.generate(prompt, max_tokens=max_tokens, temperature=0.7, seed=i, on_text=lambda _: seen.append(time.perf_counter()) if not seen else None)
        seconds += time.perf_counter() - start
        tokens += len(g.tokens)
        if seen:
            first.append(seen[0] - start)
        done.append((prompt, g))
        if 2 * tokens < min_speed * seconds:
            break
    if auditor:
        backend.close()
        checker = auditor()
        try:
            chunks, agreement = compare_turns(done, checker)
        finally:
            checker.close()
    else:
        chunks, agreement = compare_turns(done, backend)
    return {
        "turns": len(done), "outputTokens": tokens, "tokensPerSecond": round(tokens / seconds, 1) if seconds else None,
        "secondsToFirstText": round(sum(first) / len(first), 3) if first else None, "sameTokenShare": None if math.isnan(agreement) else round(agreement, 4), "fingerprints": stats(chunks),
        "chunks": chunks,
    }


def examine(spec: ModelSpec, data_dir: Path, turns: int = 4, max_tokens: int = 96, options: dict[str, Any] | None = None,
            audit_on: str | None = None, min_speed: float = 0) -> dict[str, Any]:
    """audit_on: a device ("cpu") that repeats the work of a transformers model, as the network's auditors do on a processor."""
    if audit_on and spec.runtime != "transformers":
        raise ValueError("a second device can check transformers models only")
    checks: list[dict[str, Any]] = []

    def check(name: str, state: str, detail: str) -> None:
        checks.append({"check": name, "state": state, "detail": detail})

    found = gpus()
    demo = spec.runtime == "reference"
    if found:
        check("gpu", "ok", "; ".join(f"{g['name']}, {g['memoryMiB']} MiB, driver {g['driver']}" for g in found))
    else:
        check("gpu", "fail" if spec.runtime == "vllm" else "warn", "no NVIDIA GPU found")
    at = next(p for p in (data_dir.absolute(), *data_dir.absolute().parents) if p.exists())
    free = shutil.disk_usage(at).free / 1e9
    check("disk", "ok" if free >= MIN_FREE_GB else "warn", f"{free:.0f} GB free for DATA_DIR, {MIN_FREE_GB} GB or more is sensible")
    report: dict[str, Any] = {"measuredAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "gpus": found, "runtime": spec.runtime, "checks": checks}
    try:
        info = describe(spec)
        report |= {"modelId": info.model_id, "modelHash": info.model_hash}
        check("model files", "ok", f"{info.parameters:,} parameters, context of {info.context_length:,} tokens, hash {info.model_hash}")
        if demo:
            check("model", "warn", "a demo model: refused on mainnet")
        elif info.tolerance is None:
            check("model", "warn", "not in the network's model list yet, so its work cannot be audited with a measured tolerance. Run `infer-miner calibrate`")
        else:
            check("model", "ok", "in the network's model list")
        start = time.perf_counter()
        backend = load_backend(spec.path, spec.runtime, **runtime_options(spec.runtime, options))
        try:
            check("load", "ok", f"{time.perf_counter() - start:.1f} s")
            auditor = partial(load_backend, spec.path, spec.runtime, device=audit_on) if audit_on else None
            result = work(backend, turns, max_tokens, auditor, min_speed)
        finally:
            backend.close()
    except Exception as e:  # noqa: BLE001 - whatever a runtime or driver throws is the finding
        check("model run", "fail", f"{type(e).__name__}: {e}")
        report["ready"] = False
        return report
    chunks = result.pop("chunks")
    report["work"] = result
    speed = result["tokensPerSecond"] or 0
    check("speed", "ok" if speed >= min_speed else "fail", f"{speed} tokens per second, one request at a time" + (f". This needs {min_speed:g} or more" if speed < min_speed else ""))
    if info.tolerance is None:
        check("fingerprints", "warn", f"{len(chunks)} made and compared, but no tolerance is known to judge them")
    else:
        passed = sum(c.within(info.tolerance) for c in chunks)
        check("fingerprints", "ok" if chunks and passed == len(chunks) else "fail", f"{passed} of {len(chunks)} would pass an audit repeated on this machine" + (f" ({audit_on})" if audit_on else ""))
    report["ready"] = all(c["state"] != "fail" for c in checks)
    return report
