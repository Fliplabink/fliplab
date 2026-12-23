"""HTTP helpers: JSON errors as exceptions, server-sent events, evidence downloads."""

from __future__ import annotations

import json
from typing import Any, Iterator

import httpx

from . import encoding as enc
from .errors import HttpStatusError, InferError

MAX_EVIDENCE_BYTES = 64 * 1024 * 1024


def raise_for_status(r: httpx.Response) -> None:
    if r.is_success:
        return
    r.read()
    try:
        body: Any = enc.loads_json(r.content)
    except ValueError:
        body = r.text[:500]
    err = body.get("error") if isinstance(body, dict) else None
    err = err if isinstance(err, dict) else {}
    raise HttpStatusError(r.status_code, str(err.get("code") or f"http_{r.status_code}"), str(err.get("message") or f"The server answered with status {r.status_code}"), body)


def post_json(client: httpx.Client, url: str, body: Any, timeout: float = 30) -> Any:
    try:
        r = client.post(url, content=json.dumps(body, ensure_ascii=False).encode("utf-8"), headers={"content-type": "application/json"}, timeout=timeout)
    except httpx.HTTPError as e:
        raise InferError("unreachable", f"Could not reach {httpx.URL(url).host}") from e
    raise_for_status(r)
    try:
        return enc.loads_json(r.content) if r.content else None
    except ValueError:
        raise InferError("bad_response", f"{httpx.URL(url).host} did not answer with valid JSON") from None


def read_sse(lines: Iterator[str]) -> Iterator[tuple[str, str]]:
    """Yields (event, data)."""
    event, data = "", []
    for line in lines:
        if line == "":
            if data:
                yield event or "message", "\n".join(data)
            event, data = "", []
        elif not line.startswith(":"):
            field, _, value = line.partition(":")
            value = value.removeprefix(" ")
            if field == "event":
                event = value
            elif field == "data":
                data.append(value)
    if data:
        yield event or "message", "\n".join(data)


def fetch_evidence(base_url: str, evidence_hash: str, client: httpx.Client | None = None, max_bytes: int = MAX_EVIDENCE_BYTES) -> bytes:
    """Downloads evidence and refuses content whose sha256 differs from the id."""
    own = client or httpx.Client()
    out = bytearray()
    try:
        with own.stream("GET", f"{base_url.rstrip('/')}/evidence/{enc.to_hex(enc.bytes32(evidence_hash))[2:]}", timeout=60) as r:
            raise_for_status(r)
            for part in r.iter_bytes():
                out += part
                if len(out) > max_bytes:
                    raise InferError("too_large", "The evidence file is larger than allowed")
    except httpx.HTTPError as e:
        raise InferError("unreachable", "Could not download the evidence") from e
    finally:
        if client is None:
            own.close()
    if enc.sha256_hex(bytes(out)) != evidence_hash.lower():
        raise InferError("hash_mismatch", "The downloaded evidence does not match its hash")
    return bytes(out)
