"""Turns chunk comparisons into a decision against a model's calibrated tolerance."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .core import DECODE_BATCH, NO_MATCH, TOPK, chunk_count, compare_chunk, split_chunks


@dataclass(frozen=True)
class Tolerance:
    max_exp_mismatches: int
    max_mantissa_mean: float
    max_mantissa_median: float


@dataclass(frozen=True)
class ChunkResult:
    exp_mismatches: int
    mantissa_mean: float
    mantissa_median: float
    sign_mismatches: int

    def within(self, t: Tolerance) -> bool:
        # A flipped sign is never explained by rounding, so it is charged to the same budget as an exponent mismatch.
        return (
            self.exp_mismatches + self.sign_mismatches <= t.max_exp_mismatches
            and self.mantissa_mean <= t.max_mantissa_mean
            and self.mantissa_median <= t.max_mantissa_median
        )


@dataclass(frozen=True)
class TurnResult:
    ok: bool
    chunks: list[ChunkResult]
    reason: str


def worst(chunks: list[ChunkResult]) -> ChunkResult:
    return ChunkResult(
        max(c.exp_mismatches for c in chunks),
        max(c.mantissa_mean for c in chunks),
        max(c.mantissa_median for c in chunks),
        max(c.sign_mismatches for c in chunks),
    )


def _fmt(v: float) -> str:
    return "none comparable" if v >= NO_MATCH else f"{v:.2f}"


def check_turn(hidden: np.ndarray, fingerprints: bytes, tolerance: Tolerance) -> TurnResult:
    """hidden: the checker's own final hidden states for the recorded output tokens. Every chunk must be within tolerance."""
    try:
        proofs = split_chunks(fingerprints)
    except ValueError as e:
        return TurnResult(False, [], str(e))
    expected = chunk_count(len(hidden))
    if len(proofs) != expected:
        return TurnResult(False, [], f"expected {expected} fingerprint chunks for {len(hidden)} tokens, got {len(proofs)}")
    if not proofs:
        return TurnResult(True, [], "no generated tokens, nothing to compare")
    chunks = [
        ChunkResult(*compare_chunk(hidden[i * DECODE_BATCH : (i + 1) * DECODE_BATCH], p)) for i, p in enumerate(proofs)
    ]
    bad = [i for i, c in enumerate(chunks) if not c.within(tolerance)]
    w = worst(chunks)
    detail = (
        f"worst chunk: {w.exp_mismatches}/{TOPK} exponent and {w.sign_mismatches}/{TOPK} sign mismatches, "
        f"mantissa error mean {_fmt(w.mantissa_mean)} median {_fmt(w.mantissa_median)}"
    )
    if bad:
        return TurnResult(False, chunks, f"{len(bad)} of {len(chunks)} fingerprint chunks outside tolerance; {detail}")
    return TurnResult(True, chunks, f"{len(chunks)} fingerprint chunks within tolerance; {detail}")
