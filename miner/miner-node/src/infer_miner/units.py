"""Prepaid compute units: finds redemptions of this miner's reservations and sees each of them through to payment.

A holder redeems units and names the commitment of a request, then posts a session with that request. The miner is paid the unit
price only when it proves on-chain which session delivered it. After the deadline anybody can have the price refunded instead.
"""

from __future__ import annotations

import logging
from typing import Any

from . import protocol as p
from .chain import Chain, ChainError, Event, EventReader, Session
from .journal import Journal

log = logging.getLogger("infer.units")

NONE, OPEN, DELIVERED, FAILED, PROVEN = range(5)
STATUS = {OPEN: "open", DELIVERED: "delivered", FAILED: "failed", PROVEN: "proven"}
#: Work for a redemption is submitted at least this long before its deadline, which leaves time to repeat a failed transaction.
MARGIN_SECONDS = 900


def due_by(redemption: dict[str, Any]) -> int:
    """Last moment at which the node plans to submit the work. A short delivery time gets a shorter margin."""
    return redemption["deliver_by"] - min(MARGIN_SECONDS, (redemption["deliver_by"] - redemption["redeemed_at"]) // 4)


class Units:
    def __init__(self, chain: Chain, journal: Journal, start_block: int):
        self.chain, self.journal, self.start_block = chain, journal, start_block
        # Its own cursor: a journal from before this module existed is scanned from the beginning.
        self._events = EventReader(chain, ("ComputeUnits",), start_block)
        self._miners: dict[int, str] = {}

    # --- events --------------------------------------------------------------------------------------------------------
    def scan_events(self) -> None:
        for next_block in self._events.read(int(self.journal.get("next_unit_block") or self.start_block), self._on_event):
            self.journal.put("next_unit_block", str(next_block))

    def _on_event(self, e: Event) -> None:
        if e.name == "UnitsRedeemed" and self._miner_of(e.args["id"]) == self.chain.address:
            self.track(e.args["redemptionId"], e.args["requestCommitment"])

    def _miner_of(self, reservation_id: int) -> str:
        if reservation_id not in self._miners:
            miner = self.chain.call("ComputeUnits", "reservationOf", reservation_id)[0].lower()
            if miner == p.ZERO_ADDRESS:
                raise ChainError("the RPC node does not know a reservation yet that was redeemed")  # the scan runs again
            self._miners[reservation_id] = miner
        return self._miners[reservation_id]

    def track(self, redemption_id: str, commitment: str) -> None:
        reservation_id, holder, units, redeemed_at, deliver_by, state = self._redemption(redemption_id)
        if state == NONE:
            raise ChainError("the RPC node does not know a redemption yet that it reported")
        _, model_hash, flops_per_hour, *_ = self.chain.call("ComputeUnits", "reservationOf", reservation_id)
        self.journal.add_redemption(
            redemption_id=redemption_id, reservation_id=str(reservation_id), holder=holder.lower(), model_hash=p.to_hex(model_hash), commitment=commitment,
            flops=str(units * flops_per_hour), redeemed_at=redeemed_at, deliver_by=deliver_by, status="open",
        )
        if state != OPEN:
            self._record(redemption_id, state)

    def _redemption(self, redemption_id: str) -> tuple:
        return self.chain.call("ComputeUnits", "redemptionOf", p.bytes32(redemption_id))

    # --- sessions ------------------------------------------------------------------------------------------------------
    def waiting_for(self, session_id: str, s: Session, now: int) -> dict[str, Any] | None:
        """The redemption that a requested session would deliver, when there is one without another session and still time."""
        for r in self.journal.redemptions("status='open' AND holder=? AND commitment=? AND (session_id IS NULL OR session_id=?)", s.agent, s.request_commitment, session_id):
            if r["model_hash"] == s.model_hash and int(r["flops"]) <= s.flops and now < due_by(r):
                return r
        return None

    def _delivers(self, r: dict[str, Any], session_id: str, s: Session | None, now: int) -> bool:
        """Whether the contract accepts this session as the delivery, or still can once the session is submitted."""
        if s is None or (s.agent, s.request_commitment, s.model_hash) != (r["holder"], r["commitment"], r["model_hash"]) or s.flops < int(r["flops"]):
            return False
        if s.status == "Requested":
            return now <= min(s.accept_deadline, r["deliver_by"])
        if s.miner != self.chain.address:
            return False
        if s.status == "Accepted":
            return now <= r["deliver_by"]
        if s.status not in ("Submitted", "Settled"):
            return False
        proof = self.chain.proof(session_id)
        return (
            proof is not None and r["redeemed_at"] <= proof.submitted_at <= r["deliver_by"] and proof.result.flops_used >= int(r["flops"])
            and not self.chain.call("ComputeUnits", "workUsed", p.bytes32(session_id))
        )

    def _find_session(self, r: dict[str, Any], now: int) -> str | None:
        """For a session this node took on before it knew of the redemption."""
        served = [w["work_id"] for w in self.journal.works("kind='session' AND agent=? AND commitment=?", r["holder"], r["commitment"])]
        for session_id in dict.fromkeys(served + self.journal.requests_with("accepted")):
            if self.journal.redemption_of(session_id) is None and self._delivers(r, session_id, self.chain.session(session_id), now):
                return session_id
        return None

    # --- delivery and payment ------------------------------------------------------------------------------------------
    def prove_deliveries(self) -> None:
        """Runs on every poll, so a transaction that failed is repeated until the redemption is proven or refunded."""
        self._each("open", self._prove)

    def settle_deliveries(self) -> None:
        self._each("proven", self._settle)

    def _each(self, status: str, fn) -> None:
        rows = self.journal.redemptions("status=?", status)
        if not rows:
            return
        now = self.chain.now()
        failed: ChainError | None = None
        for r in rows:
            try:
                fn(r, now)
            except ChainError as e:
                failed = ChainError(f"redemption {r['redemption_id']}: {e}", e.name)
        if failed:
            raise failed

    def _prove(self, r: dict[str, Any], now: int) -> None:
        rid = r["redemption_id"]
        *_, redeemed_at, deliver_by, state = self._redemption(rid)
        if state == NONE:
            if now > r["deliver_by"] + MARGIN_SECONDS:
                self.journal.update_redemption(rid, status="missed")  # a reorganisation removed it
            return
        if state != OPEN:
            # Also after a restart between sending the proof and writing it down.
            self._record(rid, state)
            return
        if (redeemed_at, deliver_by) != (r["redeemed_at"], r["deliver_by"]):
            self.journal.update_redemption(rid, redeemed_at=redeemed_at, deliver_by=deliver_by)
            r = {**r, "redeemed_at": redeemed_at, "deliver_by": deliver_by}
        session_id = r["session_id"]
        s = self.chain.session(session_id) if session_id else None
        if session_id and s is None:
            return  # an RPC node that is behind
        if session_id and not self._delivers(r, session_id, s, now):
            log.warning("session %s (%s) does not deliver redemption %s", session_id, s.status.lower(), rid)
            session_id = None
        if session_id is None:
            session_id = self._find_session(r, now)
            s = self.chain.session(session_id) if session_id else None
        if session_id != r["session_id"]:
            self.journal.update_redemption(rid, session_id=session_id)
        if s is None:
            if now > deliver_by + MARGIN_SECONDS:
                self.journal.update_redemption(rid, status="missed")
                log.warning("redemption %s was not delivered in time: its price goes back to the holder", rid)
            return
        if s.status in ("Submitted", "Settled"):
            # The contract looks at the time of the work, not of this call: it succeeds even late, unless the refund came first.
            self.chain.send("ComputeUnits", "proveDelivery", p.bytes32(rid), p.bytes32(session_id))
            self._record(rid, PROVEN)
            log.info("proved redemption %s with session %s", rid, session_id)

    def _settle(self, r: dict[str, Any], now: int) -> None:
        rid = r["redemption_id"]
        state = self._redemption(rid)[5]
        if state == NONE:
            return
        if state == PROVEN:
            work = self.chain.call("ComputeUnits", "workOf", p.bytes32(rid))
            if now <= self.chain.call("ProofRegistry", "challengeDeadlineOf", work) or any(self.chain.call("DisputeManager", "activeDisputeOf", work)):
                return
            self.chain.send("ComputeUnits", "settleDelivery", p.bytes32(rid))
            state = self._redemption(rid)[5]
        if state != PROVEN:
            self._record(rid, state)

    def _record(self, redemption_id: str, state: int) -> None:
        fields = {"status": STATUS[state]}
        if state == PROVEN:
            work = p.to_hex(self.chain.call("ComputeUnits", "workOf", p.bytes32(redemption_id)))
            if work != p.ZERO_HASH:
                fields["session_id"] = work
        self.journal.update_redemption(redemption_id, **fields)
        if state in (DELIVERED, FAILED):
            log.info("redemption %s ended: %s", redemption_id, "the miner was paid" if state == DELIVERED else "the price went back to the holder")
