"""Background work: accepts sessions, submits and closes, answers disputes, collects earnings, sends heartbeats."""

from __future__ import annotations

import json
import logging
import time
from typing import Any

import httpx
from eth_utils import to_checksum_address

from . import protocol as p
from .chain import MINER_STATE, Chain, ChainError, Event, EventReader, Ticker, without_urls
from .config import Settings
from .engine import ApiError, Engine
from .journal import Journal
from .units import Units, due_by

log = logging.getLogger("infer.worker")

WATCHED = ("SessionEscrow", "ComputeChannel", "DisputeManager", "EvidenceStore")
#: An accepted session without a prompt is handed back this long before its deadline; missing the deadline costs stake.
RELEASE_MARGIN_SECONDS = 180
UNMETERED_TOKENS = 1  # sessions that do not state their compute are priced as at least one token


class Worker:
    def __init__(self, settings: Settings, chain: Chain, journal: Journal, engine: Engine):
        self.s, self.chain, self.journal, self.engine = settings, chain, journal, engine
        self.ticker = Ticker("infer-worker")
        every = self.ticker.every
        self.on_replaced = lambda: None  # ends the process, see cli.py
        self._replaced = 0
        if chain.owner:
            every(settings.POLL_SECONDS * 6, "account", self.check_key)
        self.units = Units(chain, journal, settings.start_block)
        every(settings.POLL_SECONDS, "unit-events", self.units.scan_events)  # first: they decide which requests are prepaid
        every(settings.POLL_SECONDS, "events", self.scan_events)
        every(settings.POLL_SECONDS, "requests", self.accept_requests)
        every(settings.POLL_SECONDS, "sessions", self.submit_due_sessions)
        every(settings.POLL_SECONDS, "units", self.units.prove_deliveries)
        every(settings.POLL_SECONDS, "releases", self.release_unserved_sessions)
        every(settings.POLL_SECONDS, "channels", self.settle_channels)
        every(settings.POLL_SECONDS, "unused-channels", self.release_unused_channels)
        every(settings.POLL_SECONDS, "disputes", self.answer_disputes)
        every(settings.WITHDRAW_SECONDS, "earnings", self.withdraw_earnings)
        every(settings.WITHDRAW_SECONDS, "unit-payments", self.units.settle_deliveries)
        every(settings.HEARTBEAT_SECONDS, "heartbeat", self.heartbeat)
        if settings.GATEWAY_URL:
            every(settings.GATEWAY_HEARTBEAT_SECONDS, "gateway-heartbeat", self.gateway_heartbeat)
        self._requests: dict[str, dict[str, Any]] = {}
        self._events = EventReader(chain, WATCHED, settings.start_block)

    @property
    def me(self) -> str:
        return self.chain.address

    def check_key(self) -> None:
        """Stops this node once the owner has authorized another key. Asked twice: a node behind can still name an earlier key."""
        self._replaced = self._replaced + 1 if self.chain.replaced() else 0
        if self._replaced >= 2:
            self.on_replaced()
            raise ChainError("the owner has authorized another mining key, so this one can do nothing any more")

    # --- registration -----------------------------------------------------------------------------------------------------
    def register(self) -> str:
        """Registers, or updates an existing registration to match the configuration. Returns what was done."""
        me = to_checksum_address(self.me)
        state = MINER_STATE[self.chain.call("MinerRegistry", "stateOf", me)]
        listings = [(p.bytes32(m.info.model_hash), m.info.model_id, m.price_in, m.price_out) for m in self.engine.models.values()]
        need = self.chain.call("MinerRegistry", "requiredStake", self.s.CAPACITY_GN)
        stake = need if self.s.MINER_STAKE is None else self.s.MINER_STAKE
        if state == "None":
            if self.chain.owner and not self.chain.call("MinerAccount", "stakeWaiting"):
                raise ChainError("The owner has taken the stake back. This miner can register again once the owner has staked again")
            if stake < need:
                raise ChainError(f"MINER_STAKE is {stake}, the registry needs at least {need} for this capacity")
            balance = self.chain.call("InferenceToken", "balanceOf", me)
            if balance < stake:
                if self.chain.owner:
                    raise ChainError(f"The account {self.me} holds {balance}, but the stake is {stake}. Its owner can send the rest to it")
                raise ChainError(f"The miner wallet holds {balance}, but the stake is {stake}")
            if self.chain.owner:  # everything that waits in the account becomes the stake
                self.chain.send("MinerAccount", "register", self.s.PUBLIC_ENDPOINT, listings, self.s.CAPACITY_GN)
                return "registered"
            self.chain.ensure_allowance("MinerRegistry", stake)
            self.chain.send("MinerRegistry", "register", self.s.PUBLIC_ENDPOINT, listings, 0, self.s.CAPACITY_GN, stake)
            return "registered"
        if state == "Unstaking":
            return "leaving: no new work, open work is finished"
        if state != "Active":
            raise ChainError(f"This miner is {state.lower()} on-chain and cannot take work")
        done = []
        have = self.chain.call("MinerRegistry", "stakeOf", me)
        if self.s.MINER_STAKE is not None and have < stake:
            self.chain.ensure_allowance("MinerRegistry", stake - have)
            self.chain.send("MinerRegistry", "addStake", stake - have)
            done.append("stake")
        capacity = self.chain.call("MinerRegistry", "capacityOf", me)[0]
        if self.chain.call("MinerRegistry", "endpointOf", me) != self.s.PUBLIC_ENDPOINT or capacity != self.s.CAPACITY_GN:
            self.chain.send("MinerRegistry", "updateMiner", self.s.PUBLIC_ENDPOINT, self.s.CAPACITY_GN)
            done.append("endpoint or capacity")
        current = {bytes(m[0]): (bytes(m[0]), *m[1:]) for m in self.chain.call("MinerRegistry", "modelsOf", me)}
        for listing in listings:
            if current.pop(listing[0], None) != listing:
                self.chain.send("MinerRegistry", "setModel", listing)
                done.append(f"model {listing[1]}")
        for stale in current:
            self.chain.send("MinerRegistry", "removeModel", stale)
            done.append("removed a model that is no longer configured")
        return f"updated {', '.join(done)}" if done else "already registered"

    def heartbeat(self) -> None:
        if self.chain.call("MinerRegistry", "isActiveMiner", to_checksum_address(self.me)):
            self.chain.send("MinerRegistry", "heartbeat", self.engine.busy.count)

    def gateway_heartbeat(self) -> None:
        sent_at, load = int(time.time()), self.engine.busy.count
        signature = p.sign(p.heartbeat_message(self.chain.ctx("SpendVault"), self.me, load, sent_at), self.chain.key)
        r = self.engine.http.post(f"{self.s.GATEWAY_URL}/v1/heartbeat", json={"miner": self.me, "load": str(load), "sentAt": sent_at, "signature": signature})
        if r.status_code >= 300 and r.status_code != 409:
            raise RuntimeError(f"gateway answered {r.status_code}")

    # --- events --------------------------------------------------------------------------------------------------------------
    def scan_events(self) -> None:
        for next_block in self._events.read(int(self.journal.get("next_block") or self.s.start_block), self._on_event):
            self.journal.put("next_block", str(next_block))

    def _on_event(self, e: Event) -> None:
        a = e.args
        if e.name == "SessionRequested":
            self._requests[a["sessionId"]] = {"sessionId": a["sessionId"], "acceptDeadline": a["acceptDeadline"]}
        elif e.name in ("SessionAccepted", "SessionCancelled", "SessionTimedOut"):
            self._requests.pop(a["sessionId"], None)
            if e.name == "SessionTimedOut":
                self._mark(a["sessionId"], status="Refunded")
        elif e.name == "SessionSettled":
            self._mark(a["sessionId"], status="Settled", settled=1)
        elif e.name == "SessionSubmitted" and a["miner"] == self.me:
            self._mark(a["sessionId"], status="Submitted", tx_hash=e.tx_hash)
        elif e.name == "ChannelOpened" and a["miner"] == self.me:
            self.journal.track_channel(a["channelId"])
        elif e.name == "ChannelClosing":
            self._mark(a["channelId"], status="Closing")
        elif e.name == "ChannelSettled":
            self._mark(a["channelId"], status="Settled", settled=1)
            self.journal.drop_channel(a["channelId"])
        elif e.name == "ChannelRefunded":
            self._mark(a["channelId"], status="Refunded")
            self.journal.drop_channel(a["channelId"])
        elif e.name == "DisputeOpened" and a["miner"] == self.me:
            log.warning("dispute %s opened on %s, turn %s", a["disputeId"], a["workId"], a["turnIndex"])
            self.journal.track_dispute(a["disputeId"], a["workId"])
        elif e.name == "EvidenceRequested" and self.journal.work(a["workId"]):
            self._serve_evidence(a["workId"])

    def _mark(self, work_id: str, **fields: Any) -> None:
        if self.journal.work(work_id):
            self.journal.update_work(work_id, **fields)

    # --- sessions ------------------------------------------------------------------------------------------------------------
    def accept_requests(self) -> None:
        reconsider = set(self.journal.requests_to_reconsider())
        candidates = {**self._requests, **{i: {} for i in reconsider}}
        if self.s.GATEWAY_URL and self.s.ACCEPT_SESSIONS != "off":
            try:
                r = self.engine.http.get(f"{self.s.GATEWAY_URL}/v1/requests/open", params={"miner": self.me})
                r.raise_for_status()
                for item in r.json()["items"]:
                    candidates.setdefault(p.to_hex(p.bytes32(item["sessionId"])), item)
            except (httpx.HTTPError, ValueError, KeyError, TypeError) as e:
                log.info("gateway request list unavailable: %s", type(e).__name__)
        if not candidates:
            return
        now = self.chain.now()
        for session_id in candidates:
            if session_id not in reconsider and self.journal.request_outcome(session_id):
                self._requests.pop(session_id, None)
                continue
            # The gateway only hints; every field that matters is read from the chain.
            s = self.chain.session(session_id)
            unit = self.units.waiting_for(session_id, s, now) if s else None
            reason = "unknown" if s is None else self._refusal(s, now, unit is not None)
            if reason is None:
                if unit:
                    # Before accepting: the prompt can arrive right afterwards, and the turn has to know what it owes.
                    self.journal.update_redemption(unit["redemption_id"], session_id=session_id)
                try:
                    self.chain.send("SessionEscrow", "accept", p.bytes32(session_id))
                    reason = "accepted"
                    log.info("accepted session %s", session_id)
                except ChainError as e:
                    if e.name is None and "reverted" not in str(e):
                        raise
                    reason = str(e)
                    log.info("session %s not accepted: %s", session_id, reason)
                    if unit:
                        self.journal.update_redemption(unit["redemption_id"], session_id=None)
            elif s and s.status == "Requested" and s.accept_deadline > now and session_id not in reconsider:
                self.journal.note_refusal(session_id, s.agent, s.request_commitment, s.accept_deadline, now)
            if session_id in reconsider:
                self.journal.drop_refusal(session_id)
            self.journal.set_request_outcome(session_id, reason)
            self._requests.pop(session_id, None)

    def _refusal(self, s, now: int, prepaid: bool) -> str | None:
        """Why this request is not worth accepting, or None. `prepaid`: its buyer redeemed units of this miner for it, so
        neither the fee nor the setting decides, and several turns may deliver the compute."""
        if s.status != "Requested":
            return s.status.lower()
        if s.accept_deadline <= now:
            return "accept deadline passed"
        if s.preferred_miner not in (p.ZERO_ADDRESS, self.me):
            return "reserved for another miner"
        if self.s.ACCEPT_SESSIONS == "off" and not prepaid:
            return "sessions are switched off"
        if self.s.ACCEPT_SESSIONS == "preferred" and not prepaid and s.preferred_miner != self.me:
            return "not addressed to this miner"
        if s.confidential:
            return "needs attested hardware"
        m = self.engine.models.get(s.model_hash)
        if not m:
            return "model not served"
        if prepaid:
            return None
        tokens = -(-s.flops // (2 * m.info.parameters)) or UNMETERED_TOKENS
        if tokens > m.info.context_length:
            return "asks for more compute than one turn of this model can use"
        # The split between input and output is unknown, so the dearer price is used.
        if s.fee < p.turn_cost(0, tokens, 0, max(m.price_in, m.price_out)):
            return "fee is below this miner's price"
        return None

    def submit_due_sessions(self) -> None:
        """No co-signature in time: submit with the miner's signature only."""
        due = self.journal.works("kind='session' AND tx_hash IS NULL AND status='Accepted' AND submit_at IS NOT NULL")
        if not due:
            return
        chain_now = self.chain.now()
        failed: Exception | None = None
        for w in due:
            # Submitting ends the session. While redeemed units are not used up, only the deadline does that.
            if chain_now < self._submit_deadline(w) and (time.time() < w["submit_at"] or self.engine.unit_tokens_due(w)):
                continue
            try:
                if chain_now > w["submit_by"]:
                    # A late result still counts, until somebody reported the timeout.
                    s = self.chain.session(w["work_id"])
                    if s is None:
                        continue
                    if s.status != "Accepted":
                        self.journal.update_work(w["work_id"], status=s.status)
                        continue
                self.engine.submit_session(w["work_id"])
            except (ApiError, ChainError) as e:
                if not isinstance(e, ApiError) or e.code != "turn_in_progress":
                    log.warning("result of session %s not submitted: %s", w["work_id"], e)
                    failed = e
        if failed:
            raise failed

    def _submit_deadline(self, w: dict[str, Any]) -> int:
        """When a result goes out even if the buyer might still sign it or send another turn."""
        redemption = self.journal.redemption_of(w["work_id"])
        if redemption is None:
            return w["submit_by"] - 60
        margin = min(RELEASE_MARGIN_SECONDS, max(60, (w["submit_by"] - w["created_at"]) // 3))
        return min(w["submit_by"] - margin, due_by(redemption))

    def release_unserved_sessions(self) -> None:
        """Hands back accepted sessions whose buyer never sent the prompt, shortly before the miner would be at fault."""
        accepted = self.journal.requests_with("accepted")
        if not accepted:
            return
        now = self.chain.now()
        for session_id in accepted:
            s = self.chain.session(session_id)
            if s is None:
                continue  # an RPC node that is behind
            if s.status != "Accepted" or s.miner != self.me or self.journal.turn_count(session_id):
                self.journal.set_request_outcome(session_id, "done")
                continue
            submit_by, _ = self.chain.call("SessionEscrow", "deadlinesOf", p.bytes32(session_id))
            if now < submit_by - min(RELEASE_MARGIN_SECONDS, (submit_by - s.accepted_at) // 3):
                continue
            try:
                if self.engine.release_session(session_id):
                    log.info("released session %s: the buyer sent no prompt", session_id)
                    self.journal.set_request_outcome(session_id, "released")
            except ChainError as e:
                log.warning("session %s not released: %s", session_id, e)

    # --- channels --------------------------------------------------------------------------------------------------------------
    def settle_channels(self) -> None:
        open_works = self.journal.works("kind='channel' AND status IN ('Open','Closing')")
        if not open_works:
            return
        now, leaving = self.chain.now(), self._leaving()
        for w in open_works:
            c = self.chain.channel(w["work_id"])
            if c is None:
                continue  # an RPC node that is behind, or a reorganisation; the next pass looks again
            if c.status != w["status"]:
                self.journal.update_work(w["work_id"], status=c.status, **({"settled": 1} if c.status == "Settled" else {}))
            if c.status in ("Open", "Closing"):
                try:
                    self._settle_channel(w, c, now, leaving)
                except (ChainError, ApiError) as e:
                    log.warning("channel %s: %s", w["work_id"], e)

    def release_unused_channels(self) -> None:
        """Anyone can open a channel with a miner, and an open one keeps the stake. So a miner that leaves gives back at once
        what nobody has used."""
        opened = self.journal.opened_channels()
        if not opened or not self._leaving():
            return
        for cid in opened:
            c = self.chain.channel(cid)
            if c is None or c.status not in ("Open", "Closing") or c.cumulative_amount:
                continue
            try:
                if self.engine.release_channel(cid):
                    self.journal.drop_channel(cid)
                    log.info("gave back channel %s: nobody has used it", cid)
            except ChainError as e:
                log.warning("channel %s not given back: %s", cid, e)

    def _leaving(self) -> bool:
        return MINER_STATE[self.chain.call("MinerRegistry", "stateOf", to_checksum_address(self.me))] == "Unstaking"

    def _settle_channel(self, w: dict[str, Any], c, now: int, leaving: bool = False) -> None:
        cid = w["work_id"]
        signed = self.engine.signed_state(w)
        if w["close_sig"] and signed and signed[0].cumulative_amount >= c.cumulative_amount:
            result = p.WorkResult.from_json(json.loads(w["close_result"]))
            miner_sig = w["close_sig"]
            if self.chain.owner and result.transcript_root == signed[0].transcript_root:
                # The owner may have replaced the key that signed it.
                miner_sig = p.sign(p.channel_close_message(self.chain.ctx("ComputeChannel"), cid, signed[0].nonce, signed[0].cumulative_amount, result), self.chain.key)
            self.chain.send("ComputeChannel", "closeCooperative", signed[0].as_tuple(), result.as_tuple(), p.to_bytes(signed[1]), p.to_bytes(miner_sig))
            return
        payable = signed is not None and signed[0].cumulative_amount > 0
        if c.status == "Open":
            margin = min(self.s.CLOSE_MARGIN_SECONDS, max(60, (c.expiry - w["created_at"]) // 4))
            # An open channel keeps the stake, so a miner that leaves takes its pay now and not at the end.
            if now < c.expiry - margin and not leaving:
                return
            if payable:
                self.chain.send("ComputeChannel", "closeByMiner", signed[0].as_tuple(), self._closing_result(w, signed[0]).as_tuple(), p.to_bytes(signed[1]))
            elif now > c.expiry and c.cumulative_amount == 0 and not self.journal.turn_count(cid):
                self.chain.send("ComputeChannel", "releaseByMiner", p.bytes32(cid))
            return
        if payable and signed[0].cumulative_amount > c.cumulative_amount:
            # Counts even after the challenge period, as long as nobody has finalized.
            self.chain.send("ComputeChannel", "challengeClose", signed[0].as_tuple(), self._closing_result(w, signed[0]).as_tuple(), p.to_bytes(signed[1]))
        elif now > c.challenge_ends_at:
            self.chain.send("ComputeChannel", "finalizeClose", p.bytes32(cid))
        elif payable and signed[0].cumulative_amount == c.cumulative_amount and self.journal.get(f"result:{cid}") is None:
            # The buyer posted the newest state itself. Without a result the work would leave no proof record.
            try:
                self.chain.send("ComputeChannel", "challengeClose", signed[0].as_tuple(), self._closing_result(w, signed[0]).as_tuple(), p.to_bytes(signed[1]))
            except ChainError as e:
                if e.name != "StaleState":  # a result is already stored
                    raise
            self.journal.put(f"result:{cid}", "1")

    def _closing_result(self, w: dict[str, Any], state: p.ChannelState) -> p.WorkResult:
        result, data = self.engine.result(w, self.journal.turns(w["work_id"], state.turn_count))
        self.engine.upload(w, data, result.evidence_hash)
        return result

    # --- disputes ----------------------------------------------------------------------------------------------------------------
    def answer_disputes(self) -> None:
        for row in self.journal.open_disputes():
            try:
                d = self.chain.dispute(row["dispute_id"])
                if d.status == "None":
                    continue  # an RPC node that is behind, or a reorganisation
                if d.status == "Resolved":
                    self.journal.note_dispute(row["dispute_id"], "closed")
                    continue
                self._answer(row, d)
            except Exception as e:  # noqa: BLE001 - one dispute that cannot be answered must not hold up the others
                log.error("dispute %s: %s: %s", row["dispute_id"], type(e).__name__, without_urls(str(e)))
                self.journal.note_dispute(row["dispute_id"], "open", without_urls(str(e)))

    def _recorded_turns(self, work_id: str) -> tuple[dict[str, Any], list[dict[str, Any]], p.WorkResult]:
        w = self.journal.work(work_id)
        proof = self.chain.proof(work_id)
        if not w or not proof:
            raise ChainError(f"no local record of work {work_id}")
        turns = self.journal.turns(work_id, proof.result.turns)
        if p.transcript_root([t["leaf"] for t in turns]) != proof.result.transcript_root:
            raise ChainError(f"the journal of {work_id} does not match the recorded transcript root")
        return w, turns, proof.result

    def _answer(self, row: dict[str, Any], d) -> None:
        dispute_id = row["dispute_id"]
        # A verdict that rests on this miner's silence falls away when the answer still arrives inside the appeal window.
        silent = d.status == "VerdictPending" and d.verdict == p.FRAUD and self.chain.call("DisputeManager", "progressOf", p.bytes32(dispute_id))[3]
        if d.status not in ("AwaitingResponse", "Bisecting") and not silent:
            return
        w, turns, _ = self._recorded_turns(d.work_id)
        if d.status == "AwaitingResponse" or silent:
            self._serve_evidence(d.work_id)
            leaves = [t["leaf"] for t in turns]
            entry = p.entry_for_turn(d.work_id, turns[d.turn_index], self.me, w["agent"])
            signature = p.sign(p.transcript_leaf_message(self.chain.ctx("DisputeManager"), entry.leaf()), self.chain.key)
            self.chain.send(
                "DisputeManager", "respond", p.bytes32(dispute_id), entry.as_tuple(), [p.bytes32(x) for x in p.merkle_proof(leaves, d.turn_index)],
                p.to_bytes(signature),
            )
            self.journal.note_dispute(dispute_id, "open", "responded")
            return
        if any(self.chain.call("DisputeManager", "progressOf", p.bytes32(dispute_id))[0]):
            return  # the challenger moves next
        mid = d.lo + (d.hi - d.lo) // 2
        self.chain.send("DisputeManager", "bisect", p.bytes32(dispute_id), p.bytes32(p.prefix_root([t["leaf"] for t in turns], mid)))
        self.journal.note_dispute(dispute_id, "open", f"posted the root of the first {mid} turns")

    def _serve_evidence(self, work_id: str) -> None:
        """Makes sure the evidence store still has the bundle; uploads it again when it does not."""
        w, turns, recorded = self._recorded_turns(work_id)
        try:
            if self.engine.http.head(f"{self.s.EVIDENCE_URL}/evidence/{recorded.evidence_hash[2:]}").status_code == 200:
                return
        except httpx.HTTPError:
            pass
        result, data = self.engine.result(w, turns)
        if result.evidence_hash != recorded.evidence_hash:
            raise ChainError(f"the rebuilt evidence of {work_id} has another hash than the one recorded")
        self.engine.put_evidence(work_id, data, result.evidence_hash)

    # --- earnings ------------------------------------------------------------------------------------------------------------------
    def withdraw_earnings(self) -> None:
        now = self.chain.now()
        ready = []
        for w in self.journal.works("settled=1 AND withdrawn=0"):
            _, _, _, held, releasable_at, frozen, withdrawn, refunded = self.chain.call("EarningsVault", "earningOf", p.bytes32(w["work_id"]))
            if withdrawn or refunded:
                self.journal.update_work(w["work_id"], withdrawn=1)
            elif held and not frozen and now > releasable_at:
                ready.append(p.bytes32(w["work_id"]))
        for i in range(0, len(ready), 50):
            self.chain.send("EarningsVault", "withdrawMany", ready[i : i + 50])
        if self.chain.owner:
            self._pay_owner(bool(ready))

    def _pay_owner(self, earned: bool) -> None:
        """The vault pays the account. From there anyone can send it on, and only to the owner. Less than one token waits, so that
        nobody can make this key pay fees by sending crumbs."""
        me = to_checksum_address(self.me)
        waiting = self.chain.call("InferenceToken", "balanceOf", me)
        if waiting >= (1 if earned else 10**18) and not self.chain.call("MinerAccount", "stakeWaiting"):
            self.chain.send("MinerAccount", "payOut")
