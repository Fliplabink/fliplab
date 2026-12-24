"""Reaches customers without a public address: one outgoing connection to a relay, which passes their requests to this node.

The other half is relay.mjs. The relay sees what passes through it, as any server in front of a miner would. It cannot change
a request or a result unnoticed, because buyers sign the one and this miner signs the other. This side does not trust it either:
only the routes that are public anyway can be asked for, and only of this node.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import re
import struct
import threading
from typing import Any
from urllib.parse import urlparse

import httpx
from eth_account import Account
from eth_account.messages import encode_defunct

log = logging.getLogger("infer.relay")

ROUTES = {
    "GET": re.compile(r"/(health|info)"),
    "POST": re.compile(r"/(channels/0x[0-9a-fA-F]{64}/(turns|state|close)|sessions/0x[0-9a-fA-F]{64}/(turns|cosign)|tasks)"),
}
REQUEST, CANCEL, HEAD, DATA, END, FAIL = 1, 2, 3, 4, 5, 6
KEPT = ("content-type", "cache-control", "retry-after", "x-accel-buffering")
PIECE = 256 * 1024
MAX_AT_ONCE = 160  # the relay sends at most 128


def endpoint(relay_url: str, miner: str) -> str:
    """The address customers use for this miner."""
    return f"{relay_url}/m/{miner.lower()}"


def login_message(host: str, chain_id: int, miner: str, nonce: str) -> str:
    return f"Relay login\nserver: {host}\nchain: {chain_id}\nminer: {miner.lower()}\nnonce: {nonce}"


def frame(kind: int, number: int, content: bytes = b"") -> bytes:
    return struct.pack(">BI", kind, number) + content


def local_request(content: bytes) -> tuple[str, str, dict[str, str], bytes]:
    """(method, path, headers, body) of a request from the relay. ValueError when it is not one of the public routes."""
    line, _, body = content.partition(b"\n")
    head = json.loads(line)
    method, path = head["method"], head["path"]
    if method not in ROUTES or not isinstance(path, str) or not ROUTES[method].fullmatch(path):
        raise ValueError("not a public route")
    headers = {k: v for k, v in (("content-type", head.get("type")), ("accept", head.get("accept"))) if isinstance(v, str) and v.isascii() and v.isprintable()}
    try:
        # The limits for strangers count each customer apart, not the relay as one.
        headers["x-forwarded-for"] = str(ipaddress.ip_address(head.get("client")))
    except ValueError:
        pass
    return method, path, headers, body


class Relay:
    def __init__(self, url: str, chain_id: int, key: bytes, port: int, max_body: int = 8 * 1024 * 1024, miner: str | None = None):
        u = urlparse(url)
        self._url = f"{'wss' if u.scheme == 'https' else 'ws'}://{u.netloc}{u.path}/m/connect"
        self._host, self._chain_id, self._account = u.netloc.lower(), chain_id, Account.from_key(key)
        self._miner = (miner or self._account.address).lower()  # with an owner's wallet the miner is a contract, for which this key signs
        self._local, self._max = f"http://127.0.0.1:{port}", max_body + 64 * 1024
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._run, name="relay", daemon=True)
        self._task: asyncio.Task | None = None
        self._stopping = False
        self.connected = False
        self.problem: str | None = "not connected to the relay yet"

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stopping = True
        if self._thread.is_alive():
            self._loop.call_soon_threadsafe(lambda: self._task and self._task.cancel())
            self._thread.join(10)

    def _run(self) -> None:
        self._task = self._loop.create_task(self._stay_connected())
        try:
            self._loop.run_until_complete(self._task)
        except asyncio.CancelledError:
            pass
        finally:
            self._loop.close()

    async def _stay_connected(self) -> None:
        pause = 1.0
        while not self._stopping:
            try:
                await self._connection()
                self.problem = "the relay closed the connection"
            except Exception as e:  # noqa: BLE001 - whatever ended it, the answer is to connect again
                self.problem = str(e) if isinstance(e, Refused) else f"the relay cannot be reached ({type(e).__name__})"
            pause = 1.0 if self.connected else min(pause * 2, 30.0)
            self.connected = False
            log.warning("%s, next attempt in %.0f s", self.problem, pause)
            await asyncio.sleep(pause)

    async def _connection(self) -> None:
        from websockets.asyncio.client import connect

        limits = httpx.Limits(max_connections=None, max_keepalive_connections=20)
        async with (
            httpx.AsyncClient(base_url=self._local, timeout=httpx.Timeout(10, read=None), limits=limits, trust_env=False) as http,
            connect(self._url, max_size=self._max, max_queue=16, compression=None, open_timeout=20, ping_interval=20, ping_timeout=30, close_timeout=5) as ws,
        ):
            await asyncio.wait_for(self._login(ws), 30)
            self.connected, self.problem = True, None
            log.info("connected to the relay")
            running: dict[int, asyncio.Task] = {}
            try:
                async for message in ws:
                    if not isinstance(message, bytes) or len(message) < 5:
                        continue
                    kind, number = struct.unpack(">BI", message[:5])
                    if kind == CANCEL and number in running:
                        running[number].cancel()
                    elif kind == REQUEST and number not in running:
                        if len(running) >= MAX_AT_ONCE:
                            await ws.send(frame(FAIL, number))
                            continue
                        task = running[number] = asyncio.create_task(self._answer(ws, http, number, message[5:]))
                        task.add_done_callback(lambda _, n=number: running.pop(n, None))
            finally:
                tasks = list(running.values())
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

    async def _login(self, ws) -> None:
        hello = json.loads(await ws.recv())
        if hello.get("type") != "hello" or not re.fullmatch(r"[0-9a-f]{64}", str(hello.get("nonce"))):
            raise Refused("the relay does not speak this language")
        miner = self._miner
        # The text names the relay this node called, so another server cannot use the signature to pass for this miner.
        signed = self._account.sign_message(encode_defunct(text=login_message(self._host, self._chain_id, miner, hello["nonce"])))
        await ws.send(json.dumps({"type": "login", "miner": miner, "signature": "0x" + bytes(signed.signature).hex()}))
        reply = json.loads(await ws.recv())
        if reply.get("type") != "ready":
            raise Refused(f"the relay refused: {str(reply.get('reason'))[:200]}")

    async def _answer(self, ws, http: httpx.AsyncClient, number: int, content: bytes) -> None:
        from websockets.exceptions import ConnectionClosed

        try:
            method, path, headers, body = local_request(content)
            async with http.stream(method, path, headers=headers, content=body) as r:
                head: dict[str, Any] = {"status": r.status_code, "headers": {k: r.headers[k] for k in KEPT if k in r.headers}}
                await ws.send(frame(HEAD, number, json.dumps(head).encode()))
                async for piece in r.aiter_bytes():
                    for i in range(0, len(piece), PIECE):
                        await ws.send(frame(DATA, number, piece[i : i + PIECE]))
            await ws.send(frame(END, number))
        except ConnectionClosed:
            pass  # the customer asks again, and finished work is in the journal
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as e:
            log.info("request through the relay failed: %s", type(e).__name__)
            try:
                await ws.send(frame(FAIL, number))
            except ConnectionClosed:
                pass


class Refused(Exception):
    pass
