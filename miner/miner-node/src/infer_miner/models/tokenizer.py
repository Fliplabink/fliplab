"""Byte-level BPE tokenizer of the reference models. Every string can be encoded; control tokens cannot be typed."""

from __future__ import annotations

import json
import re
from functools import lru_cache
from pathlib import Path
from typing import Iterable, Mapping, Sequence

SPECIAL = ["<|end|>", "<|system|>", "<|user|>", "<|assistant|>", "<|tool|>"]
END, SYSTEM, USER, ASSISTANT, TOOL = range(256, 256 + len(SPECIAL))
FIRST_MERGE = 256 + len(SPECIAL)
ROLES = {"system": SYSTEM, "developer": SYSTEM, "user": USER, "assistant": ASSISTANT, "tool": TOOL}
_PIECES = re.compile(r" ?[A-Za-z]+| ?[0-9]| ?[^\sA-Za-z0-9]+|\s+")


def _merge(ids: list[int], pair: tuple[int, int], new: int) -> list[int]:
    out, i = [], 0
    while i < len(ids):
        if i + 1 < len(ids) and (ids[i], ids[i + 1]) == pair:
            out.append(new)
            i += 2
        else:
            out.append(ids[i])
            i += 1
    return out


class Tokenizer:
    def __init__(self, merges: Sequence[tuple[int, int]]):
        self.merges = [tuple(m) for m in merges]
        self._rank = {m: i for i, m in enumerate(self.merges)}
        self._bytes: dict[int, bytes] = {i: bytes([i]) for i in range(256)}
        for i, (a, b) in enumerate(self.merges):
            self._bytes[FIRST_MERGE + i] = self._bytes[a] + self._bytes[b]
        self._piece = lru_cache(maxsize=65536)(self._encode_piece)

    @property
    def vocab_size(self) -> int:
        return FIRST_MERGE + len(self.merges)

    def _encode_piece(self, piece: str) -> tuple[int, ...]:
        ids = list(piece.encode("utf-8", "replace"))
        while len(ids) > 1:
            rank, pair = min((self._rank.get(p, 1 << 30), p) for p in zip(ids, ids[1:]))
            if rank == 1 << 30:
                break
            ids = _merge(ids, pair, FIRST_MERGE + rank)
        return tuple(ids)

    def encode(self, text: str) -> list[int]:
        out: list[int] = []
        for piece in _PIECES.findall(text):
            # Very long pieces (base64, minified code) are cut so that merging stays fast.
            for i in range(0, len(piece), 64):
                out.extend(self._piece(piece[i : i + 64]))
        return out

    def token_bytes(self, token: int) -> bytes:
        return self._bytes.get(token, b"")

    def decode(self, tokens: Iterable[int]) -> str:
        return b"".join(self.token_bytes(t) for t in tokens).decode("utf-8", "replace")

    def encode_chat(self, messages: Sequence[Mapping[str, str]]) -> list[int]:
        ids: list[int] = []
        for m in messages:
            role = ROLES.get(m["role"])
            if role is None:
                raise ValueError(f"unknown message role {m['role']!r}")
            ids += [role, *self.encode(m["content"]), END]
        return [*ids, ASSISTANT]

    @classmethod
    def train(cls, text: str, vocab_size: int) -> "Tokenizer":
        counts: dict[tuple[int, ...], int] = {}
        for piece in _PIECES.findall(text):
            key = tuple(piece.encode("utf-8"))
            counts[key] = counts.get(key, 0) + 1
        words = [(list(k), n) for k, n in sorted(counts.items())]
        merges: list[tuple[int, int]] = []
        while FIRST_MERGE + len(merges) < vocab_size:
            pairs: dict[tuple[int, int], int] = {}
            for ids, n in words:
                for p in zip(ids, ids[1:]):
                    pairs[p] = pairs.get(p, 0) + n
            if not pairs:
                break
            best = max(pairs, key=lambda p: (pairs[p], (-p[0], -p[1])))
            if pairs[best] < 2:
                break
            new = FIRST_MERGE + len(merges)
            merges.append(best)
            words = [(_merge(ids, best, new) if best[0] in ids else ids, n) for ids, n in words]
        return cls(merges)

    def save(self, path: Path) -> None:
        path.write_text(json.dumps({"type": "byte-bpe", "special": SPECIAL, "merges": self.merges}, separators=(",", ":")) + "\n")

    @classmethod
    def load(cls, path: Path) -> "Tokenizer":
        data = json.loads(path.read_text())
        if data["special"] != SPECIAL:
            raise ValueError("tokenizer file uses other control tokens")
        return cls([tuple(m) for m in data["merges"]])
