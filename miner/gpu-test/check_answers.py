"""Checks the answers in a GPU test's result file the way the network's auditor does, on a processor, and derives a tolerance.

    python check_answers.py RESULT.json MODELS_DIR [--other ID=NAME ...] [--out FILE]

MODELS_DIR holds a folder per model. For each measured model the answers are run again with
  - the same weights, as the auditor loads them, and in full precision: honest work, must be accepted;
  - the --other models and the same weights rounded to 4 and 8 bits: what a cheat would use, should be rejected.
The two roundings are reported and do not enter the tolerance, because small precision changes may stay below it.
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parents[1] / "packages/sdk-py/src"), str(HERE.parent / "miner-node/src")]

import torch  # noqa: E402
from infer_miner.calibrate import stats  # noqa: E402
from infer_miner.fingerprint import Tolerance, check_turn  # noqa: E402
from infer_miner.models.hashing import model_hash  # noqa: E402
from infer_miner.models.transformers_backend import TransformersBackend  # noqa: E402


def rounded(backend: TransformersBackend, bits: int) -> None:
    """Rounds every weight matrix in place, one scale per row, as simple quantisation does."""
    most = 2 ** (bits - 1) - 1
    with torch.no_grad():
        for name, w in backend.model.named_parameters():
            if w.dim() == 2 and "embed" not in name:
                scale = w.float().abs().amax(1, keepdim=True).clamp_min(1e-9) / most
                w.copy_((w.float() / scale).round() * scale)


def run(answers: list[dict], backend: TransformersBackend) -> list[list]:
    """One list of chunk results per answer. The tolerance here plays no part in them."""
    out = []
    for a in answers:
        pre = backend.prefill(a["promptTokens"], a["tokens"])
        out.append(check_turn(pre.hidden, base64.b64decode(a["fingerprints"]), Tolerance(0, 0, 0)).chunks)
    return out


def limits(honest: list, other: list) -> Tolerance:
    """The mean error decides: halfway between the worst honest chunk and the best chunk of another model. The two other
    limits are twice the worst honest value, because a wrong verdict costs an honest miner its stake."""
    worst, best = max(c.mantissa_mean for c in honest), min(c.mantissa_mean for c in other)
    if best <= worst:
        raise SystemExit("the other models cannot be told apart by the mean error")
    return Tolerance(2 * max(c.exp_mismatches + c.sign_mismatches for c in honest), round((worst + best) / 2, 2), 2 * max(c.mantissa_median for c in honest))


def accepted(turns: list[list], t: Tolerance) -> dict:
    chunks = [c for turn in turns for c in turn]
    return {**stats(chunks), "chunksAccepted": f"{sum(c.within(t) for c in chunks)}/{len(chunks)}", "answersAccepted": f"{sum(all(c.within(t) for c in turn) for turn in turns)}/{len(turns)}"}


def check(r: dict, models: Path, others: list[str]) -> dict:
    folder = models / r["modelId"]
    if model_hash(folder) != r["modelHash"]:
        raise SystemExit(f"{folder} is not the model that was measured")
    answers = r["answers"]
    texts = 0

    def with_model(path: Path, change=None, **options) -> list[list]:
        nonlocal texts
        backend = TransformersBackend(path, **options)
        if path == folder and not texts:
            texts = sum(backend.encode_chat([{"role": "user", "content": a["prompt"]}]) == a["promptTokens"] for a in answers)
        if change:
            change(backend)
        turns = run(answers, backend)
        print(f"{r['modelId']} against {path.name} {options or ''}: done", file=sys.stderr)
        backend.close()
        return turns

    honest = {"as the auditor loads it": with_model(folder), "float32": with_model(folder, dtype="float32")}
    wrong = {name: with_model(models / name) for name in others}
    flat = lambda group: [c for turns in group.values() for turn in turns for c in turn]  # noqa: E731
    t = limits(flat(honest), flat(wrong))
    reduced = {f"{bits}-bit weights": with_model(folder, lambda b, n=bits: rounded(b, n)) for bits in (8, 4)}
    return {
        "modelId": r["modelId"], "modelHash": r["modelHash"], "parameters": r["parameters"], "contextLength": r["contextLength"], "answers": len(answers),
        "outputTokens": sum(len(a["tokens"]) for a in answers), "promptsEncodedAlike": f"{texts}/{len(answers)}", "torch": torch.__version__, "numpy": np.__version__,
        "tolerance": {"maxExpMismatches": t.max_exp_mismatches, "maxMantissaMean": t.max_mantissa_mean, "maxMantissaMedian": t.max_mantissa_median},
        "honest": {k: accepted(v, t) for k, v in honest.items()}, "otherModels": {k: accepted(v, t) for k, v in wrong.items()}, "reducedPrecision": {k: accepted(v, t) for k, v in reduced.items()},
    }


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("result", type=Path)
    p.add_argument("models", type=Path)
    p.add_argument("--other", action="append", default=[], help="measured model = model it must be told apart from (repeatable)")
    p.add_argument("--out", type=Path)
    a = p.parse_args()
    result = json.loads(a.result.read_text())
    others: dict[str, list[str]] = {}
    for pair in a.other:
        measured, _, name = pair.partition("=")
        others.setdefault(measured, []).append(name)
    reports = [check(d, a.models, others[d["modelId"]]) for key in ("small", "large") if (d := (result["steps"].get(key) or {}).get("data")) and d["modelId"] in others]
    text = json.dumps({"rehearsal": result["rehearsal"], "gpu": (result.get("machine") or {}).get("gpus"), "models": reports}, indent=1)
    if a.out:
        a.out.write_text(text + "\n")
    print(text)


if __name__ == "__main__":
    main()
