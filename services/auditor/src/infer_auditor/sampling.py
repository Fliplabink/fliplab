"""Which work gets audited. Pure integer arithmetic, so anyone can repeat it from public data (docs/proofs.md).

Input: the epoch seed from AuditPool, the rate in basis points, and every work recorded in the epoch with its value.
Value is what the buyer paid: the fee of a session, the settled amount of a channel.

  N = number of works, V = sum of values
  h(w) = uint256(keccak256(abi.encode(bytes32 seed, bytes32 workId)))
  w is sampled when  h(w) * V * 10000  <  N * rateBps * value(w) * 2^256
  turn = uint256(keccak256(abi.encode(bytes32 seed, bytes32 workId, string "turn"))) mod turns

The chance of a work is min(1, N * rate * value / V): the expected number of audits is at most rate * N, and work with
twice the value is twice as likely to be checked. Unpaid work is never sampled. A rate of 10000 samples everything.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Sequence

from eth_abi import encode
from eth_utils import keccak
from infer_miner.protocol import bytes32

BPS = 10_000


@dataclass(frozen=True)
class Work:
    work_id: str
    value: int
    turns: int


@dataclass(frozen=True)
class Sample:
    work_id: str
    turn_index: int


def _uint(types: Sequence[str], values: Sequence) -> int:
    return int.from_bytes(keccak(encode(types, values)), "big")


def pick_turn(seed: str, work_id: str, turns: int) -> int:
    return _uint(["bytes32", "bytes32", "string"], [bytes32(seed), bytes32(work_id), "turn"]) % turns


def select(seed: str, rate_bps: int, works: Iterable[Work]) -> list[Sample]:
    if not 0 <= rate_bps <= BPS:
        raise ValueError("rate must be between 0 and 10000 basis points")
    items = sorted((w for w in works if w.turns > 0), key=lambda w: w.work_id.lower())
    total = sum(w.value for w in items)
    out = []
    for w in items:
        h = _uint(["bytes32", "bytes32"], [bytes32(seed), bytes32(w.work_id)])
        if rate_bps == BPS or h * total * BPS < len(items) * rate_bps * w.value * 2**256:
            out.append(Sample(w.work_id, pick_turn(seed, w.work_id, w.turns)))
    return out
