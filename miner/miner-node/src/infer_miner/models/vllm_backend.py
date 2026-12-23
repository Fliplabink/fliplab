"""vLLM runtime for GPU miners.

The node itself is the OpenAI-compatible server: it feeds token ids to vLLM's asynchronous engine in this process and
gets text back, so prompts, output tokens and hidden states belong to the same run. Fingerprints are built in the
vLLM worker (vllm_worker.py). Turns run together: vLLM batches whatever is waiting.

Checked against vLLM 0.35.0, the version pinned in pyproject.toml. docs/miners.md says what was run and on which hardware.
"""

from __future__ import annotations

import asyncio
import os
import threading
import uuid
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from ..fingerprint.core import encode_fingerprints
from ..protocol import loads_json
from .base import Backend, ContextOverflow, Generation, OnText, Prefill, TextEmitter
from .hashing import context_length, count_parameters
from .transformers_backend import chat_tokens, stop_tokens

EXTENSION = "infer_miner.models.vllm_worker.FingerprintExtension"

#: What the fingerprints depend on.
FIXED = {"worker_extension_cls": EXTENSION, "trust_remote_code": False}
#: Turns in one batch unless VLLM_OPTIONS says otherwise. More would wait inside vLLM.
MAX_TURNS = 32
#: Time an engine gets to stop by itself. vLLM kills what is left after that.
STOP_SECONDS = 30
REFUSED = ("model", *FIXED, "speculative_config")


def _tool_parsers():
    try:
        from vllm.tool_parsers import ToolParserManager
    except ImportError:
        from vllm.entrypoints.openai.tool_parsers import ToolParserManager
    return ToolParserManager


async def _cancel_all() -> None:
    tasks = asyncio.all_tasks() - {asyncio.current_task()}
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


class VllmBackend(Backend):
    name = "vllm"

    def __init__(self, path: Path, tool_parser: str | None = None, engine_options: Mapping[str, Any] | None = None):
        try:
            from vllm import AsyncEngineArgs
            from vllm.v1.engine.async_llm import AsyncLLM
        except ImportError as e:
            raise RuntimeError(f"The vllm runtime needs a GPU machine with vLLM installed: pip install 'infer-miner[gpu]'. The import failed with: {e}") from e
        path = Path(path)
        options = {**(engine_options or {})}
        for name in REFUSED:
            if name in options:
                raise ValueError(f"VLLM_OPTIONS must not set {name}")
        # A fresh engine process each time, so that a second engine in this process does not inherit state of the first.
        os.environ.setdefault("VLLM_WORKER_MULTIPROC_METHOD", "spawn")
        self.parameters = count_parameters(path)
        self.context_length = min(context_length(path), int(options.get("max_model_len") or context_length(path)))
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, name="vllm", daemon=True)
        self._thread.start()
        self._engine = None
        self._idle = threading.Condition()
        self._running = 0
        self._closed = False

        async def create():
            self._engine = AsyncLLM.from_engine_args(AsyncEngineArgs(model=str(path), **FIXED, **{"max_num_seqs": MAX_TURNS, **options}))
            await self._engine.collective_rpc("infer_install")
            tokenizer = self._engine.get_tokenizer()
            return await tokenizer if asyncio.iscoroutine(tokenizer) else tokenizer

        try:
            self.tokenizer = self._await(create())
            self.stops = stop_tokens(path, self.tokenizer)
            self.tool_calls = tool_parser is not None
            self._parser = _tool_parsers().get_tool_parser(tool_parser) if tool_parser else None
        except BaseException:
            self.close()
            raise

    def _await(self, coro):
        return asyncio.run_coroutine_threadsafe(coro, self._loop).result()

    @contextmanager
    def _turn(self):
        """Keeps the engine open while a turn runs."""
        with self._idle:
            if self._closed:
                raise RuntimeError("the engine is closed")
            self._running += 1
        try:
            yield
        finally:
            with self._idle:
                self._running -= 1
                self._idle.notify_all()

    async def _recorded(self, prompt: Sequence[int], first: int, params, emit: TextEmitter | None, method: str, output_tokens: int | None = None):
        """Runs one request and collects the rows from position `first` - 1 on. Returns (tokens, answer of `method`)."""
        turn = uuid.uuid4().hex
        await self._engine.collective_rpc("infer_begin", args=(turn, first))
        try:
            tokens = await self._tokens(prompt, params, emit, turn)
            return tokens, await self._collect(method, turn, len(tokens) if output_tokens is None else output_tokens)
        except BaseException:
            with suppress(Exception):  # the first error is the one to report
                await self._engine.collective_rpc("infer_drop", args=(turn,))
            raise

    def encode_chat(self, messages: Sequence[Mapping[str, str]], tools: str | None = None) -> list[int]:
        return chat_tokens(self.tokenizer, messages, tools)

    def decode(self, tokens: Sequence[int]) -> str:
        return self.tokenizer.decode(list(tokens), skip_special_tokens=True)

    async def _tokens(self, prompt: Sequence[int], params, emit: TextEmitter | None, request_id: str | None = None) -> list[int]:
        tokens: list[int] = []
        sent = ""
        async for out in self._engine.generate({"prompt_token_ids": list(prompt)}, params, request_id=request_id or uuid.uuid4().hex):
            tokens = list(out.outputs[0].token_ids)
            if emit:
                text = self.decode(tokens)
                if text.startswith(sent) and not text.endswith("\ufffd"):
                    emit.push(text[len(sent):].encode())
                    sent = text
        if emit:
            text = self.decode(tokens)
            if text.startswith(sent):
                emit.push(text[len(sent):].encode(), final=True)
        return tokens

    async def _collect(self, method: str, *args: Any):
        """One worker per GPU answers; only the ones with the last layer have rows, and tensor-parallel copies are equal."""
        answers = [a for a in await self._engine.collective_rpc(method, args=args) if a is not None]
        if not answers:
            raise RuntimeError("no vLLM worker returned hidden states")
        return answers[0]

    def generate(self, prompt: Sequence[int], *, max_tokens: int, temperature: float, seed: int, tools: str | None = None, on_text: OnText | None = None) -> Generation:
        from vllm import SamplingParams

        room = self.context_length - len(prompt)
        if room < 1:
            raise ContextOverflow(f"prompt has {len(prompt)} tokens, the model reads at most {self.context_length - 1}")
        params = SamplingParams(
            temperature=temperature, seed=seed, max_tokens=min(max_tokens, room), stop_token_ids=sorted(self.stops), detokenize=False,
        )
        # With tools the text may be a call, so nothing is streamed until the parser has seen all of it.
        emit = TextEmitter(on_text if not tools else None)
        with self._turn():
            tokens, selected = self._await(self._recorded(prompt, len(prompt), params, emit, "infer_finish"))
        fingerprints = encode_fingerprints(selected)
        content, calls = self.decode(tokens), None
        finish = "stop" if tokens and tokens[-1] in self.stops else "length"
        if tools and self._parser:
            content, calls = self._parse_tools(tokens, tools)
            if calls:
                finish = "tool_calls"
            if content and on_text:
                on_text(content)
        return Generation(tokens, finish, fingerprints, content, calls)

    def _parse_tools(self, tokens: list[int], tools: str) -> tuple[str, list[dict] | None]:
        try:
            from vllm.entrypoints.openai.chat_completion.protocol import ChatCompletionRequest
        except ImportError:
            from vllm.entrypoints.openai.protocol import ChatCompletionRequest

        kept = tokens[:-1] if tokens and tokens[-1] in self.stops else tokens
        text = self.tokenizer.decode(kept, skip_special_tokens=False)
        request = ChatCompletionRequest(model="local", messages=[], tools=loads_json(tools), tool_choice="auto")
        found = self._parser(self.tokenizer, request.tools).extract_tool_calls(text, request)
        if not found.tools_called:
            return self.decode(tokens), None
        calls = [{"id": c.id, "type": "function", "function": {"name": c.function.name, "arguments": c.function.arguments}} for c in found.tool_calls]
        return found.content or "", calls

    def prefill(self, prompt: Sequence[int], output: Sequence[int]) -> Prefill:
        """Runs prompt + recorded output as one prompt and asks for a single token, which is thrown away."""
        from vllm import SamplingParams

        if len(prompt) + len(output) > self.context_length:
            raise ContextOverflow("recorded turn is longer than the model's context")
        if not output:
            return Prefill(np.empty((0, 0), dtype=np.uint16), [])
        full = [*prompt, *output[:-1]]
        # A cached prefix would skip positions the comparison needs.
        params = SamplingParams(temperature=0, max_tokens=1, detokenize=False, skip_reading_prefix_cache=True)
        with self._turn():
            _, (data, width) = self._await(self._recorded(full, len(prompt), params, None, "infer_finish_hidden", len(output)))
        return Prefill(np.frombuffer(data, dtype=np.uint16).reshape(-1, width), [])

    def close(self) -> None:
        """Stops the engine and returns when its processes have ended: only then is the GPU memory free for another engine."""
        with self._idle:
            self._closed = True  # no new turns; those that run may finish
            self._idle.wait_for(lambda: self._running == 0, STOP_SECONDS)
            engine, self._engine = self._engine, None
            if self._loop.is_closed():
                return
            if engine is not None:
                engine.shutdown(timeout=STOP_SECONDS)
            with suppress(TimeoutError):
                asyncio.run_coroutine_threadsafe(_cancel_all(), self._loop).result(STOP_SECONDS)
            self._loop.call_soon_threadsafe(self._loop.stop)
            self._thread.join(STOP_SECONDS)
            if not self._thread.is_alive():
                self._loop.close()
