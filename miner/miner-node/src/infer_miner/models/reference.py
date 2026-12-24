"""Reference backend: a small transformer run in NumPy on the CPU, for the demo stack and for tests.

It is a real model (pre-norm decoder, RMSNorm, rotary positions, tied output layer) with weights trained by
tools/train_reference.py on text written for this repository. Its replies are short and often wrong; it exists so that
the payment, fingerprint and dispute flow can run end to end without a GPU.
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Mapping, Sequence

import numpy as np

from ..fingerprint import build_fingerprints
from .base import Backend, ContextOverflow, Generation, OnText, Prefill, TextEmitter, sample_token
from .hashing import count_parameters, safetensors_header
from .tokenizer import END, Tokenizer

PREFILL_BLOCK = 256


def load_safetensors(path: Path) -> dict[str, np.ndarray]:
    header = safetensors_header(path)
    raw = path.read_bytes()
    base = 8 + int.from_bytes(raw[:8], "little")
    out = {}
    for name, info in header.items():
        dtype = {"F16": "<f2", "F32": "<f4"}[info["dtype"]]
        a, b = info["data_offsets"]
        out[name] = np.frombuffer(raw[base + a : base + b], dtype=dtype).reshape(info["shape"]).astype(np.float32)
    return out


def save_safetensors(path: Path, tensors: Mapping[str, np.ndarray]) -> None:
    header, blobs, offset = {}, [], 0
    for name in sorted(tensors):
        data = np.ascontiguousarray(tensors[name], dtype="<f2").tobytes()
        header[name] = {"dtype": "F16", "shape": list(tensors[name].shape), "data_offsets": [offset, offset + len(data)]}
        blobs.append(data)
        offset += len(data)
    head = json.dumps(header, separators=(",", ":")).encode()
    head += b" " * (-len(head) % 8)
    path.write_bytes(len(head).to_bytes(8, "little") + head + b"".join(blobs))


def _rms(x: np.ndarray, scale: np.ndarray) -> np.ndarray:
    return x / np.sqrt(np.mean(x * x, axis=-1, keepdims=True) + 1e-5) * scale


class _Cache:
    def __init__(self, layers: int, heads: int, dim: int, capacity: int, dtype):
        self.k = np.empty((layers, heads, capacity, dim), dtype=dtype)
        self.v = np.empty((layers, heads, capacity, dim), dtype=dtype)
        self.length = 0


class ReferenceBackend(Backend):
    name = "reference"
    tool_calls = False
    stops = frozenset({END})

    def __init__(self, path: Path, dtype=np.float32):
        """`dtype` is float32 in service. Calibration also runs float64 to see how much rounding alone changes."""
        path = Path(path)
        self.dtype = dtype
        cfg = json.loads((path / "config.json").read_text())
        if cfg.get("architecture") != "infer-reference/v1":
            raise ValueError(f"{path} is not a reference model")
        self.dim, self.layers, self.heads = cfg["dim"], cfg["layers"], cfg["heads"]
        self.context_length = cfg["context_length"]
        self.parameters = count_parameters(path)
        self.tokenizer = Tokenizer.load(path / "tokenizer.json")
        self.set_weights(load_safetensors(path / "model.safetensors"))
        head = self.dim // self.heads
        freq = 10000.0 ** (-np.arange(0, head, 2, dtype=dtype) / head)
        angle = np.arange(self.context_length, dtype=dtype)[:, None] * freq[None, :]
        self.cos, self.sin = np.cos(angle), np.sin(angle)
        self._lock = threading.Lock()

    def set_weights(self, weights: Mapping[str, np.ndarray]) -> None:
        self.w = {k: v.astype(self.dtype) for k, v in weights.items()}
        self.emb_t = self.w["emb"].T.copy()

    def _rope(self, x: np.ndarray, start: int) -> np.ndarray:
        n = x.shape[1]
        c, s = self.cos[start : start + n], self.sin[start : start + n]
        a, b = x[..., 0::2], x[..., 1::2]
        out = np.empty_like(x)
        out[..., 0::2] = a * c - b * s
        out[..., 1::2] = a * s + b * c
        return out

    def _forward(self, tokens: Sequence[int], cache: _Cache) -> np.ndarray:
        """Appends tokens to the cache, returns their final hidden states (after the last norm)."""
        w, h, start, n = self.w, self.heads, cache.length, len(tokens)
        x = w["emb"][np.asarray(tokens, dtype=np.int64)]
        end = start + n
        mask = None
        if n > 1:
            mask = np.triu(np.full((n, end), -np.inf, dtype=self.dtype), k=start + 1)
        for i in range(self.layers):
            y = _rms(x, w[f"{i}.n1"])
            q, k, v = (np.transpose((y @ w[f"{i}.{t}"]).reshape(n, h, -1), (1, 0, 2)) for t in ("q", "k", "v"))
            q, k = self._rope(q, start), self._rope(k, start)
            cache.k[i, :, start:end], cache.v[i, :, start:end] = k, v
            att = q @ np.swapaxes(cache.k[i, :, :end], 1, 2) / np.sqrt(self.dtype(q.shape[-1]))
            if mask is not None:
                att = att + mask
            att = np.exp(att - att.max(axis=-1, keepdims=True))
            att /= att.sum(axis=-1, keepdims=True)
            y = np.transpose(att @ cache.v[i, :, :end], (1, 0, 2)).reshape(n, -1)
            x = x + y @ w[f"{i}.o"]
            y = _rms(x, w[f"{i}.n2"]) @ w[f"{i}.up"]
            x = x + (y / (1 + np.exp(-np.clip(y, -60, 60)))) @ w[f"{i}.down"]
        cache.length = end
        return _rms(x, w["nf"])

    def _run(self, tokens: Sequence[int], cache: _Cache, keep_from: int) -> np.ndarray:
        """Block-wise forward pass; returns hidden states from position keep_from on."""
        kept = []
        for i in range(0, len(tokens), PREFILL_BLOCK):
            block = tokens[i : i + PREFILL_BLOCK]
            hidden = self._forward(block, cache)
            if i + len(block) > keep_from:
                kept.append(hidden[max(0, keep_from - i) :])
        return np.concatenate(kept)

    def _cache(self, capacity: int) -> _Cache:
        return _Cache(self.layers, self.heads, self.dim // self.heads, capacity, self.dtype)

    def encode_chat(self, messages: Sequence[Mapping[str, str]], tools: str | None = None) -> list[int]:
        return self.tokenizer.encode_chat(messages)

    def decode(self, tokens: Sequence[int]) -> str:
        return self.tokenizer.decode(tokens)

    def generate(self, prompt: Sequence[int], *, max_tokens: int, temperature: float, seed: int, tools: str | None = None, on_text: OnText | None = None) -> Generation:
        room = self.context_length - len(prompt)
        if room < 1:
            raise ContextOverflow(f"prompt has {len(prompt)} tokens, the model reads at most {self.context_length - 1}")
        limit = min(max_tokens, room)
        emit = TextEmitter(on_text)
        with self._lock:
            cache = self._cache(len(prompt) + limit)
            hidden = [self._run(prompt, cache, len(prompt) - 1)[-1]]
            tokens: list[int] = []
            while True:
                token = sample_token(hidden[-1] @ self.emb_t, temperature, seed, len(tokens))
                tokens.append(token)
                emit.push(self.tokenizer.token_bytes(token))
                if token == END or len(tokens) >= limit:
                    break
                hidden.append(self._forward([token], cache)[-1])
        emit.push(b"", final=True)
        return Generation(
            tokens=tokens,
            finish_reason="stop" if tokens[-1] == END else "length",
            fingerprints=build_fingerprints(np.stack(hidden)),
            content=self.decode(tokens),
        )

    def prefill(self, prompt: Sequence[int], output: Sequence[int]) -> Prefill:
        if len(prompt) + len(output) > self.context_length:
            raise ContextOverflow("recorded turn is longer than the model's context")
        if not output:
            return Prefill(np.empty((0, self.dim), dtype=np.float32), [])
        tokens = [*prompt, *output[:-1]]
        if any(not 0 <= t < len(self.w["emb"]) for t in tokens):
            raise ValueError("token id outside the vocabulary")
        with self._lock:
            hidden = self._run(tokens, self._cache(len(tokens)), len(prompt) - 1)
        return Prefill(hidden, [int(t) for t in np.argmax(hidden @ self.emb_t, axis=-1)])
