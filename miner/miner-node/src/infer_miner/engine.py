"""Paid turns: checks payment, runs the model, writes the journal, builds states, results and evidence."""

from __future__ import annotations

import base64
import json
import logging
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Callable, Iterator, Mapping

import httpx
from eth_abi.exceptions import EncodingError
from eth_utils import to_checksum_address

from . import protocol as p
from .chain import Chain
from .journal import Journal
from .models.base import Backend, Busy, ContextOverflow, Generation
from .models.registry import ModelInfo

log = logging.getLogger("infer.engine")

MAX_AUTH_LIFETIME = 24 * 3600
#: Request fields that change the output but have no place in the signed transcript. They are not applied.
UNRECORDED = ("top_p", "top_k", "stop", "presence_penalty", "frequency_penalty", "logit_bias", "response_format", "min_p", "repetition_penalty")


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, extra: Mapping[str, Any] | None = None):
        super().__init__(message)
        self.status, self.code, self.message, self.extra = status, code, message, dict(extra or {})

    def body(self) -> dict[str, Any]:
        return {"error": {"code": self.code, "message": self.message}, **self.extra}


@dataclass(frozen=True)
class ServedModel:
    """`backend` does the work, `info` is what the node claims on-chain. They differ only under DEMO_CHEAT."""

    info: ModelInfo
    backend: Backend
    price_in: int
    price_out: int


@dataclass(frozen=True)
class PreparedTurn:
    work: dict[str, Any]
    model: ServedModel
    request: dict[str, Any]
    prompt: list[int]
    index: int
    owed: int
    max_tokens: int
    ignored: list[str]


def _hex32(value: Any, what: str) -> str:
    try:
        return p.to_hex(p.bytes32(value))
    except (ValueError, TypeError):
        raise ApiError(400, "invalid_request", f"{what} must be 32 bytes of 0x-hex") from None


class Engine:
    def __init__(self, chain: Chain, journal: Journal, models: list[ServedModel], evidence_url: str, max_concurrent: int = 1, cosign_wait: int = 60, http: httpx.Client | None = None):
        self.chain, self.journal = chain, journal
        self.models = {m.info.model_hash: m for m in models}
        self.evidence_url = evidence_url
        self.cosign_wait = cosign_wait
        self.http = http or httpx.Client(timeout=30)
        self.busy = Busy()
        self._slots = threading.Semaphore(max_concurrent)
        self._waiting = 0  # customers' turns that have no slot yet
        self._running: set[str] = set()
        self._guard = threading.Condition()
        self._upload_locks: dict[str, threading.Lock] = {}

    @property
    def miner(self) -> str:
        return self.chain.address

    # --- work records ----------------------------------------------------------------------------------------------------
    def _served(self, model_hash: str) -> ServedModel:
        m = self.models.get(model_hash.lower())
        if not m:
            raise ApiError(409, "model_not_served", "This miner does not serve the model this work was opened for")
        return m

    def _onchain_price(self, model: ServedModel) -> tuple[int, int]:
        """The listing the buyer could see. The configured price applies only while the model is not listed."""
        for m_hash, _, price_in, price_out in self.chain.call("MinerRegistry", "modelsOf", to_checksum_address(self.miner)):
            if p.to_hex(m_hash) == model.info.model_hash:
                return price_in, price_out
        return model.price_in, model.price_out

    def channel(self, work_id: str) -> dict[str, Any]:
        """Journal record of an open channel, refreshed from the chain."""
        c = self.chain.channel(work_id)
        if c is None:
            raise ApiError(404, "unknown_channel", "No channel with this id exists")
        if c.miner != self.miner:
            raise ApiError(403, "wrong_miner", "This channel was opened with another miner")
        model = self._served(c.model_hash)
        work = self.journal.work(work_id)
        if work is None:
            price_in, price_out = self._onchain_price(model)
            work = self.journal.add_work(
                work_id=work_id, kind="channel", model_id=model.info.model_id, model_hash=c.model_hash, agent=c.agent, signer=c.signer,
                price_in=str(price_in), price_out=str(price_out), deposit=str(c.deposit), expiry=c.expiry, status=c.status,
            )
        elif work["deposit"] != str(c.deposit) or work["status"] != c.status:
            self.journal.update_work(work_id, deposit=str(c.deposit), status=c.status)
            work = self.journal.work(work_id)
        if c.status != "Open":
            raise ApiError(409, "channel_closed", f"The channel is {c.status.lower()}")
        return work

    def session(self, work_id: str) -> dict[str, Any]:
        s = self.chain.session(work_id)
        if s is None:
            raise ApiError(404, "unknown_session", "No session with this id exists")
        if s.miner != self.miner:
            raise ApiError(403, "wrong_miner", "This session was not accepted by this miner")
        if s.status != "Accepted":
            raise ApiError(409, "session_closed", f"The session is {s.status.lower()}")
        model = self._served(s.model_hash)
        work = self.journal.work(work_id)
        if work is None:
            price_in, price_out = self._onchain_price(model)
            submit_by, _ = self.chain.call("SessionEscrow", "deadlinesOf", p.bytes32(work_id))
            work = self.journal.add_work(
                work_id=work_id, kind="session", model_id=model.info.model_id, model_hash=s.model_hash, agent=s.agent, signer=s.signer,
                price_in=str(price_in), price_out=str(price_out), deposit=str(s.fee), expiry=0, status=s.status,
                commitment=s.request_commitment, submit_by=submit_by,
            )
        return work

    # --- authorisation -----------------------------------------------------------------------------------------------------
    def recognises(self, purpose: str, work_id: str, body: Any) -> bool:
        """Whether the buyer of a work this node already knows signed this body. Never reads the chain; False also for
        malformed bodies and contract wallets, whose signatures are checked later."""
        try:
            work = self.journal.work(_hex32(work_id, "id"))
            if not work:
                return False
            work_id = work["work_id"]
            if purpose == "turn":
                auth = body["auth"]
                message = p.request_auth_message(self.chain.ctx("SpendVault"), work_id, p.canonical_hash(p.to_wire(body["request"])), int(str(auth["nonce"])), int(str(auth["expiresAt"])))
                signature = auth["signature"]
            elif purpose == "state":
                message = p.channel_state_message(self.chain.ctx("ComputeChannel"), p.ChannelState.from_json(body["state"]))
                signature = body["signature"]
            else:
                message = p.session_result_message(self.chain.ctx("SessionEscrow"), work_id, p.WorkResult.from_json(body["result"]))
                signature = body["agentSig"]
            return p.recover(message, signature) in (work["signer"], work["agent"] if purpose == "result" else work["signer"])
        except Exception:  # noqa: BLE001 - eth-keys and eth-abi raise many unrelated types for malformed input
            return False

    def _work_of(self, kind: str, work_id: str) -> dict[str, Any]:
        """Enough to check a signature: signer and agent of a work never change. Reads the chain only for an unknown work."""
        work = self.journal.work(work_id)
        if work is None or work["kind"] != kind:
            work = self.channel(work_id) if kind == "channel" else self.session(work_id)
        return work

    def _signed(self, build: Callable[[], Any], signature: str, *signers: str) -> bool:
        """`build` makes the typed message. Numbers that do not fit their type cannot have been signed."""
        try:
            message = build()
        except (ValueError, TypeError, OverflowError, EncodingError):
            return False
        return any(self.chain.verify_signature(s, message, signature) for s in dict.fromkeys(signers))

    def check_auth(self, work: Mapping[str, Any], body_hash: str, auth: Any) -> int:
        try:
            nonce, expires_at, signature = int(str(auth["nonce"])), int(str(auth["expiresAt"])), str(auth["signature"])
        except (KeyError, TypeError, ValueError):
            raise ApiError(400, "invalid_request", "auth needs nonce, expiresAt and signature") from None
        now = time.time()
        if not 0 <= nonce < 2**256 or not 0 <= expires_at < 2**64:
            raise ApiError(400, "invalid_request", "auth numbers are out of range")
        if expires_at < now:
            raise ApiError(401, "auth_expired", "The request authorisation has expired")
        if expires_at > now + MAX_AUTH_LIFETIME:
            raise ApiError(401, "auth_too_long", "The request authorisation may be valid for at most 24 hours")
        message = p.request_auth_message(self.chain.ctx("SpendVault"), work["work_id"], body_hash, nonce, expires_at)
        if not self.chain.verify_signature(work["signer"], message, signature):
            raise ApiError(401, "invalid_signature", "The request is not signed by the key of this work")
        return nonce

    # --- states ------------------------------------------------------------------------------------------------------------
    def next_state(self, work_id: str, turns: list[dict[str, Any]]) -> p.ChannelState:
        return p.ChannelState(work_id, len(turns), turns[-1]["cumulativeAmount"] if turns else 0, p.transcript_root([t["leaf"] for t in turns]), len(turns))

    def apply_state(self, work: Mapping[str, Any], raw: Any) -> bool:
        """Stores a buyer-signed state that matches a prefix of our own turns. Returns True when it covers every turn."""
        try:
            state, signature = p.ChannelState.from_json(raw["state"]), str(raw["signature"])
        except (KeyError, TypeError, ValueError):
            raise ApiError(400, "invalid_request", "state needs a ChannelState and a signature") from None
        try:
            # Exactly what the contract accepts when the channel closes. An ERC-1271 answer would not count there.
            signed = p.signed_by_key(p.channel_state_message(self.chain.ctx("ComputeChannel"), state), signature, work["signer"])
        except (ValueError, TypeError, OverflowError, EncodingError):
            signed = False
        if not signed:
            raise ApiError(401, "invalid_signature", "The state is not signed by the key of this channel")
        turns = self.journal.turns(work["work_id"])
        if state.turn_count > len(turns):
            raise ApiError(409, "state_mismatch", "The state counts more turns than this miner served")
        expected = self.next_state(work["work_id"], turns[: state.turn_count])
        if state != expected:
            raise ApiError(409, "state_mismatch", "The state does not match the turns served", {"infer": {"nextState": self.next_state(work["work_id"], turns).to_json()}})
        stored = self.signed_state(work)
        if stored is None or state.nonce > stored[0].nonce:
            self.journal.update_work(work["work_id"], state=p.canonical_json(state.to_json()), state_sig=signature)
        return state.turn_count == len(turns)

    @staticmethod
    def signed_state(work: Mapping[str, Any]) -> tuple[p.ChannelState, str] | None:
        if not work["state"]:
            return None
        return p.ChannelState.from_json(json.loads(work["state"])), work["state_sig"]

    def post_state(self, work_id: str, body: Any) -> None:
        self.apply_state(self.channel(_hex32(work_id, "id")), body)

    def unit_tokens_due(self, work: Mapping[str, Any]) -> int:
        """Tokens a session still has to deliver because its holder redeemed prepaid units for it. 0 for every other session."""
        redemption = self.journal.redemption_of(work["work_id"])
        if redemption is None:
            return 0
        per_token = p.estimate_flops(self._served(work["model_hash"]).info.parameters, 1, 0)
        return max(0, -(-int(redemption["flops"]) // per_token) - sum(t["inputTokens"] + t["outputTokens"] for t in self.journal.turns(work["work_id"])))

    # --- a turn --------------------------------------------------------------------------------------------------------------
    def prepare(self, kind: str, work_id: str, body: Any) -> PreparedTurn:
        """All refusals happen here, before the first byte of a reply. On success the work is locked until `run` ends."""
        work_id = _hex32(work_id, "id")
        if not isinstance(body, Mapping) or not isinstance(body.get("request"), Mapping):
            raise ApiError(400, "invalid_request", "Body needs a request object and auth")
        raw = body["request"]
        try:
            body_hash = p.canonical_hash(p.to_wire(raw))
            request = p.turn_request(raw)
        except (TypeError, ValueError) as e:
            raise ApiError(400, "invalid_request", str(e)) from None
        if not request["messages"] or request["max_tokens"] < 1 or not 0 <= float(request["temperature"]) <= 2:
            raise ApiError(400, "invalid_request", "messages must not be empty, max_tokens must be positive and temperature between 0 and 2")
        if raw.get("n") not in (None, 1) or raw.get("logprobs"):
            raise ApiError(400, "unsupported_parameter", "n > 1 and logprobs are not supported")
        # Before the lock: only the buyer may keep this work busy.
        nonce = self.check_auth(self._work_of(kind, work_id), body_hash, body.get("auth"))
        self._lock_work(work_id)
        try:
            work = self.channel(work_id) if kind == "channel" else self.session(work_id)
            if kind == "channel" and body.get("state") is not None:
                self.apply_state(work, body["state"])
                work = self.journal.work(work_id)
            turns = self.journal.turns(work_id)
            if kind == "channel":
                self._require_paid(work, turns)
            elif not turns and body_hash != work["commitment"]:
                raise ApiError(409, "commitment_mismatch", "The request is not the one committed on-chain")
            prepared = self._price(kind, work, request, turns, raw)
            if not self.journal.use_nonce(work_id, nonce):
                raise ApiError(409, "nonce_used", "This authorisation was already used")
            return prepared
        except BaseException:
            self._unlock_work(work_id)
            raise

    def _lock_work(self, work_id: str, wait: float = 0) -> None:
        with self._guard:
            if not self._guard.wait_for(lambda: work_id not in self._running, wait):
                raise ApiError(409, "turn_in_progress", "Another turn of this work is still running")
            self._running.add(work_id)

    def _unlock_work(self, work_id: str) -> None:
        with self._guard:
            self._running.discard(work_id)
            self._guard.notify_all()

    def _require_paid(self, work: Mapping[str, Any], turns: list[dict[str, Any]]) -> None:
        if work["close_sig"]:
            raise ApiError(409, "channel_closing", "A cooperative close was already agreed for this channel")
        if self.chain.now() >= work["expiry"]:
            raise ApiError(409, "channel_expired", "The channel has expired")
        signed = self.signed_state(work)
        if turns and (signed is None or signed[0].turn_count < len(turns)):
            # The caller proved to be the buyer, so it may fetch a last reply it lost and then sign for it.
            raise ApiError(
                402, "payment_required", "Sign nextState for the turns already served",
                {"infer": {"nextState": self.next_state(work["work_id"], turns).to_json(), "lastCompletion": turns[-1]["completion"]}},
            )

    def _price(self, kind: str, work: Mapping[str, Any], request: dict[str, Any], turns: list[dict[str, Any]], raw: Mapping[str, Any]) -> PreparedTurn:
        model = self._served(work["model_hash"])
        if request.get("tools") and not model.info.tool_calls:
            raise ApiError(400, "tools_unsupported", f"{model.info.model_id} on this miner does not support tool calls")
        try:
            prompt = model.backend.encode_chat(request["messages"], request.get("tools"))
        except ValueError as e:
            raise ApiError(400, "invalid_request", str(e)) from None
        room = min(model.info.context_length, model.backend.context_length) - len(prompt)
        if room < 1:
            raise ApiError(400, "context_length_exceeded", f"The prompt has {len(prompt)} tokens; {model.info.model_id} reads fewer than {model.info.context_length}")
        limit = min(request["max_tokens"], room)
        price_in, price_out, deposit = int(work["price_in"]), int(work["price_out"]), int(work["deposit"])
        if kind == "channel":
            owed = turns[-1]["cumulativeAmount"] if turns else 0
            worst = owed + p.turn_cost(len(prompt), limit, price_in, price_out)
            if worst > deposit:
                raise ApiError(
                    402, "payment_required", f"This turn can bring the total to {worst}, but the deposit is {deposit}. Top up the channel or lower max_tokens.",
                    {"infer": {"nextState": self.next_state(work["work_id"], turns).to_json(), "requiredDeposit": str(worst)}},
                )
        else:
            owed = deposit  # a session pays one flat fee
            used = sum(p.turn_cost(t["inputTokens"], t["outputTokens"], price_in, price_out) for t in turns)
            left = deposit - used - p.turn_cost(len(prompt), 0, price_in, price_out)
            units_due = self.unit_tokens_due(work)  # paid for with the units, whatever the fee is
            if turns and not units_due and left < p.turn_cost(0, 1, 0, price_out):
                raise ApiError(402, "payment_required", "The session fee does not cover another turn")
            # The first turn is always served: refusing after acceptance would cost the miner more than a short reply.
            affordable = max(1, left * 1_000_000 // price_out) if price_out and left > 0 else limit if not price_out else 1
            limit = min(limit, max(affordable, units_due - len(prompt)))
        return PreparedTurn(dict(work), model, request, prompt, len(turns), owed, limit, [k for k in UNRECORDED if raw.get(k) is not None])

    @contextmanager
    def _slot(self) -> Iterator[None]:
        with self._guard:
            self._waiting += 1
        try:
            self._slots.acquire()
        finally:
            with self._guard:
                self._waiting -= 1
        try:
            yield
        finally:
            self._slots.release()

    def spare(self, model: ServedModel, prompt: list[int], request: Mapping[str, Any], interrupted: type[Exception]) -> Generation:
        """Runs the model for something nobody pays for. Raises `interrupted` when a customer has or needs the machine."""
        if self._running or not self._slots.acquire(blocking=False):
            raise interrupted

        def give_way(_: str) -> None:
            if self._waiting:
                raise interrupted

        try:
            return model.backend.generate(prompt, max_tokens=request["max_tokens"], temperature=float(request["temperature"]), seed=request["seed"], on_text=give_way)
        finally:
            self._slots.release()

    def run(self, t: PreparedTurn, on_text: Callable[[str], None] | None = None) -> dict[str, Any]:
        """Runs the model and journals the turn. Returns the completion object including `infer`."""
        work_id = t.work["work_id"]
        try:
            with self._slot(), self.busy:
                g = t.model.backend.generate(
                    t.prompt, max_tokens=t.max_tokens, temperature=float(t.request["temperature"]), seed=t.request["seed"], tools=t.request.get("tools"), on_text=on_text,
                )
            response = p.turn_response(g.content, g.finish_reason, g.tokens, g.tool_calls)
            cost = p.turn_cost(len(t.prompt), len(g.tokens), int(t.work["price_in"]), int(t.work["price_out"]))
            cumulative = t.owed + cost if t.work["kind"] == "channel" else t.owed
            turn: dict[str, Any] = {
                "turnIndex": t.index, "request": t.request, "response": response, "promptTokens": list(t.prompt), "fingerprints": g.fingerprints,
                "inputTokens": len(t.prompt), "outputTokens": len(g.tokens), "cumulativeAmount": cumulative,
            }
            entry = p.entry_for_turn(work_id, turn, self.miner, t.work["agent"])
            turn["leaf"], turn["fingerprintHash"] = p.transcript_leaf(entry), entry.fingerprint_hash
            message: dict[str, Any] = {"role": "assistant", "content": g.content if not g.tool_calls else (g.content or None)}
            if g.tool_calls:
                message["tool_calls"] = g.tool_calls
            turn["completion"] = {
                "id": f"chatcmpl-{work_id[2:18]}-{t.index}", "object": "chat.completion", "created": int(time.time()), "model": t.request["model"],
                "choices": [{"index": 0, "message": message, "finish_reason": g.finish_reason, "logprobs": None}],
                "usage": {"prompt_tokens": len(t.prompt), "completion_tokens": len(g.tokens), "total_tokens": len(t.prompt) + len(g.tokens)},
            }
            fields = {"submit_at": time.time() + self.cosign_wait} if t.work["kind"] == "session" else {}
            self.journal.add_turn(work_id, turn, fields)
            return {**turn["completion"], "infer": self.receipt(t.work, entry, turn, t.ignored)}
        except ContextOverflow as e:
            raise ApiError(400, "context_length_exceeded", str(e)) from None
        finally:
            self._unlock_work(work_id)

    def receipt(self, work: Mapping[str, Any], entry: p.TranscriptEntry, turn: Mapping[str, Any], ignored: list[str]) -> dict[str, Any]:
        turns = self.journal.turns(work["work_id"])
        state = self.next_state(work["work_id"], turns)
        out = {
            "turn": entry.to_json(), "fingerprints": base64.b64encode(turn["fingerprints"]).decode(), "transcriptRoot": state.transcript_root,
            "nextState": state.to_json(), "resultPreview": self.result(work, turns)[0].to_json(),
            # Canonical objects behind requestHash and responseHash, so that the buyer can recompute the leaf.
            "request": turn["request"], "response": turn["response"],
        }
        if ignored:
            out["ignoredParameters"] = ignored
        return out

    # --- results and evidence -------------------------------------------------------------------------------------------------
    def result(self, work: Mapping[str, Any], turns: list[dict[str, Any]]) -> tuple[p.WorkResult, bytes]:
        if not turns:
            return p.WorkResult(p.ZERO_HASH, p.ZERO_HASH, p.ZERO_HASH, 0, 0, 0, 0), b""
        _, data, evidence_hash = p.build_evidence(
            work_id=work["work_id"], model_hash=work["model_hash"], model_id=work["model_id"], miner=self.miner, agent=work["agent"],
            turns=[{k: t[k] for k in ("turnIndex", "request", "response", "promptTokens", "fingerprints", "inputTokens", "outputTokens", "cumulativeAmount")} for t in turns],
        )
        tokens_in, tokens_out = sum(t["inputTokens"] for t in turns), sum(t["outputTokens"] for t in turns)
        parameters = self._served(work["model_hash"]).info.parameters
        return p.WorkResult(
            p.transcript_root([t["leaf"] for t in turns]), p.fingerprint_commitment([t["fingerprintHash"] for t in turns]), evidence_hash,
            len(turns), tokens_in, tokens_out, p.estimate_flops(parameters, tokens_in, tokens_out),
        ), data

    def upload(self, work: Mapping[str, Any], data: bytes, evidence_hash: str) -> None:
        if not data:
            return
        with self._guard:
            lock = self._upload_locks.setdefault(work["work_id"], threading.Lock())
        with lock:
            if self.journal.work(work["work_id"])["uploaded"] == evidence_hash:
                return
            self.put_evidence(work["work_id"], data, evidence_hash)
            self.journal.update_work(work["work_id"], uploaded=evidence_hash)

    def put_evidence(self, work_id: str, data: bytes, evidence_hash: str) -> None:
        expires = int(time.time()) + 600
        signature = p.sign(p.upload_message(self.chain.ctx("EvidenceStore"), evidence_hash, work_id, expires), self.chain.key)
        last = ""
        for attempt in range(3):
            if attempt:
                time.sleep(attempt)
            try:
                r = self.http.put(
                    f"{self.evidence_url}/evidence/{evidence_hash[2:]}", content=data,
                    headers={"content-type": "application/octet-stream", "x-infer-work": work_id, "x-infer-expires": str(expires), "x-infer-signature": signature},
                )
            except httpx.HTTPError as e:
                last = type(e).__name__
                continue
            if r.status_code < 300:
                return
            last = f"status {r.status_code}: {r.text[:200]}"
            if r.status_code < 500 and r.status_code != 429:
                break
        raise ApiError(502, "evidence_upload_failed", f"The evidence store did not accept the bundle ({last})")

    # --- closing ----------------------------------------------------------------------------------------------------------------
    def close_channel(self, work_id: str, body: Any) -> dict[str, Any]:
        """Cooperative close: needs a state over every turn, answers with both signatures."""
        work_id = _hex32(work_id, "id")
        self.apply_state(self._work_of("channel", work_id), body)
        self._lock_work(work_id)
        try:
            work = self.channel(work_id)
            if not self.apply_state(work, body):
                raise ApiError(402, "payment_required", "The state does not cover every turn", {"infer": {"nextState": self.next_state(work_id, self.journal.turns(work_id)).to_json()}})
            work = self.journal.work(work_id)
            state, agent_sig = self.signed_state(work)
            result, data = self.result(work, self.journal.turns(work_id))
            self.upload(work, data, result.evidence_hash)
            miner_sig = p.sign(p.channel_close_message(self.chain.ctx("ComputeChannel"), work_id, state.nonce, state.cumulative_amount, result), self.chain.key)
            self.journal.update_work(work_id, close_result=json.dumps(result.to_json()), close_sig=miner_sig)
            return {"state": state.to_json(), "result": result.to_json(), "agentSig": agent_sig, "minerSig": miner_sig}
        finally:
            self._unlock_work(work_id)

    def cosign(self, session_id: str, body: Any) -> dict[str, Any]:
        session_id = _hex32(session_id, "id")
        try:
            claimed, signature = p.WorkResult.from_json(body["result"]), str(body["agentSig"])
        except (KeyError, TypeError, ValueError):
            raise ApiError(400, "invalid_request", "Body needs result and agentSig") from None
        work = self.journal.work(session_id)
        if not work or work["kind"] != "session":
            raise ApiError(404, "unknown_session", "This miner has no turns for this session")
        if work["tx_hash"]:
            return {"txHash": work["tx_hash"]}
        turns = self.journal.turns(session_id)
        result, _ = self.result(work, turns)
        if not turns or claimed != result:
            raise ApiError(409, "result_mismatch", "The signed result differs from this miner's record", {"infer": {"resultPreview": result.to_json()}})
        if not self._signed(lambda: p.session_result_message(self.chain.ctx("SessionEscrow"), session_id, result), signature, work["signer"], work["agent"]):
            raise ApiError(401, "invalid_signature", "The result is not signed by the buyer")
        self._lock_work(session_id)
        try:
            if self.journal.turn_count(session_id) != len(turns):
                raise ApiError(409, "result_mismatch", "Another turn was served meanwhile. Sign the newest result")
            self.journal.update_work(session_id, agent_sig=signature)
            return {"txHash": self._submit_session(session_id)}
        finally:
            self._unlock_work(session_id)

    def release_session(self, session_id: str) -> bool:
        """Hands an accepted session back while no turn was served. False when a turn exists or is running."""
        try:
            self._lock_work(session_id)
        except ApiError:
            return False
        try:
            if self.journal.turn_count(session_id):
                return False
            self.chain.send("SessionEscrow", "releaseByMiner", p.bytes32(session_id))
            return True
        finally:
            self._unlock_work(session_id)

    def release_channel(self, work_id: str) -> bool:
        """Gives a channel back to its buyer while nothing was served or signed in it. False when something was, or a turn is running."""
        try:
            self._lock_work(work_id)
        except ApiError:
            return False
        try:
            work = self.journal.work(work_id)
            if work and (work["state"] or self.journal.turn_count(work_id)):
                return False
            self.chain.send("ComputeChannel", "releaseByMiner", p.bytes32(work_id))
            return True
        finally:
            self._unlock_work(work_id)

    def submit_session(self, session_id: str) -> str:
        # Waits for a running turn: the deadline of the result matters more than the other jobs of this thread.
        self._lock_work(session_id, wait=30)
        try:
            return self._submit_session(session_id)
        finally:
            self._unlock_work(session_id)

    def _submit_session(self, session_id: str) -> str:
        work = self.journal.work(session_id)
        if work["tx_hash"]:
            return work["tx_hash"]
        result, data = self.result(work, self.journal.turns(session_id))
        self.upload(work, data, result.evidence_hash)
        miner_sig = p.sign(p.session_result_message(self.chain.ctx("SessionEscrow"), session_id, result), self.chain.key)
        tx = self.chain.send("SessionEscrow", "submitResult", p.bytes32(session_id), result.as_tuple(), p.to_bytes(work["agent_sig"] or "0x"), p.to_bytes(miner_sig))
        self.journal.update_work(session_id, tx_hash=tx, status="Submitted")
        return tx

