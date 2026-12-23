"""Known models (data/models.json, generated together with packages/config/src/models.data.ts) and runtime loading."""

from __future__ import annotations

import json
from dataclasses import dataclass
from functools import lru_cache
from importlib import resources
from pathlib import Path
from typing import Any

from ..fingerprint import Tolerance
from .base import Backend
from .hashing import context_length, count_parameters, model_hash

RUNTIMES = ("reference", "transformers", "vllm")
BUILTIN = ("infer-ref-a", "infer-ref-b")


@dataclass(frozen=True)
class ModelInfo:
    model_id: str
    model_hash: str
    parameters: int
    context_length: int
    tool_calls: bool
    tolerance: Tolerance | None
    demo: bool


def builtin_path(model_id: str) -> Path:
    return Path(str(resources.files("infer_miner"))) / "weights" / model_id


@lru_cache(maxsize=1)
def known_models() -> dict[str, ModelInfo]:
    """By model hash."""
    raw = json.loads((resources.files("infer_miner") / "data" / "models.json").read_text())
    out = {}
    for m in raw:
        t = m["tolerance"]
        out[m["modelHash"]] = ModelInfo(
            m["modelId"], m["modelHash"], m["parameters"], m["contextLength"], m["toolCalls"],
            Tolerance(t["maxExpMismatches"], t["maxMantissaMean"], t["maxMantissaMedian"]), m["demo"],
        )
    return out


@dataclass(frozen=True)
class ModelSpec:
    """One entry of MODELS: `id`, or `id=/path/to/weights`, or `id=/path/to/weights@runtime`."""

    model_id: str
    path: Path
    runtime: str

    @classmethod
    def parse(cls, text: str) -> "ModelSpec":
        model_id, eq, rest = text.strip().partition("=")
        if not model_id or len(model_id.encode()) > 100:
            raise ValueError("a model id must have 1 to 100 bytes")
        if not eq:
            if model_id not in BUILTIN:
                raise ValueError(f"{model_id} is not built in; write it as {model_id}=/path/to/weights@runtime")
            return cls(model_id, builtin_path(model_id), "reference")
        path, at, runtime = rest.rpartition("@")
        if not at or runtime not in RUNTIMES:
            path, runtime = rest, "vllm"
        return cls(model_id, Path(path), runtime)


def parse_models(text: str) -> list[ModelSpec]:
    specs = [ModelSpec.parse(p) for p in text.split(",") if p.strip()]
    if not specs:
        raise ValueError("no models given")
    if len({s.model_id for s in specs}) != len(specs):
        raise ValueError("a model id appears twice")
    return specs


def describe(spec: ModelSpec, tool_calls: bool = False, cache: Path | None = None) -> ModelInfo:
    h = model_hash(spec.path, cache)
    known = known_models().get(h)
    return ModelInfo(
        spec.model_id, h, count_parameters(spec.path), context_length(spec.path), tool_calls and spec.runtime == "vllm",
        known.tolerance if known else None, spec.runtime == "reference",
    )


def runtime_options(runtime: str, extra: dict[str, Any] | None) -> dict[str, Any]:
    """The --options of doctor and calibrate as load_backend arguments. For vLLM they are engine arguments, as in VLLM_OPTIONS."""
    if not extra or runtime == "reference":
        return {}
    return {"engine_options": extra} if runtime == "vllm" else extra


def load_backend(path: Path, runtime: str, **options) -> Backend:
    if runtime == "reference":
        from .reference import ReferenceBackend

        return ReferenceBackend(path)
    if runtime == "transformers":
        from .transformers_backend import TransformersBackend

        return TransformersBackend(path, **options)
    if runtime == "vllm":
        from .vllm_backend import VllmBackend

        return VllmBackend(path, **options)
    raise ValueError(f"unknown runtime {runtime!r}")
