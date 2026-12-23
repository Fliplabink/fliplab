"""Hashes and calibrates the two reference models, then writes the places that list them:

  src/infer_miner/data/models.json        read by the node and the auditor
  packages/config/src/models.data.ts      read by the TypeScript side
  docs/measurements.json                  section "fingerprints" (other sections are kept)

  python tools/build_reference_models.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
sys.path[:0] = [str(HERE.parent / "src"), str(ROOT / "packages/sdk-py/src")]

from infer_miner.calibrate import calibrate, compare_turns, merge_measurement, sample_turns, stats  # noqa: E402
from infer_miner.fingerprint import Tolerance  # noqa: E402
from infer_miner.models.reference import ReferenceBackend  # noqa: E402
from infer_miner.models.registry import BUILTIN, ModelSpec, builtin_path, describe  # noqa: E402


def quantized(path: Path, bits: int) -> ReferenceBackend:
    """The same model with each weight matrix rounded to 2^bits levels, as a provider saving memory would run it."""
    b = ReferenceBackend(path)
    levels = 2 ** (bits - 1) - 1
    out = {}
    for name, w in b.w.items():
        if w.ndim < 2:
            out[name] = w
            continue
        scale = np.abs(w).max(axis=-1, keepdims=True) / levels
        out[name] = np.round(w / scale) * scale
    b.set_weights(out)
    return b


def main() -> None:
    entries = []
    for model_id in BUILTIN:
        spec = ModelSpec.parse(model_id)
        info = describe(spec)
        backend = ReferenceBackend(spec.path)
        others = {o: ReferenceBackend(builtin_path(o)) for o in BUILTIN if o != model_id}
        report = calibrate(
            info.model_id, info.model_hash, backend,
            {"float32 prefill": backend, "float64 prefill": ReferenceBackend(spec.path, np.float64)}, others,
        )
        # Reported for information; the tolerance does not use them, because small precision changes may stay below it.
        tolerance = report["tolerance"]
        t = Tolerance(tolerance["maxExpMismatches"], tolerance["maxMantissaMean"], tolerance["maxMantissaMedian"])
        turns = sample_turns(backend, 96, 0.7)
        report["reducedPrecision"] = {}
        for bits in (8, 4):
            chunks, _ = compare_turns(turns, quantized(spec.path, bits))
            report["reducedPrecision"][f"{bits}-bit weights"] = {**stats(chunks), "chunksRejected": f"{sum(not c.within(t) for c in chunks)}/{len(chunks)}"}
        merge_measurement(ROOT / "docs/measurements.json", "fingerprints", model_id, report)
        entries.append({
            "modelId": model_id, "modelHash": info.model_hash, "parameters": info.parameters, "contextLength": info.context_length,
            "toolCalls": False, "tolerance": tolerance, "demo": True, "sourceUrl": None,
        })
    # Real models are measured on a GPU (miner/gpu-test) and stay as they are.
    known = HERE.parent / "src/infer_miner/data/models.json"
    entries += [m for m in json.loads(known.read_text()) if not m["demo"]]
    known.write_text(json.dumps(entries, indent=2) + "\n")
    lines = ['import type { ModelConfig } from "./models.js";', "/** Demo models: miner/miner-node/tools/build_reference_models.py. Others: miner/gpu-test/check_answers.py. Never add an entry without a computed hash. */", "export const models: ModelConfig[] = ["]
    for e in entries:
        lines.append("  " + json.dumps(e, separators=(", ", ": ")) + ",")
    lines.append("];\n")
    (ROOT / "packages/config/src/models.data.ts").write_text("\n".join(lines))
    print(json.dumps(entries, indent=2))


if __name__ == "__main__":
    main()
