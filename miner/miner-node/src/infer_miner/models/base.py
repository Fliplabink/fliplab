"""What the node and the auditor need from a model runtime."""

from __future__ import annotations

import hashlib
import threading
from abc import ABC, abstractmethod
from dataclasses import dataclass
from typing import Callable, Mapping, Sequence

import numpy as np


@dataclass(frozen=True)
class Generation:
    tokens: list[int]
    finish_reason: str  # "stop" | "length" | "tool_calls"
    fingerprints: bytes
    content: str
    tool_calls: list[dict] | None = None


@dataclass(frozen=True)
class Prefill:
    hidden: np.ndarray  # [output tokens, hidden size]; float32, or uint16 holding raw bfloat16 bits
    argmax: list[int]  # most likely token at each output position


class ContextOverflow(ValueError):
    pass


OnText = Callable[[str], None]


class Backend(ABC):
    """One loaded model. `generate` and `prefill` may be called from any thread."""

    name: str
    parameters: int
    context_length: int
    tool_calls: bool = False

    @abstractmethod
    def encode_chat(self, messages: Sequence[Mapping[str, str]], tools: str | None = None) -> list[int]:
        """Prompt tokens for canonical messages (SPEC section 7), ending where the reply starts."""

    @abstractmethod
    def decode(self, tokens: Sequence[int]) -> str:
        """Text of output tokens without control tokens."""

    @abstractmethod
    def generate(self, prompt: Sequence[int], *, max_tokens: int, temperature: float, seed: int, tools: str | None = None, on_text: OnText | None = None) -> Generation:
        ...

    @abstractmethod
    def prefill(self, prompt: Sequence[int], output: Sequence[int]) -> Prefill:
        """One forward pass over prompt + output. Row i is the final hidden state that produced output token i."""

    def close(self) -> None:
        return None


def sample_token(logits: np.ndarray, temperature: float, seed: int, step: int) -> int:
    """Deterministic sampling: greedy at temperature 0, else inverse-CDF with a hash-derived uniform number."""
    if temperature <= 0:
        return int(np.argmax(logits))
    z = logits.astype(np.float64) / temperature
    z -= z.max()
    p = np.exp(z)
    cdf = np.cumsum(p)
    u = int.from_bytes(hashlib.sha256(f"{seed}:{step}".encode()).digest()[:8], "big") / 2**64
    return int(min(np.searchsorted(cdf, u * cdf[-1], side="right"), len(cdf) - 1))


class TextEmitter:
    """Sends only complete UTF-8 text, so a character split over two tokens is never broken."""

    def __init__(self, on_text: OnText | None):
        self._on_text = on_text
        self._buffer = b""

    def push(self, data: bytes, final: bool = False) -> None:
        if self._on_text is None:
            return
        self._buffer += data
        cut = len(self._buffer)
        if not final:
            for back in range(1, min(4, cut) + 1):
                b = self._buffer[-back]
                if b & 0xC0 == 0x80:
                    continue
                need = 4 if b >= 0xF0 else 3 if b >= 0xE0 else 2 if b >= 0xC0 else 1
                if need > back:
                    cut -= back
                break
        if cut:
            text = self._buffer[:cut].decode("utf-8", "replace")
            self._buffer = self._buffer[cut:]
            self._on_text(text)


class Busy:
    """Counts running generations, for heartbeats."""

    def __init__(self) -> None:
        self._n = 0
        self._lock = threading.Lock()

    def __enter__(self) -> "Busy":
        with self._lock:
            self._n += 1
        return self

    def __exit__(self, *exc) -> None:
        with self._lock:
            self._n -= 1

    @property
    def count(self) -> int:
        return self._n
