"""Activation fingerprints: 258 bytes for every 32 generated tokens (layout in docs/proofs.md)."""

from .checker import ChunkResult, Tolerance, TurnResult, check_turn, worst
from .core import CHUNK_BYTES, DECODE_BATCH, TOPK, build_fingerprints, chunk_count, compare_chunk, split_chunks

__all__ = [
    "CHUNK_BYTES", "DECODE_BATCH", "TOPK", "ChunkResult", "Tolerance", "TurnResult",
    "build_fingerprints", "check_turn", "chunk_count", "compare_chunk", "split_chunks", "worst",
]
