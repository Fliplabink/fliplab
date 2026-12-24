"""HTTP surface: GET /health, GET /audits, GET /disputes, GET /epochs/{n}/sample."""

from __future__ import annotations

import json
import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from infer_miner.chain import Chain
from infer_miner.limits import RateLimiter

from . import __version__
from .checker import ModelLibrary
from .config import Settings
from .service import Auditor
from .store import Store


def build_auditor(s: Settings, **parts: Any) -> Auditor:
    chain = parts.get("chain") or Chain(s.RPC_URL, s.CHAIN_ID, s.DEPLOYMENTS_JSON, s.AUDITOR_KEY.get_secret_value(), s.RPC_FALLBACK_URL)
    chain.check_chain_id()
    store = parts.get("store") or Store(s.DATA_DIR / f"auditor-{s.CHAIN_ID}-{chain.addresses['DisputeManager']}.sqlite")
    library = parts.get("library") or ModelLibrary(s.AUDITOR_MODELS_DIR, s.AUDITOR_RUNTIME, s.DATA_DIR / "model-hashes.json")
    if s.AUDITOR_FETCH_MODELS:
        library.expect_known_models()
    return Auditor(s, chain, store, library, parts.get("http"))


def build_app(s: Settings, *, start: bool = True, **parts: Any) -> FastAPI:
    auditor = build_auditor(s, **parts)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if start:
            auditor.ticker.start()
            auditor.fetcher.start()
            if auditor.points:
                auditor.points_ticker.start()
        yield
        await run_in_threadpool(auditor.ticker.stop)
        if auditor.points:
            await run_in_threadpool(auditor.points_ticker.stop)

    app = FastAPI(title="infer-auditor", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.auditor = auditor

    limiter = RateLimiter(s.RATE_LIMIT_PER_MIN)

    @app.middleware("http")
    async def _limit(request: Request, call_next) -> Response:
        if request.url.path != "/health" and not limiter.allow(request.client.host if request.client else ""):
            return JSONResponse({"error": {"code": "rate_limited", "message": "Too many requests, try again in a minute"}}, status_code=429)
        response = await call_next(request)
        if request.url.path.startswith("/points"):
            response.headers["access-control-allow-origin"] = "*"  # public, and read by the website
        return response

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {
            "ok": True, "service": "auditor", "version": __version__, "epochMode": s.AUDIT_EPOCH_MODE, "rateBps": s.AUDIT_RATE_BPS,
            "models": auditor.library.hashes, "modelsExpected": auditor.library.expected, "problems": auditor.ticker.public_errors() | auditor.fetcher.public_errors() | auditor.points_ticker.public_errors(),
        }

    @app.get("/audits")
    def audits(limit: int = Query(50, ge=1, le=100), before: int | None = Query(None, ge=0)) -> dict[str, Any]:
        rows = auditor.store.rows("SELECT rowid AS id, * FROM audits WHERE rowid < ? ORDER BY rowid DESC LIMIT ?", 2**62 if before is None else before, limit + 1)
        return {
            "items": [
                {
                    "workId": r["work_id"], "turnIndex": r["turn_index"], "outcome": r["outcome"], "reason": r["reason"], "detail": json.loads(r["detail"] or "{}"),
                    "evidenceHash": r["evidence_hash"] or None, "seed": r["seed"], "seedSource": r["seed_source"], "weakSeed": bool(r["weak"]), "txHash": r["tx_hash"], "at": r["updated_at"],
                }
                for r in rows[:limit]
            ],
            "nextCursor": str(rows[limit - 1]["id"]) if len(rows) > limit else None,
        }

    @app.get("/disputes")
    def disputes() -> dict[str, Any]:
        rows = auditor.store.rows("SELECT * FROM disputes ORDER BY updated_at DESC LIMIT 100")
        return {"items": [{"disputeId": r["dispute_id"], "workId": r["work_id"], "status": r["status"], "note": r["note"], "at": r["updated_at"]} for r in rows], "nextCursor": None}

    @app.get("/epochs/{epoch}/sample")
    def epoch_sample(epoch: int) -> dict[str, Any]:
        """The sample as it was drawn. `infer-auditor sample` recomputes it from the chain."""
        stored = auditor.store.get(f"sample:{epoch}")
        if stored is None:
            raise HTTPException(404, f"epoch {epoch} is not drawn yet")
        return json.loads(stored)

    if auditor.points:
        points = auditor.points
        kept: dict[str, Any] = {"until": 0.0}

        @app.get("/points")
        def overview() -> dict[str, Any]:
            if time.monotonic() >= kept["until"]:
                kept.update(body=points.overview(), until=time.monotonic() + 60)
            return kept["body"]

        @app.get("/points/tasks")
        def point_tasks(miner: str | None = Query(None, pattern="^0x[0-9a-fA-F]{40}$"), limit: int = Query(50, ge=1, le=100), before: int | None = Query(None, ge=0)) -> dict[str, Any]:
            rows = points.tasks(miner and miner.lower(), 2**62 if before is None else before, limit + 1)
            return {"items": rows[:limit], "nextCursor": str(rows[limit - 1]["n"]) if len(rows) > limit else None}

        @app.get("/points/list")
        def point_list() -> dict[str, Any]:
            return points.payout()

    return app
