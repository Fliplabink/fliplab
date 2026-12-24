"""Points for miners that are ready before many customers are there.

Every hour, at a moment nobody outside can predict, each active miner gets a new test question. The reply is checked like a
paid one: this server repeats the work and compares the fingerprints. Each passed check counts the same, and the points of a
day are shared out by those counts. A miner that asks for its stake back gets nothing for that day: the stake can be free at
once, and one stake that moves from address to address could otherwise earn the most of a day several times. Points are entries in this table. They are not a token and cannot be moved or sold.

The programme is off without POINTS_START. Nothing here sends a transaction or can take a stake.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import socket
import statistics
import time
from typing import Any
from urllib.parse import urlparse

import httpx
from eth_utils import to_checksum_address
from infer_miner import protocol as p
from infer_miner.chain import Chain, ChainError, Event, EventReader
from infer_miner.config import LOCAL
from infer_miner.models.registry import known_models
from infer_miner.tasks import answer_message, task_message

from .checker import ModelLibrary, ModelNotReady, check_answer
from .questions import is_right, question
from .store import Store

log = logging.getLogger("infer.points")

DAY = 86400
DAYS = 30
ROUNDS = 24
#: In thousandths of a point. A day never gives out more than the first, a miner never gets more than the second.
DAILY, PER_MINER = 1_000_000_000, 50_000_000
#: Seconds a miner has for one reply.
REPLY_SECONDS = 120
MAX_REPLY = 1024 * 1024
#: A round that could not begin within this time after its moment is left out for everyone.
LATE_SECONDS = 600
#: With more replies than this still unchecked, no new round begins.
MAX_UNCHECKED = 2_000
AT_ONCE = 100
#: The list is final this long after the last day: a dispute over paid work of that day can end with a lost stake.
FINAL_AFTER = 14 * DAY
MAX_ATTEMPTS = 3
#: Of the tokens in a reply to a question at temperature 0, at least this share must be the model's first choice.
MIN_AGREEMENT = 0.9
#: Every passed check counts the same, so models that ask much less of a machine than the others do not take part.
MIN_PARAMETERS = 10**9

SCHEMA = """
CREATE TABLE IF NOT EXISTS point_miners (miner TEXT PRIMARY KEY, ejected INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS point_rounds (day INTEGER NOT NULL, round INTEGER NOT NULL, at INTEGER NOT NULL, miners INTEGER NOT NULL, note TEXT NOT NULL, PRIMARY KEY (day, round));
CREATE TABLE IF NOT EXISTS point_tasks (
  id TEXT PRIMARY KEY, day INTEGER NOT NULL, round INTEGER NOT NULL, miner TEXT NOT NULL, model_id TEXT NOT NULL, model_hash TEXT NOT NULL,
  kind TEXT NOT NULL, request TEXT NOT NULL, answer TEXT NOT NULL, reply TEXT, sent_at INTEGER NOT NULL, seconds REAL, tokens INTEGER,
  outcome TEXT NOT NULL DEFAULT 'sent', reason TEXT NOT NULL DEFAULT '', correct INTEGER, attempts INTEGER NOT NULL DEFAULT 0, UNIQUE (day, round, miner)
);
CREATE INDEX IF NOT EXISTS point_tasks_open ON point_tasks (outcome);
CREATE TABLE IF NOT EXISTS point_days (day INTEGER NOT NULL, miner TEXT NOT NULL, passed INTEGER NOT NULL, points INTEGER NOT NULL, PRIMARY KEY (day, miner));
CREATE TABLE IF NOT EXISTS point_leavers (day INTEGER NOT NULL, miner TEXT NOT NULL, PRIMARY KEY (day, miner));
CREATE TABLE IF NOT EXISTS point_settled (day INTEGER PRIMARY KEY, points INTEGER NOT NULL);
"""


class Refused(Exception):
    """The miner gave no usable reply. The text is shown to the miner."""


def share_out(passed: dict[str, int], rounds: int) -> dict[str, int]:
    """Thousandths of a point for each miner, from the number of its passed checks in the rounds that were held on one day."""
    total = sum(passed.values())
    return {m: min(n * PER_MINER // rounds, n * DAILY // total) for m, n in passed.items() if n}


def text(points: int) -> str:
    whole, rest = divmod(points, 1000)
    return f"{whole}.{rest:03}".rstrip("0").rstrip(".")


def public_address(url: str, local: bool) -> bool:
    """Miners write their address on the chain themselves, so it must not lead into this server's own network. The check of
    the certificate that follows keeps a name from changing its address afterwards."""
    u = urlparse(url)
    if local:
        return u.scheme in ("http", "https")
    if u.scheme != "https" or not u.hostname:
        return False
    try:
        found = socket.getaddrinfo(u.hostname, u.port or 443, type=socket.SOCK_STREAM)
        return bool(found) and all(ipaddress.ip_address(a[4][0].split("%")[0]).is_global for a in found)
    except (OSError, ValueError):
        return False


class Points:
    def __init__(self, start: int, chain: Chain, store: Store, library: ModelLibrary, start_block: int, transport: httpx.AsyncBaseTransport | None = None, clock=time.time):
        self.start, self.chain, self.store, self.library, self.now = start, chain, store, library, clock
        self.transport = transport
        self._owners: dict[str, str] = {}
        self.token: str | None = None  # address of the contract that gets the shares, see minting.py
        store.script(SCHEMA)
        before = store.get("points_start")
        if before is not None and int(before) != start and store.rows("SELECT 1 FROM point_rounds LIMIT 1"):
            raise ValueError("The points programme has begun already, so POINTS_START cannot change")
        store.put("points_start", str(start))
        # Replies were lost with an earlier process. That is no fault of the miners, so the whole round does not count.
        for r in store.rows("SELECT DISTINCT day, round FROM point_tasks WHERE outcome='sent'"):
            why = "This server restarted during the round"
            store.run("UPDATE point_tasks SET outcome='void', reason=? WHERE day=? AND round=?", why, r["day"], r["round"])
            store.run("UPDATE point_rounds SET note=? WHERE day=? AND round=?", why, r["day"], r["round"])
        self._events = EventReader(chain, ("MinerRegistry",), start_block)

    # --- miners ----------------------------------------------------------------------------------------------------------
    def _on_event(self, e: Event) -> None:
        if e.name == "MinerRegistered":
            self.store.run("INSERT OR IGNORE INTO point_miners (miner) VALUES (?)", e.args["miner"])
        elif e.name == "MinerEjected":
            self.store.run("INSERT INTO point_miners VALUES (?,1) ON CONFLICT (miner) DO UPDATE SET ejected=1", e.args["miner"])
        elif e.name == "UnstakeRequested":
            day = (self.chain.block_time(e.block) - self.start) // DAY
            if 0 <= day < DAYS:
                self.store.run("INSERT OR IGNORE INTO point_leavers VALUES (?,?)", day, e.args["miner"])

    def scan(self) -> None:
        # "points_next_block" was the name before requests to unstake counted. Those are read again from the start.
        before = next_block = int(self.store.get("points_read_to") or 0)
        for next_block in self._events.read(before, self._on_event):
            self.store.put("points_read_to", str(next_block))
        if next_block > before:
            self.store.put("points_read_time", str(self.chain.block_time(next_block - 1)))

    def _offer(self, miner: str) -> tuple[str, list[str]] | None:
        """Address and checkable models of a miner that has its full stake and may take customers now."""
        a = to_checksum_address(miner)
        call = lambda fn, *args: self.chain.call("MinerRegistry", fn, *args)  # noqa: E731
        if not call("isActiveMiner", a) or call("isFrozen", a) or call("isSuspended", a) or call("stakeOf", a) < call("requiredStake", call("capacityOf", a)[0]):
            return None
        local = self.chain.chain_id in LOCAL
        ready = {h for h, m in known_models().items() if h in self.library.hashes and (local or (not m.demo and m.parameters >= MIN_PARAMETERS))}
        models = sorted(h for h in (p.to_hex(m[0]) for m in call("modelsOf", a)) if h in ready)
        return (call("endpointOf", a).rstrip("/"), models) if models else None

    def _offers(self) -> dict[str, tuple[str, list[str]]]:
        out = {}
        for miner in self._registered():
            try:
                offer = self._offer(miner)
            except (ChainError, ValueError) as e:
                self.chain.head()  # raises when the chain cannot be read at all: then the round is tried again
                log.warning("left out %s, its registration cannot be read: %s", miner, e)
                continue
            if offer:
                out[miner] = offer
        return out

    # --- rounds ----------------------------------------------------------------------------------------------------------
    def _secret(self, *parts: Any) -> bytes:
        message = "|".join(["infer/points/v1", str(self.chain.chain_id), str(self.start), *map(str, parts)])
        return hmac.new(self.chain.key, message.encode(), hashlib.sha256).digest()

    def round_time(self, day: int, round_: int) -> int:
        length = DAY // ROUNDS
        return self.start + day * DAY + round_ * length + int.from_bytes(self._secret("time", day, round_)[:8], "big") % (length - LATE_SECONDS)

    def run_rounds(self) -> None:
        now = int(self.now())
        day, second = divmod(now - self.start, DAY)
        if not 0 <= day < DAYS:
            return
        round_ = second // (DAY // ROUNDS)
        at = self.round_time(day, round_)
        if now < at or self.store.rows("SELECT 1 FROM point_rounds WHERE day=? AND round=?", day, round_):
            return
        self.scan()
        note = ""
        if now > at + LATE_SECONDS:
            note = "This server was not running at that time"
        elif self.store.rows("SELECT COUNT(*) AS n FROM point_tasks WHERE outcome='answered'")[0]["n"] > MAX_UNCHECKED:
            note = "Too many replies were still unchecked"
        offers = {} if note else self._offers()
        self.store.run("INSERT INTO point_rounds VALUES (?,?,?,?,?)", day, round_, now, len(offers), note)
        tasks = [self._task(day, round_, miner, models, now) for miner, (_, models) in offers.items()]
        if not tasks:
            return
        asyncio.run(self._ask_all([(t, offers[t["miner"]][0]) for t in tasks]))
        log.info("day %s, round %s: %s miners asked", day + 1, round_ + 1, len(tasks))

    def _registered(self) -> list[str]:
        return [r["miner"] for r in self.store.rows("SELECT miner FROM point_miners WHERE ejected=0 ORDER BY miner")]

    def _task(self, day: int, round_: int, miner: str, models: list[str], now: int) -> dict[str, Any]:
        seed = self._secret("task", day, round_, miner)
        task_id, model_hash = p.to_hex(hashlib.sha256(seed).digest()), models[seed[0] % len(models)]
        q, model_id = question(seed), known_models()[model_hash].model_id
        request = p.turn_request({"model": model_id, "messages": [{"role": "user", "content": q.text}], "max_tokens": q.max_tokens, "temperature": 0, "seed": 0})
        self.store.run(
            "INSERT INTO point_tasks (id, day, round, miner, model_id, model_hash, kind, request, answer, sent_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            task_id, day, round_, miner, model_id, model_hash, q.kind, p.canonical_json(request), q.answer, now,
        )
        return {"id": task_id, "miner": miner, "request": request}

    def _missed(self, task_id: str, reason: str) -> None:
        self.store.run("UPDATE point_tasks SET outcome='missed', reason=? WHERE id=? AND outcome='sent'", reason, task_id)

    async def _ask_all(self, tasks: list[tuple[dict[str, Any], str]]) -> None:
        slots = asyncio.Semaphore(AT_ONCE)

        async def one(t: dict[str, Any], endpoint: str) -> None:
            async with slots:
                await self._ask(http, t, endpoint)

        async with httpx.AsyncClient(timeout=REPLY_SECONDS, follow_redirects=False, transport=self.transport, limits=httpx.Limits(max_connections=AT_ONCE)) as http:
            await asyncio.gather(*(one(t, e) for t, e in tasks))

    async def _ask(self, http: httpx.AsyncClient, t: dict[str, Any], endpoint: str) -> None:
        try:
            if not await asyncio.to_thread(public_address, endpoint, self.chain.chain_id in LOCAL):
                raise Refused("The miner's address does not lead to a public server")
            began = time.monotonic()
            # One limit for the whole reply, so a miner that sends it byte by byte cannot hold a connection.
            reply = await asyncio.wait_for(self._post(http, f"{endpoint}/tasks", t), REPLY_SECONDS)
            seconds = time.monotonic() - began
        except (asyncio.TimeoutError, TimeoutError):
            return self._missed(t["id"], "No reply in time")
        except Refused as e:
            return self._missed(t["id"], str(e))
        except Exception as e:  # noqa: BLE001 - one miner must never stop the round of all others
            log.info("task for %s: %s", t["miner"], type(e).__name__)
            return self._missed(t["id"], "The miner could not be reached")
        self.store.run(
            "UPDATE point_tasks SET outcome='answered', reply=?, seconds=?, tokens=? WHERE id=? AND outcome='sent'",
            json.dumps(reply), round(seconds, 3), len(reply["tokens"]), t["id"],
        )

    async def _post(self, http: httpx.AsyncClient, url: str, t: dict[str, Any]) -> dict[str, Any]:
        expires = int(time.time()) + REPLY_SECONDS
        signature = p.sign(task_message(self.chain.chain_id, t["miner"], t["id"], t["request"], expires), self.chain.key)
        data = bytearray()
        async with http.stream("POST", url, json={"id": t["id"], "request": t["request"], "expiresAt": expires, "signature": signature}) as r:
            async for block in r.aiter_bytes():
                data += block
                if len(data) > MAX_REPLY:
                    raise Refused("The reply is too long")
        if r.status_code == 503:
            raise Refused("The miner was busy or not connected")
        if r.status_code != 200:
            raise Refused(f"The miner answered with status {r.status_code}")
        try:
            body = json.loads(bytes(data))
            a = body["answer"]
            tokens = a["tokens"]
            good = isinstance(a["content"], str) and isinstance(a["finishReason"], str) and isinstance(tokens, list) and tokens and all(type(x) is int and 0 <= x < 2**31 for x in tokens)
            base64.b64decode(a["fingerprints"], validate=True)
            answer = {k: a[k] for k in ("content", "finishReason", "tokens", "fingerprints")}
            message = answer_message(self.chain.chain_id, t["miner"], t["id"], answer)
            good = good and (p.signed_by_key(message, body["signature"], t["miner"]) or await self._signed_by_contract(t["miner"], message, p.to_bytes(body["signature"])))
        except (KeyError, TypeError, ValueError, RecursionError):
            good = False
        if not good:
            raise Refused("The reply is incomplete or not signed by the miner")
        return answer

    async def _signed_by_contract(self, miner: str, message: Any, signature: bytes) -> bool:
        """For a miner whose stake belongs to another wallet: it is a contract, which knows its mining key (ERC-1271)."""
        if len(signature) != 65:
            return False
        for pause in (0, 1, 3):  # a node that does not answer is no fault of the miner
            await asyncio.sleep(pause)
            try:
                if await asyncio.to_thread(self.chain.verify_contract_signature, miner, message, signature):
                    return True
            except ChainError:
                pass
        return False

    # --- checks ----------------------------------------------------------------------------------------------------------
    def run_checks(self) -> None:
        """Runs in the thread that uses the models, a few at a time, so that audits of paid work go first."""
        for r in self.store.rows("SELECT * FROM point_tasks WHERE outcome='answered' ORDER BY sent_at, id LIMIT 3"):
            if r["attempts"] >= MAX_ATTEMPTS:
                self._checked(r, "unclear", "The check could not be finished")
                continue
            # Counted on disk first: a reply that ends the process is given up after a few restarts.
            self.store.run("UPDATE point_tasks SET attempts=attempts+1 WHERE id=?", r["id"])
            try:
                outcome, reason = self._check(r)
            except ModelNotReady:
                self.store.run("UPDATE point_tasks SET attempts=attempts-1 WHERE id=?", r["id"])
                return
            except Exception:  # noqa: BLE001 - a failure of this server must never become a verdict
                log.exception("check of task %s failed", r["id"])
                continue
            self._checked(r, outcome, reason)

    def _checked(self, r: dict[str, Any], outcome: str, reason: str) -> None:
        right = is_right(json.loads(r["reply"])["content"], r["answer"])
        self.store.run("UPDATE point_tasks SET outcome=?, reason=?, correct=? WHERE id=?", outcome, reason, int(right), r["id"])

    def _check(self, r: dict[str, Any]) -> tuple[str, str]:
        request, reply = json.loads(r["request"]), json.loads(r["reply"])
        loaded = self.library.get(r["model_hash"])
        if loaded is None:
            return "unclear", "This server has no copy of the model"
        backend, tokens = loaded[0], reply["tokens"]
        f = check_answer({
            "request": request, "response": {"content": reply["content"], "tokens": tokens}, "promptTokens": backend.encode_chat(request["messages"]), "fingerprints": reply["fingerprints"],
        }, r["model_hash"], 0, self.library)
        if f.outcome != "pass":
            return {"fail": "fail", "inconclusive": "unclear"}[f.outcome], f.reason.removeprefix("Turn 0: ")
        # The fingerprints show that the model read these tokens. These two show that it also chose them, and all of them.
        agreed, of = map(int, f.detail["greedyTokenAgreement"].split("/"))
        if agreed < MIN_AGREEMENT * of:
            return "unclear", f"Only {agreed} of {of} tokens are the model's first choice"
        if len(tokens) < request["max_tokens"] and not (tokens[-1] in backend.stops and f.detail["lastTokenGreedy"]):
            return "unclear", "The reply stops before its end"
        return "pass", f.reason.removeprefix("Turn 0: ")

    # --- days --------------------------------------------------------------------------------------------------------------
    def settle_days(self) -> None:
        over = min(DAYS, (int(self.now()) - self.start - LATE_SECONDS) // DAY)
        done = {r["day"] for r in self.store.rows("SELECT day FROM point_settled")}
        if len(done) >= over:
            return
        self.scan()
        read = int(self.store.get("points_read_time") or 0)
        for day in range(over):
            if read < self.start + (day + 1) * DAY:
                break  # a request to unstake on this day may still be unread
            if day in done or self.store.rows("SELECT 1 FROM point_tasks WHERE day=? AND outcome IN ('sent','answered') LIMIT 1", day):
                continue
            rows = self.store.rows("SELECT miner, SUM(outcome='pass') AS passed, SUM(outcome='fail') AS failed FROM point_tasks WHERE day=? GROUP BY miner", day)
            # One reply of another model costs the whole day, and so does a request to unstake.
            left = {r["miner"] for r in self.store.rows("SELECT miner FROM point_leavers WHERE day=?", day)}
            held = self.store.rows("SELECT COUNT(*) AS n FROM point_rounds WHERE day=? AND note=''", day)[0]["n"]
            points = share_out({r["miner"]: r["passed"] for r in rows if not r["failed"] and r["miner"] not in left}, held)
            self.store.settle_points(day, [(day, r["miner"], r["passed"], points.get(r["miner"], 0)) for r in rows], sum(points.values()))
            log.info("day %s: %s points for %s miners", day + 1, text(sum(points.values())), len(points))

    # --- what everyone can read ----------------------------------------------------------------------------------------------
    def totals(self) -> list[dict[str, Any]]:
        """Points of the finished days. A miner that lost its stake for cheating has none."""
        return self.store.rows(
            "SELECT d.miner, SUM(d.points) AS points, SUM(d.passed) AS passed FROM point_days d LEFT JOIN point_miners m ON m.miner=d.miner"
            " WHERE COALESCE(m.ejected, 0)=0 GROUP BY d.miner HAVING SUM(d.points)>0 ORDER BY points DESC, d.miner"
        )

    def finished(self) -> int:
        return self.store.rows("SELECT COUNT(*) AS n FROM point_settled")[0]["n"]

    def final(self) -> bool:
        return self.finished() == DAYS and self.now() >= self.start + DAYS * DAY + FINAL_AFTER

    def overview(self) -> dict[str, Any]:
        totals, done = self.totals(), self.finished()
        models = []
        for m in self.store.rows("SELECT DISTINCT model_id FROM point_tasks WHERE outcome='pass' ORDER BY model_id"):
            rows = self.store.rows("SELECT kind, correct, tokens, seconds FROM point_tasks WHERE outcome='pass' AND model_id=?", m["model_id"])
            long = [r["tokens"] / max(r["seconds"], 0.001) for r in rows if r["tokens"] >= 64]  # a few words say nothing about speed
            models.append({
                "modelId": m["model_id"], "answers": len(rows), "rightPercent": round(100 * sum(r["correct"] for r in rows) / len(rows), 1),
                "tokensPerSecond": round(statistics.median(long), 1) if long else None,
            })
        return {
            "token": self.token, "start": self.start, "end": self.start + DAYS * DAY, "days": DAYS, "finishedDays": done, "final": self.final(), "roundsPerDay": ROUNDS,
            "pointsPerDay": text(DAILY), "mostPerMinerAndDay": text(PER_MINER), "given": text(sum(t["points"] for t in totals)),
            "miners": [{"miner": t["miner"], "points": text(t["points"]), "passed": t["passed"]} for t in totals], "models": models,
        }

    def tasks(self, miner: str | None, before: int, limit: int) -> list[dict[str, Any]]:
        rows = self.store.rows(
            "SELECT rowid AS n, *, EXISTS (SELECT 1 FROM point_leavers l WHERE l.day=point_tasks.day AND l.miner=point_tasks.miner) AS left_that_day FROM point_tasks WHERE rowid<? AND (? IS NULL OR miner=?) AND outcome!='sent' ORDER BY rowid DESC LIMIT ?", before, miner, miner, limit,
        )
        return [{
            "n": r["n"], "id": r["id"], "day": r["day"] + 1, "round": r["round"] + 1, "miner": r["miner"], "modelId": r["model_id"], "kind": r["kind"], "at": r["sent_at"],
            "seconds": r["seconds"], "tokens": r["tokens"], "outcome": "waiting" if r["outcome"] == "answered" else r["outcome"], "reason": r["reason"], "right": None if r["correct"] is None else bool(r["correct"]),
            "dayLost": "The miner asked to unstake on this day" if r["left_that_day"] else None,
        } for r in rows]

    def _wallet(self, miner: str) -> str:
        """Who gets the coins of this miner. An account of MinerAccounts.sol exists on this chain only, so it is its owner, who never changes."""
        if miner not in self._owners:
            owner = self.chain.call("MinerAccounts", "ownerOf", to_checksum_address(miner)).lower() if "MinerAccounts" in self.chain.addresses else p.ZERO_ADDRESS
            self._owners[miner] = miner if owner == p.ZERO_ADDRESS else owner
        return self._owners[miner]

    def payout(self) -> dict[str, Any]:
        """One coin for each point, in the smallest unit, in the order of the addresses. See FINAL_AFTER."""
        points: dict[str, int] = {}
        for t in self.totals():
            wallet = self._wallet(t["miner"])
            points[wallet] = points.get(wallet, 0) + t["points"]
        balances = [{"address": to_checksum_address(a), "amount": str(n * 10**15)} for a, n in sorted(points.items())]
        return {"chainId": self.chain.chain_id, "start": self.start, "final": self.final(), "total": str(sum(int(b["amount"]) for b in balances)), "balances": balances}
