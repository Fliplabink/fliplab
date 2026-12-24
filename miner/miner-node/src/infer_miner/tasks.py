"""Tasks: prompts from the auditor of the network, answered while no customer waits.

Only the key that rules on disputes can send one, so nobody else can use this machine for free. The answer carries the same
fingerprints as a paid one and is signed with the miner's key. Nothing is paid for it and nothing goes on the chain.
"""

from __future__ import annotations

import base64
import threading
import time
from typing import Any, Mapping

from eth_account.messages import SignableMessage, encode_defunct

from . import protocol as p
from .engine import ApiError, Engine

#: A task may be answered for at most this long after it was signed.
MAX_LIFETIME = 300
MAX_TOKENS = 512
VERIFIER_SECONDS = 600


def task_message(chain_id: int, miner: str, task_id: str, request: Mapping[str, Any], expires_at: int) -> SignableMessage:
    return encode_defunct(text=f"Network task\nchain: {chain_id}\nminer: {miner.lower()}\ntask: {task_id}\nrequest: {p.canonical_hash(request)}\nexpires: {expires_at}")


def answer_message(chain_id: int, miner: str, task_id: str, answer: Mapping[str, Any]) -> SignableMessage:
    return encode_defunct(text=f"Network task answer\nchain: {chain_id}\nminer: {miner.lower()}\ntask: {task_id}\nanswer: {p.canonical_hash(answer)}")


class Interrupted(Exception):
    """A customer came. The task gives way."""


class Tasks:
    def __init__(self, engine: Engine):
        self.engine = engine
        self._lock = threading.Lock()
        self._seen: dict[str, int] = {}  # task -> when it expires
        self._verifier, self._read_at = "", float("-inf")

    def _sender(self) -> str:
        if time.monotonic() - self._read_at > VERIFIER_SECONDS:
            self._verifier, self._read_at = self.engine.chain.call("VerifierRegistry", "operatorVerifier").lower(), time.monotonic()
        return self._verifier

    def _accept(self, body: Any) -> tuple[str, dict[str, Any]]:
        try:
            task_id, expires, signature = p.to_hex(p.bytes32(body["id"])), body["expiresAt"], p.to_bytes(body["signature"])
            request = p.turn_request(body["request"])
            if type(expires) is not int or len(signature) != 65 or request.get("tools"):
                raise ValueError
        except (KeyError, TypeError, ValueError):
            raise ApiError(400, "invalid_request", "A task needs id, request, expiresAt and signature") from None
        now = int(time.time())
        if not now <= expires <= now + MAX_LIFETIME:
            raise ApiError(401, "auth_expired", "The task has expired or is valid for too long")
        if not p.signed_by_key(task_message(self.engine.chain.chain_id, self.engine.miner, task_id, request, expires), body["signature"], self._sender()):
            raise ApiError(401, "invalid_signature", "The task is not signed by the auditor of this network")
        if not 1 <= request["max_tokens"] <= MAX_TOKENS:
            raise ApiError(400, "invalid_request", f"A task asks for at most {MAX_TOKENS} tokens")
        with self._lock:
            self._seen = {k: t for k, t in self._seen.items() if t >= now}
            if task_id in self._seen:
                raise ApiError(409, "task_repeated", "This task was already answered or begun")
            self._seen[task_id] = expires
        return task_id, request

    def run(self, body: Any) -> dict[str, Any]:
        task_id, request = self._accept(body)
        model = next((m for m in self.engine.models.values() if m.info.model_id == request["model"]), None)
        if model is None:
            raise ApiError(409, "model_not_served", "This miner does not serve this model")
        try:
            prompt = model.backend.encode_chat(request["messages"])
            g = self.engine.spare(model, prompt, request, Interrupted)
        except Interrupted:
            raise ApiError(503, "busy", "A customer came first") from None
        except ValueError as e:  # also a prompt that is too long
            raise ApiError(400, "invalid_request", str(e)) from None
        answer = {"content": g.content, "finishReason": g.finish_reason, "tokens": [int(t) for t in g.tokens], "fingerprints": base64.b64encode(g.fingerprints).decode()}
        chain = self.engine.chain
        return {"id": task_id, "answer": answer, "signature": p.sign(answer_message(chain.chain_id, self.engine.miner, task_id, answer), chain.key)}
