"""Paid turns from the buyer's side: ChannelSession (pay per turn) and SessionFlow (one flat fee)."""

from __future__ import annotations

import base64
import binascii
import json
import os
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Mapping, Protocol, Sequence

import httpx

from . import encoding as enc
from .client import InferClient, Tx
from .encoding import ChannelState, TranscriptEntry, WorkResult, ZERO_HASH
from .errors import InferError, TurnRefused
from .http import fetch_evidence, post_json, raise_for_status, read_sse

OnChunk = Callable[[dict[str, Any]], None]


class ChannelStore(Protocol):
    def get(self, channel_id: str) -> dict[str, Any] | None: ...
    def put(self, record: dict[str, Any]) -> None: ...
    def list(self) -> list[dict[str, Any]]: ...


class FileChannelStore:
    """Same format as FileChannelStore of @infer/sdk/node: one owner-only JSON file per channel, replaced atomically."""

    def __init__(self, directory: str | Path):
        self.dir = Path(directory)

    def _file(self, channel_id: str) -> Path:
        return self.dir / f"{enc.to_hex(enc.bytes32(channel_id))}.json"

    def get(self, channel_id: str) -> dict[str, Any] | None:
        try:
            return json.loads(self._file(channel_id).read_text("utf-8"))
        except FileNotFoundError:
            return None

    def put(self, record: dict[str, Any]) -> None:
        self.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd, tmp = tempfile.mkstemp(dir=self.dir, suffix=".tmp")  # mkstemp creates the file with mode 0600
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(record, f, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self._file(record["channelId"]))
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise

    def list(self) -> list[dict[str, Any]]:
        return [json.loads(p.read_text("utf-8")) for p in sorted(self.dir.glob("0x*.json"))] if self.dir.exists() else []


class MemoryChannelStore:
    def __init__(self) -> None:
        self._d: dict[str, str] = {}

    def get(self, channel_id: str) -> dict[str, Any] | None:
        v = self._d.get(channel_id.lower())
        return json.loads(v) if v else None

    def put(self, record: dict[str, Any]) -> None:
        self._d[record["channelId"].lower()] = json.dumps(record)

    def list(self) -> list[dict[str, Any]]:
        return [json.loads(v) for v in self._d.values()]


def wire_chat(model: str, request: Mapping[str, Any]) -> dict[str, Any]:
    """Fills defaults and returns the exact object that is signed, sent and hashed."""
    d = enc.TURN_DEFAULTS
    r = {k: v for k, v in request.items() if v is not None}
    return enc.to_wire({**r, "model": model, "max_tokens": r.get("max_tokens", d["max_tokens"]), "seed": r.get("seed", d["seed"]), "temperature": r.get("temperature", d["temperature"]), "stream": r.get("stream", False)})


@dataclass
class RawTurn:
    content: str
    tool_calls: list[dict[str, Any]]
    finish_reason: str
    infer: dict[str, Any]


def post_turn(http: httpx.Client, url: str, body: Mapping[str, Any], on_chunk: OnChunk | None = None, timeout: float = 600) -> RawTurn:
    try:
        with http.stream("POST", url, content=json.dumps(body, ensure_ascii=False).encode("utf-8"), headers={"content-type": "application/json", "accept": "application/json, text/event-stream"}, timeout=timeout) as r:
            raise_for_status(r)
            if "text/event-stream" in r.headers.get("content-type", ""):
                return _read_stream(r, on_chunk)
            r.read()
            c = _parse(r.content)
    except httpx.HTTPError as e:
        raise InferError("unreachable", f"The connection to {httpx.URL(url).host} failed. Nothing was signed for this turn.") from e
    if not c.get("choices") or not c.get("infer"):
        raise InferError("bad_response", "The miner's answer has no result data")
    m = c["choices"][0]["message"]
    return RawTurn(m.get("content") or "", m.get("tool_calls") or [], c["choices"][0]["finish_reason"], c["infer"])


def _parse(data: bytes | str) -> dict[str, Any]:
    try:
        obj = enc.loads_json(data)
    except ValueError:
        obj = None
    if not isinstance(obj, dict):
        raise InferError("bad_response", "The miner did not answer with valid JSON. Nothing was signed for this turn.")
    return obj


def _read_stream(r: httpx.Response, on_chunk: OnChunk | None) -> RawTurn:
    content, finish, infer, calls = [], "", None, {}
    for event, data in read_sse(_sse_lines(r)):
        if data == "[DONE]":
            break
        obj = _parse(data)
        if event == "infer":
            infer = obj
            continue
        if event == "error" or obj.get("error"):
            err = obj.get("error") or {}
            raise InferError(str(err.get("code", "stream_error")), str(err.get("message", "The miner stopped the stream")))
        for choice in obj.get("choices", [])[:1]:
            delta = choice.get("delta") or {}
            content.append(delta.get("content") or "")
            for t in delta.get("tool_calls") or []:
                c = calls.setdefault(t["index"], {"id": "", "type": "function", "function": {"name": "", "arguments": ""}})
                c["id"] = t.get("id") or c["id"]
                fn = t.get("function") or {}
                c["function"]["name"] += fn.get("name") or ""
                c["function"]["arguments"] += fn.get("arguments") or ""
            finish = choice.get("finish_reason") or finish
        if on_chunk:
            on_chunk(obj)
    if infer is None:
        raise InferError("stream_cut", "The stream ended before the miner sent the result data. Nothing was signed for this turn.")
    return RawTurn("".join(content), [calls[i] for i in sorted(calls)], finish, infer)


def _sse_lines(r: httpx.Response):
    """Splits on LF only: httpx.iter_lines also breaks at U+2028 and similar, which may appear inside JSON."""
    buf = b""
    for part in r.iter_bytes():
        buf += part
        *lines, buf = buf.split(b"\n")
        for line in lines:
            yield line.removesuffix(b"\r").decode("utf-8")
    if buf:
        yield buf.removesuffix(b"\r").decode("utf-8")


@dataclass(frozen=True)
class VerifiedTurn:
    entry: TranscriptEntry
    leaf: str
    root: str
    next_state: ChannelState
    result_preview: WorkResult
    cost: int
    response_checked: bool


def verify_turn(
    wire: Mapping[str, Any], raw: RawTurn, *, work_id: str, miner: str, agent: str, leaves: Sequence[str], paid_before: int = 0,
    prices: tuple[int, int] | None = None, fee: int | None = None, deposit: int | None = None, nonce: int | None = None, allow_unverified_response: bool = False,
) -> VerifiedTurn:
    """Recomputes everything a buyer can check without the model. Raises TurnRefused when anything is off."""
    bad: list[str] = []

    def check(ok: bool, message: str) -> None:
        if not ok:
            bad.append(message)

    try:
        entry, state, preview = TranscriptEntry.from_json(raw.infer["turn"]), ChannelState.from_json(raw.infer["nextState"]), WorkResult.from_json(raw.infer["resultPreview"])
        fp = base64.b64decode(raw.infer["fingerprints"], validate=True)
        claimed_root = enc.to_hex(enc.bytes32(raw.infer["transcriptRoot"]))
    except (KeyError, TypeError, ValueError, binascii.Error) as e:
        raise TurnRefused([f"the result data is malformed ({type(e).__name__})"]) from e
    canonical = enc.turn_request(wire)
    check(entry.session_id == work_id.lower(), "the turn belongs to a different channel or session")
    check(entry.turn_index == len(leaves), "the turn number is wrong")
    check(entry.miner == miner.lower() and entry.agent == agent.lower(), "the miner or buyer address is wrong")
    check(entry.request_hash == enc.request_hash(canonical), "the recorded request differs from what was sent")
    response = raw.infer.get("response")
    tokens = response.get("tokens") if isinstance(response, Mapping) else None
    checked = isinstance(tokens, list) and all(isinstance(t, int) and not isinstance(t, bool) and t >= 0 for t in tokens)
    if checked:
        check(len(tokens) == entry.output_tokens, "the output token count differs from the tokens sent")
        try:
            local = enc.response_hash(enc.turn_response(raw.content, raw.finish_reason, tokens, raw.tool_calls))
        except (TypeError, ValueError):
            local = None
        check(entry.response_hash == local, "the recorded answer differs from what was received")
    else:
        check(allow_unverified_response, "the miner did not send the output token ids, so the answer cannot be checked")
    check(entry.fingerprint_hash == enc.fingerprint_hash(fp), "the fingerprint hash is wrong")
    check(len(fp) == -(-entry.output_tokens // enc.FINGERPRINT_CHUNK_TOKENS) * enc.FINGERPRINT_CHUNK_BYTES, "the fingerprints do not cover every output token")
    check(entry.output_tokens <= canonical["max_tokens"], "more output tokens were counted than requested")
    check(entry.input_tokens <= enc.max_input_tokens(len(enc.canonical_bytes(canonical)), len(canonical["messages"])), "the input token count is not possible for this request")
    cost = entry.cumulative_amount - paid_before
    if fee is not None:
        check(entry.cumulative_amount == fee, "the amount differs from the agreed fee")
    else:
        if prices is None:
            raise ValueError("pass prices or fee")
        listed = enc.turn_cost(entry.input_tokens, entry.output_tokens, *prices)
        check(cost >= 0, "the total amount went down")
        check(cost <= listed, f"the charge ({cost}) is higher than the listed price ({listed})")
    leaf = entry.leaf()
    root = enc.transcript_root([*leaves, leaf])
    check(claimed_root == root, "the transcript root is wrong")
    if nonce is not None:
        check(state.channel_id == work_id.lower(), "the next state is for a different channel")
        check(state.nonce == nonce + 1, "the next state has the wrong nonce")
        check(state.cumulative_amount == entry.cumulative_amount, "the next state asks for a different amount")
        check(state.transcript_root == root, "the next state has the wrong transcript root")
        check(state.turn_count == len(leaves) + 1, "the next state has the wrong number of turns")
        check(deposit is None or state.cumulative_amount <= deposit, "the amount is larger than the deposit")
    if bad:
        raise TurnRefused(bad)
    return VerifiedTurn(entry, leaf, root, state, preview, cost, checked)


def _result_problems(r: WorkResult, root: str, fingerprints: str, turns: int, tokens_in: int, tokens_out: int) -> list[str]:
    checks = (
        (r.transcript_root == root, "the final transcript root is wrong"), (r.fingerprint_commitment == fingerprints, "the final fingerprint commitment is wrong"),
        (r.turns == turns, "the final number of turns is wrong"), ((r.input_tokens, r.output_tokens) == (tokens_in, tokens_out), "the final token totals are wrong"),
        (r.evidence_hash != ZERO_HASH, "the evidence hash is missing"),
    )
    return [m for ok, m in checks if not ok]


_nonce_lock = threading.Lock()
_last_nonce = 0


def next_auth_nonce(previous: int = 0) -> int:
    global _last_nonce
    with _nonce_lock:
        _last_nonce = max(time.time_ns() // 1000, _last_nonce + 1, previous + 1)
        return _last_nonce


def request_auth(client: InferClient, work_id: str, body_hash: str, nonce: int, ttl: int = 300) -> dict[str, Any]:
    expires = int(time.time()) + ttl
    msg = enc.request_auth_message(client.contracts.ctx("SpendVault"), work_id, body_hash, nonce, expires)
    return {"nonce": str(nonce), "expiresAt": expires, "signature": enc.sign(msg, client.contracts.account.key)}


@dataclass(frozen=True)
class TurnOutcome:
    content: str
    tool_calls: list[dict[str, Any]]
    finish_reason: str
    turn: VerifiedTurn
    paid_total: int
    state_delivered: bool


@dataclass(frozen=True)
class CloseOutcome:
    status: str
    tx: Tx | None
    paid: int
    cooperative: bool
    note: str | None
    closing_until: int | None


@dataclass
class ChannelSession:
    """One payment channel. The client's key must be the channel signer (the wallet or a SpendVault session key)."""

    client: InferClient
    store: ChannelStore
    record: dict[str, Any]
    http: httpx.Client = field(default_factory=lambda: httpx.Client(follow_redirects=False))
    allow_unverified_response: bool = False
    _lock: Any = field(default_factory=threading.RLock, repr=False)

    @classmethod
    def open(cls, client: InferClient, store: ChannelStore, *, miner: str, model_id: str, deposit: int, expiry: int, owner: str | None = None, endpoint: str | None = None, **kw: Any) -> ChannelSession:
        info = client.registry.get(miner)
        if not info["active"]:
            raise InferError("miner_inactive", "This miner is not active")
        model = next((m for m in info["models"] if m["modelId"] == model_id), None)
        if model is None:
            raise InferError("unknown_model", f"This miner does not list {model_id}")
        signer = client.contracts.account.address
        via_vault = owner is not None and owner.lower() != signer.lower()
        _, cid = client.channels.open(miner=miner, model_hash=model["modelHash"], deposit=deposit, expiry=expiry, owner=owner if via_vault else None)
        record = {
            "version": 1, "chainId": client.contracts.chain_id, "channelId": cid, "agent": (owner or signer).lower(), "signer": signer.lower(), "miner": miner.lower(), "modelHash": model["modelHash"],
            "modelId": model_id, "endpoint": endpoint or info["endpoint"], "priceInPerM": str(model["priceInPerM"]), "priceOutPerM": str(model["priceOutPerM"]), "deposit": str(deposit),
            "expiry": expiry, "viaVault": via_vault, "leaves": [], "fingerprintHashes": [], "inputTokens": 0, "outputTokens": 0,
            "state": ChannelState(cid, 0, 0, ZERO_HASH, 0).to_json(), "stateSignature": None, "authNonce": "0", "closed": False, "openedAt": int(time.time()),
        }
        store.put(record)
        return cls(client, store, record, **kw)

    @classmethod
    def resume(cls, client: InferClient, store: ChannelStore, channel_id: str, **kw: Any) -> ChannelSession:
        r = store.get(channel_id)
        if r is None:
            raise InferError("no_record", "There is no local record for this channel")
        if r["chainId"] != client.contracts.chain_id:
            raise InferError("wrong_chain", f"This channel is on chain {r['chainId']}")
        if r["signer"].lower() != client.contracts.account.address.lower():
            raise InferError("wrong_signer", f"This channel is signed by {r['signer']}, not by the loaded key")
        return cls(client, store, r, **kw)

    @property
    def id(self) -> str:
        return self.record["channelId"]

    @property
    def deposit(self) -> int:
        return int(self.record["deposit"])

    @property
    def spent(self) -> int:
        return int(self.record["state"]["cumulativeAmount"])

    def _url(self, action: str) -> str:
        return f"{self.record['endpoint'].rstrip('/')}/channels/{self.id}/{action}"

    def _save(self, **changes: Any) -> None:
        self.record = {**self.record, **changes}
        self.store.put(self.record)

    def _signed(self) -> dict[str, Any] | None:
        return {"state": self.record["state"], "signature": self.record["stateSignature"]} if self.record["stateSignature"] else None

    def _sign_state(self, state: ChannelState) -> str:
        return enc.sign(enc.channel_state_message(self.client.contracts.ctx("ComputeChannel"), state), self.client.contracts.account.key)

    def turn(self, request: Mapping[str, Any], on_chunk: OnChunk | None = None) -> TurnOutcome:
        with self._lock:
            r = self.record
            if r["closed"]:
                raise InferError("channel_closed", "This channel is closed")
            if r["expiry"] <= time.time():
                raise InferError("channel_expired", "This channel has expired")
            wire = wire_chat(r["modelId"], request)
            nonce = next_auth_nonce(int(r["authNonce"]))
            self._save(authNonce=str(nonce))
            body: dict[str, Any] = {"request": wire, "auth": request_auth(self.client, self.id, enc.canonical_hash(wire), nonce)}
            if signed := self._signed():
                body["state"] = signed
            raw = post_turn(self.http, self._url("turns"), body, on_chunk)
            t = verify_turn(
                wire, raw, work_id=self.id, miner=r["miner"], agent=r["agent"], leaves=r["leaves"], paid_before=self.spent, prices=(int(r["priceInPerM"]), int(r["priceOutPerM"])),
                deposit=self.deposit, nonce=int(r["state"]["nonce"]), allow_unverified_response=self.allow_unverified_response,
            )
            self._save(
                leaves=[*r["leaves"], t.leaf], fingerprintHashes=[*r["fingerprintHashes"], t.entry.fingerprint_hash], inputTokens=r["inputTokens"] + t.entry.input_tokens,
                outputTokens=r["outputTokens"] + t.entry.output_tokens, state=t.next_state.to_json(), stateSignature=self._sign_state(t.next_state),
            )
            try:
                self.send_state()
                delivered = True
            except InferError:
                delivered = False  # the next turn and the close both carry the state again
            return TurnOutcome(raw.content, raw.tool_calls, raw.finish_reason, t, self.spent, delivered)

    def send_state(self) -> None:
        if signed := self._signed():
            post_json(self.http, self._url("state"), signed, 15)

    def top_up(self, amount: int) -> Tx:
        with self._lock:
            tx = self.client.channels.top_up(self.id, amount, self.record["agent"] if self.record["viaVault"] else None)
            self._save(deposit=str(self.client.contracts.event("ComputeChannel", "ChannelToppedUp", tx.receipt)["newDeposit"]))
            return tx

    def close(self, *, check_evidence: bool = True, timeout: float = 60, miner_submit_seconds: float = 20) -> CloseOutcome:
        """Agrees the final result with the miner and lets it settle at once; otherwise closes from this side."""
        with self._lock:
            channels = self.client.channels
            if channels.get(self.id)["status"] in ("Settled", "Refunded"):
                return self._outcome(None, True, None)
            state = ChannelState.from_json(self.record["state"])
            signature = self.record["stateSignature"] or self._sign_state(state)
            agreed: tuple[WorkResult, str] | None = None
            note = None
            try:
                reply = post_json(self.http, self._url("close"), {"state": state.to_json(), "signature": signature}, timeout)
                agreed = self._check_final(reply, state, check_evidence)
            except (InferError, KeyError, TypeError, ValueError) as e:
                note = str(e) or type(e).__name__
            until = time.monotonic() + miner_submit_seconds
            while agreed and time.monotonic() < until:
                if channels.get(self.id)["status"] in ("Settled", "Refunded"):
                    return self._outcome(None, True, None)
                time.sleep(min(1, miner_submit_seconds / 5))
            status = channels.get(self.id)["status"]
            if status in ("Settled", "Refunded") or (status == "Closing" and not agreed):
                return self._outcome(None, agreed is not None, note)
            try:
                tx = channels.close_cooperative(state, agreed[0], signature, agreed[1]) if agreed else channels.close_by_agent(self.id)
            except InferError:
                if channels.get(self.id)["status"] in ("Settled", "Refunded"):
                    return self._outcome(None, agreed is not None, note)
                raise
            return self._outcome(tx, agreed is not None, note)

    def finish_close(self) -> Tx:
        """Settles after the challenge period."""
        tx = self.client.channels.finalize(self.id)
        self._save(closed=True)
        return tx

    def _outcome(self, tx: Tx | None, cooperative: bool, note: str | None) -> CloseOutcome:
        c = self.client.channels.get(self.id)
        done = c["status"] in ("Settled", "Refunded")
        if done:
            self._save(closed=True)
        return CloseOutcome(c["status"], tx, c["cumulativeAmount"] if done else self.spent, cooperative, note, c["challengeEndsAt"] if c["status"] == "Closing" else None)

    def _check_final(self, reply: Mapping[str, Any], state: ChannelState, check_evidence: bool) -> tuple[WorkResult, str]:
        r = self.record
        result, miner_sig = WorkResult.from_json(reply["result"]), str(reply["minerSig"])
        if r["leaves"]:
            problems = _result_problems(result, state.transcript_root, enc.fingerprint_commitment(r["fingerprintHashes"]), len(r["leaves"]), r["inputTokens"], r["outputTokens"])
            if problems:
                raise TurnRefused(problems)
        if not self.client.contracts.signed_by(r["miner"], enc.channel_close_message(self.client.contracts.ctx("ComputeChannel"), self.id, state.nonce, state.cumulative_amount, result), miner_sig):
            raise InferError("bad_miner_signature", "The miner's close signature is not valid")
        if check_evidence and self.client.evidence_url and r["leaves"]:
            report = enc.verify_evidence(fetch_evidence(self.client.evidence_url, result.evidence_hash), result=result, work_id=self.id, model_hash=r["modelHash"], miner=r["miner"], agent=r["agent"])
            if not report.ok:
                raise TurnRefused(report.problems)
        return result, miner_sig


@dataclass
class SessionFlow:
    """One paid answer through SessionEscrow: post, wait, run, co-sign."""

    client: InferClient
    http: httpx.Client = field(default_factory=lambda: httpx.Client(follow_redirects=False))
    allow_unverified_response: bool = False

    def post(self, *, model_id: str, model_hash: str, request: Mapping[str, Any], fee: int, flops: int, max_latency_ms: int, accept_deadline: int, miner: str | None = None, owner: str | None = None) -> tuple[str, dict[str, Any]]:
        """Returns (session id, wire request). The wire request must be sent unchanged to run()."""
        wire = wire_chat(model_id, request)
        _, sid = self.client.sessions.request(
            model_hash=model_hash, max_latency_ms=max_latency_ms, flops=flops, fee=fee, accept_deadline=accept_deadline, request_commitment=enc.canonical_hash(wire),
            preferred_miner=miner or enc.ZERO_ADDRESS, owner=owner,
        )
        return sid, wire

    def wait_for_accept(self, session_id: str, poll: float = 1) -> str:
        while True:
            s = self.client.sessions.get(session_id)
            if s["status"] == "Accepted":
                return s["miner"]
            if s["status"] != "Requested":
                raise InferError("session_ended", f"The session is {s['status'].lower()}")
            if s["request"]["acceptDeadline"] < time.time():
                raise InferError("not_accepted", "No miner accepted in time. You can take the fee back now.")
            time.sleep(poll)

    def run(self, session_id: str, wire: Mapping[str, Any], *, endpoint: str | None = None, on_chunk: OnChunk | None = None) -> tuple[RawTurn, WorkResult, str | None]:
        """Returns (answer, co-signed result, submit transaction hash)."""
        c = self.client.contracts
        s = self.client.sessions.get(session_id)
        if s["status"] != "Accepted":
            raise InferError("wrong_status", f"The session is {s['status'].lower()}, not accepted")
        body_hash = enc.canonical_hash(wire)
        if body_hash != s["request"]["requestCommitment"]:
            raise InferError("wrong_request", "These messages are not the ones this session was opened for")
        base = f"{(endpoint or c.read('MinerRegistry', 'endpointOf', s['miner'])).rstrip('/')}/sessions/{session_id}"
        raw = post_turn(self.http, f"{base}/turns", {"request": wire, "auth": request_auth(self.client, session_id, body_hash, next_auth_nonce())}, on_chunk)
        t = verify_turn(wire, raw, work_id=session_id, miner=s["miner"], agent=s["request"]["agent"], leaves=[], fee=s["request"]["fee"], allow_unverified_response=self.allow_unverified_response)
        r = t.result_preview
        problems = _result_problems(r, t.root, enc.fingerprint_commitment([t.entry.fingerprint_hash]), 1, t.entry.input_tokens, t.entry.output_tokens)
        if problems:
            raise TurnRefused(problems)
        sig = enc.sign(enc.session_result_message(c.ctx("SessionEscrow"), session_id, r), c.account.key)
        reply = post_json(self.http, f"{base}/cosign", {"result": r.to_json(), "agentSig": sig}, 60)
        return raw, r, (reply or {}).get("txHash")
