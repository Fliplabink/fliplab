"""Hugging Face transformers runtime (CPU, NVIDIA or Apple GPU). Hidden states come from the generation passes themselves."""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from ..fingerprint.torch_backend import build_fingerprints_torch, tensor_bits
from ..protocol import loads_json
from .base import Backend, ContextOverflow, Generation, OnText, Prefill, TextEmitter, sample_token
from .hashing import context_length, count_parameters


def restore_message(m: Mapping[str, str]) -> dict[str, Any]:
    """Undo SPEC section 7: messages with extra fields carry them as canonical JSON in `content`."""
    if m["content"].startswith("{") and m["role"] in ("assistant", "tool", "user"):
        try:
            fields = loads_json(m["content"])
        except ValueError:
            fields = None
        if isinstance(fields, dict) and "content" in fields and set(fields) & {"tool_calls", "tool_call_id", "name"}:
            for call in fields.get("tool_calls") or []:
                fn = call.get("function") if isinstance(call, dict) else None
                if isinstance(fn, dict) and isinstance(fn.get("arguments"), str):
                    try:
                        fn["arguments"] = loads_json(fn["arguments"])  # chat templates expect an object here
                    except ValueError:
                        pass
            return {"role": m["role"], **fields}
    return dict(m)


def chat_tokens(tokenizer, messages: Sequence[Mapping[str, str]], tools: str | None) -> list[int]:
    text = tokenizer.apply_chat_template(
        [restore_message(m) for m in messages], tools=loads_json(tools) if tools else None, add_generation_prompt=True, tokenize=False,
    )
    return [int(t) for t in tokenizer.encode(text, add_special_tokens=False)]


def stop_tokens(path: Path, tokenizer) -> set[int]:
    out = {tokenizer.eos_token_id} if tokenizer.eos_token_id is not None else set()
    for name in ("generation_config.json", "config.json"):
        file = path / name
        if file.exists():
            eos = json.loads(file.read_text()).get("eos_token_id")
            out |= set(eos) if isinstance(eos, list) else {eos} if isinstance(eos, int) else set()
    return out


class TransformersBackend(Backend):
    name = "transformers"

    def __init__(self, path: Path, device: str | None = None, dtype: str = "auto", max_context: int | None = None):
        """device: cuda, mps (Apple) or cpu. max_context keeps long prompts from filling the memory of a small machine."""
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        path = Path(path)
        self._torch = torch
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        self.tokenizer = AutoTokenizer.from_pretrained(path, local_files_only=True, trust_remote_code=False)
        model = AutoModelForCausalLM.from_pretrained(path, dtype=dtype, local_files_only=True, trust_remote_code=False)
        self.model = model.to(self.device).eval()
        self.parameters = count_parameters(path)
        self.context_length = min(context_length(path), max_context or 2**31)
        self.stops = stop_tokens(path, self.tokenizer)
        self._lock = threading.Lock()

    def encode_chat(self, messages: Sequence[Mapping[str, str]], tools: str | None = None) -> list[int]:
        return chat_tokens(self.tokenizer, messages, tools)

    def decode(self, tokens: Sequence[int]) -> str:
        return self.tokenizer.decode(list(tokens), skip_special_tokens=True)

    def _step(self, tokens: Sequence[int], cache, every_logit: bool = False):
        ids = self._torch.tensor([list(tokens)], device=self.device)
        # output_hidden_states[-1] is the state after the final norm, the input of the output layer.
        return self.model(input_ids=ids, past_key_values=cache, use_cache=True, output_hidden_states=True, logits_to_keep=0 if every_logit else 1)

    def generate(self, prompt: Sequence[int], *, max_tokens: int, temperature: float, seed: int, tools: str | None = None, on_text: OnText | None = None) -> Generation:
        room = self.context_length - len(prompt)
        if room < 1:
            raise ContextOverflow(f"prompt has {len(prompt)} tokens, the model reads at most {self.context_length - 1}")
        limit = min(max_tokens, room)
        emit = TextEmitter(on_text)
        tokens: list[int] = []
        rows, sent = [], ""
        with self._lock, self._torch.inference_mode():
            out = self._step(prompt, None)
            while True:
                rows.append(out.hidden_states[-1][0, -1])
                tokens.append(sample_token(out.logits[0, -1].float().cpu().numpy(), temperature, seed, len(tokens)))
                text = self.decode(tokens)
                if text.startswith(sent) and not text.endswith("\ufffd"):
                    emit.push(text[len(sent):].encode())
                    sent = text
                if tokens[-1] in self.stops or len(tokens) >= limit:
                    break
                out = self._step(tokens[-1:], out.past_key_values)
            fingerprints = build_fingerprints_torch(self._torch.stack(rows))
        content = self.decode(tokens)
        if content.startswith(sent):
            emit.push(content[len(sent):].encode(), final=True)
        return Generation(tokens, "stop" if tokens[-1] in self.stops else "length", fingerprints, content)

    def prefill(self, prompt: Sequence[int], output: Sequence[int]) -> Prefill:
        if len(prompt) + len(output) > self.context_length:
            raise ContextOverflow("recorded turn is longer than the model's context")
        if not output:
            return Prefill(np.empty((0, 0), dtype=np.uint16), [])
        tokens = [*prompt, *output[:-1]]
        if any(not 0 <= t < self.model.config.get_text_config().vocab_size for t in tokens):
            raise ValueError("token id outside the vocabulary")
        with self._lock, self._torch.inference_mode():
            out = self._step(tokens, None, every_logit=True)
            hidden = out.hidden_states[-1][0, len(prompt) - 1 :]
            best = out.logits[0, len(prompt) - 1 :].argmax(-1).tolist()
            return Prefill(tensor_bits(hidden), [int(t) for t in best])

    def close(self) -> None:
        with self._lock:
            self.model = None
            if self.device.startswith("cuda"):
                self._torch.cuda.empty_cache()
            elif self.device == "mps":
                self._torch.mps.empty_cache()
