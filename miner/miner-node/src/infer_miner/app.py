"""HTTP surface of the miner node (SPEC section 13)."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import replace
from typing import Any, AsyncIterator

from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response, StreamingResponse

from . import DEMO_LABEL, __version__
from . import protocol as p
from .chain import Chain, ChainError
from .config import Settings
from .engine import ApiError, Engine, PreparedTurn, ServedModel
from .journal import Journal
from .limits import RateLimiter
from .models.registry import builtin_path, describe, load_backend
from .relay import Relay
from .tasks import Tasks
from .worker import Worker

log = logging.getLogger("infer.app")
PING_SECONDS = 10
#: Requests whose signature needs a chain read before it can be accepted run apart from those of known buyers.
UNKNOWN_WORKERS = 4
UNKNOWN_QUEUE = 64


def load_models(s: Settings) -> list[ServedModel]:
    options = {"vllm": {"tool_parser": s.VLLM_TOOL_PARSER, "engine_options": {"max_num_seqs": s.turns_at_once, **s.VLLM_OPTIONS}}, "transformers": s.TRANSFORMERS_OPTIONS}
    out = []
    for spec in s.MODELS:
        info = describe(spec, tool_calls=s.VLLM_TOOL_PARSER is not None, cache=s.DATA_DIR / "model-hashes.json")
        path = spec.path
        if s.DEMO_CHEAT and spec.model_id == "infer-ref-a":
            path = builtin_path("infer-ref-b")
            log.warning("DEMO_CHEAT is on: infer-ref-b answers for infer-ref-a, so audits of this miner should fail")
        backend = load_backend(path, spec.runtime, **options.get(spec.runtime, {}))
        if spec.runtime == "transformers":
            info = replace(info, context_length=min(info.context_length, backend.context_length))  # customers see the limit of this machine
        out.append(ServedModel(info, backend, s.PRICE_INPUT_PER_M, s.PRICE_OUTPUT_PER_M))
        log.info("loaded %s (%s, %s parameters)", info.model_id, info.model_hash, info.parameters)
    return out


def build_app(settings: Settings, *, chain: Chain | None = None, models: list[ServedModel] | None = None, journal: Journal | None = None, start_worker: bool = True, http=None) -> FastAPI:
    s = settings
    chain = chain or Chain(s.RPC_URL, s.CHAIN_ID, s.DEPLOYMENTS_JSON, s.MINER_PRIVATE_KEY.get_secret_value(), s.RPC_FALLBACK_URL)
    if s.OWNER_WALLET:
        chain.use_owner(s.OWNER_WALLET)
        s = s.with_endpoint(chain.address)
    journal = journal or Journal(s.DATA_DIR / f"journal-{s.CHAIN_ID}-{chain.address}.sqlite")
    engine = Engine(chain, journal, models or load_models(s), s.EVIDENCE_URL, s.turns_at_once, s.COSIGN_WAIT_SECONDS, http)
    worker = Worker(s, chain, journal, engine)
    tasks = Tasks(engine) if s.ANSWER_TASKS else None
    relay = Relay(s.RELAY_URL, s.CHAIN_ID, chain.key, s.PORT, s.MAX_BODY_BYTES, chain.address) if s.RELAY_URL and start_worker else None

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if start_worker:
            await run_in_threadpool(chain.check_chain_id)
            log.info("registration: %s", await run_in_threadpool(worker.register))
            worker.ticker.start()
        if relay:
            relay.start()
        yield
        if relay:
            await run_in_threadpool(relay.stop)
        await run_in_threadpool(worker.ticker.stop)
        unknown.shutdown(wait=False, cancel_futures=True)
        for m in engine.models.values():
            m.backend.close()

    app = FastAPI(title="infer-miner", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.engine, app.state.worker = engine, worker

    @app.exception_handler(ApiError)
    async def _api_error(_: Request, e: ApiError) -> JSONResponse:
        return JSONResponse(e.body(), status_code=e.status)

    @app.exception_handler(ChainError)
    async def _chain_error(_: Request, e: ChainError) -> JSONResponse:
        log.warning("chain error: %s", e)
        return JSONResponse({"error": {"code": "chain_error", "message": str(e)}}, status_code=502)

    async def body_of(request: Request) -> Any:
        chunks, size = [], 0
        async for chunk in request.stream():
            size += len(chunk)
            if size > s.MAX_BODY_BYTES:
                raise ApiError(413, "body_too_large", f"The body may have at most {s.MAX_BODY_BYTES} bytes")
            chunks.append(chunk)
        try:
            return p.loads_json(b"".join(chunks))
        except ValueError:
            raise ApiError(400, "invalid_json", "The body is not valid JSON") from None

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {"ok": True, "service": "miner-node", "version": __version__, "problems": worker.ticker.public_errors(), **({"relay": relay.connected} if relay else {})}

    @app.get("/info")
    def info() -> dict[str, Any]:
        out: dict[str, Any] = {"miner": chain.address, "demo": s.MINER_MODE == "demo"}
        if out["demo"]:
            out["demoLabel"] = DEMO_LABEL
        out["models"] = [
            {
                "modelId": m.info.model_id, "modelHash": m.info.model_hash, "priceInPerM": str(m.price_in), "priceOutPerM": str(m.price_out),
                "contextLength": m.info.context_length, "toolCalls": m.info.tool_calls,
            }
            for m in engine.models.values()
        ]
        out["tier"] = "SOFT"
        return out

    unknown = ThreadPoolExecutor(UNKNOWN_WORKERS, thread_name_prefix="unknown-buyer")
    unknown_limit = RateLimiter(s.UNKNOWN_REQUESTS_PER_MINUTE)
    waiting = 0

    async def gated(request: Request, purpose: str, work_id: str, body: Any, fn, *args: Any) -> Any:
        """Runs `fn`. Buyers recognised by their signature go straight on. Everybody else can only use up a small pool of
        threads and a limited number of chain reads, so strangers cannot keep a paying buyer waiting."""
        nonlocal waiting
        if await run_in_threadpool(engine.recognises, purpose, work_id, body):
            return await run_in_threadpool(fn, *args)
        if not unknown_limit.allow(request.client.host if request.client else ""):
            raise ApiError(429, "rate_limited", "Too many requests that are not signed by a known buyer. Try again in a minute")
        if waiting >= UNKNOWN_QUEUE:
            raise ApiError(503, "busy", "Too many requests at once. Try again shortly")
        waiting += 1
        try:
            return await asyncio.get_running_loop().run_in_executor(unknown, fn, *args)
        finally:
            waiting -= 1

    async def turn(kind: str, work_id: str, request: Request) -> Response:
        body = await body_of(request)
        prepared = await gated(request, "turn", work_id, body, engine.prepare, kind, work_id, body)
        if body["request"].get("stream") is True:
            options = body["request"].get("stream_options")
            return StreamingResponse(
                stream(prepared, isinstance(options, dict) and options.get("include_usage") is True), media_type="text/event-stream",
                headers={"cache-control": "no-cache", "x-accel-buffering": "no"},
            )
        task = start(prepared, None)
        return JSONResponse(await asyncio.wrap_future(task))

    def start(prepared: PreparedTurn, on_text):
        """The turn runs in its own thread and is journaled even when the client goes away: the work was done."""
        future: Future = Future()

        def work() -> None:
            try:
                future.set_result(engine.run(prepared, on_text))
            except ApiError as e:
                future.set_exception(e)
            except BaseException as e:  # noqa: BLE001 - reported to the caller without internals
                log.exception("turn failed")
                future.set_exception(ApiError(500, "model_error", f"The model could not finish this turn ({type(e).__name__})"))

        threading.Thread(target=work, name="turn", daemon=True).start()
        return future

    async def stream(prepared: PreparedTurn, include_usage: bool) -> AsyncIterator[bytes]:
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue()

        def put(item: Any) -> None:
            try:
                loop.call_soon_threadsafe(queue.put_nowait, item)
            except RuntimeError:
                pass  # the client left and the server is shutting down

        future = start(prepared, lambda text: put(("text", text)))
        future.add_done_callback(lambda f: put(("done", f)))
        base: dict[str, Any] | None = None
        head = {"id": f"chatcmpl-{prepared.work['work_id'][2:18]}-{prepared.index}", "object": "chat.completion.chunk", "created": int(time.time()), "model": prepared.request["model"]}

        def chunk(delta: dict[str, Any], finish: str | None = None) -> bytes:
            return sse({**head, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]})

        yield chunk({"role": "assistant", "content": ""})
        while base is None:
            try:
                kind, value = await asyncio.wait_for(queue.get(), PING_SECONDS)
            except asyncio.TimeoutError:
                yield b": working\n\n"
                continue
            if kind == "text":
                yield chunk({"content": value})
                continue
            error = value.exception()
            if error is not None:
                yield sse(error.body() if isinstance(error, ApiError) else {"error": {"code": "model_error", "message": "The turn failed"}})
                yield b"data: [DONE]\n\n"
                return
            base = value.result()
        choice = base["choices"][0]
        if calls := choice["message"].get("tool_calls"):
            yield chunk({"tool_calls": [{"index": i, **c} for i, c in enumerate(calls)]})
        yield chunk({}, choice["finish_reason"])
        if include_usage:
            yield sse({**head, "choices": [], "usage": base["usage"]})
        yield b"event: infer\n" + sse(base["infer"])
        yield b"data: [DONE]\n\n"

    @app.post("/channels/{work_id}/turns")
    async def channel_turn(work_id: str, request: Request) -> Response:
        return await turn("channel", work_id, request)

    @app.post("/sessions/{work_id}/turns")
    async def session_turn(work_id: str, request: Request) -> Response:
        return await turn("session", work_id, request)

    @app.post("/tasks")
    async def task(request: Request) -> dict[str, Any]:
        if tasks is None:
            raise ApiError(404, "no_tasks", "This miner answers customers only")
        body = await body_of(request)
        if not unknown_limit.allow(request.client.host if request.client else ""):
            raise ApiError(429, "rate_limited", "Too many requests that are not signed by a known buyer. Try again in a minute")
        return await run_in_threadpool(tasks.run, body)

    @app.post("/channels/{work_id}/state", status_code=204)
    async def channel_state(work_id: str, request: Request) -> Response:
        body = await body_of(request)
        await gated(request, "state", work_id, body, engine.post_state, work_id, body)
        return Response(status_code=204)

    @app.post("/channels/{work_id}/close")
    async def channel_close(work_id: str, request: Request) -> dict[str, Any]:
        body = await body_of(request)
        return await gated(request, "state", work_id, body, engine.close_channel, work_id, body)

    @app.post("/sessions/{work_id}/cosign")
    async def session_cosign(work_id: str, request: Request) -> dict[str, Any]:
        body = await body_of(request)
        return await gated(request, "result", work_id, body, engine.cosign, work_id, body)

    return app


def sse(data: Any) -> bytes:
    return b"data: " + json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode() + b"\n\n"
