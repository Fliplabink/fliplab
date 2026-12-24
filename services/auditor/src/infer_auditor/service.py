"""The auditor's loop: follow the chain, draw samples, check turns, report, rule on answered disputes."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

import httpx
from eth_utils import keccak, to_checksum_address
from infer_miner import protocol as p
from infer_miner.chain import Chain, ChainError, Dispute, Event, EventReader, Ticker

from .checker import EvidenceMissing, EvidenceUnreachable, Finding, ModelLibrary, ModelNotReady, check_recorded_turn, fetch_evidence, finding
from .config import Settings
from .minting import Minting
from .points import Points
from .sampling import Sample, Work, select
from .store import Store

log = logging.getLogger("infer.auditor")

WATCHED = ("ProofRegistry", "DisputeManager")
RETRY_SECONDS = (5, 30, 120, 600, 3600)
#: A check that ended the whole process this often is left to a person.
MAX_CRASHES = 3
#: An epoch is drawn only when the index is this far past its end, so that late logs are in.
SETTLE_SECONDS = 60


class NotOnChain(Exception):
    """The RPC node does not have this record, because it is behind or because the block was reorganised away."""


class CheckCrashed(Exception):
    """Earlier checks of this evidence ended the process."""


class Auditor:
    def __init__(self, settings: Settings, chain: Chain, store: Store, library: ModelLibrary, http: httpx.Client | None = None):
        self.s, self.chain, self.store, self.library = settings, chain, store, library
        self.http = http or httpx.Client(timeout=60)
        self._events = EventReader(chain, WATCHED, settings.start_block)
        self._miners = EventReader(chain, ("MinerRegistry",), settings.start_block)
        self.epoch_length = chain.call("AuditPool", "epochLength")
        self.ticker = Ticker("infer-auditor")
        every = self.ticker.every
        every(settings.POLL_SECONDS, "events", self.scan_events)
        if settings.AUDIT_EPOCH_MODE == "commit":
            every(settings.POLL_SECONDS, "epochs", self.run_epochs)
        else:
            every(settings.POLL_SECONDS, "sampling", self.sample_now)
        every(settings.POLL_SECONDS, "audits", self.run_audits)
        every(settings.POLL_SECONDS, "disputes", self.run_disputes)
        self.points = None
        self.points_ticker = Ticker("infer-points")
        if settings.POINTS_START:
            if settings.AUDITOR_RUNTIME != "transformers":
                raise ValueError("The points programme needs AUDITOR_RUNTIME=transformers, which shows the model's first choice of each token")
            start = int(datetime.combine(settings.POINTS_START, datetime.min.time(), timezone.utc).timestamp())
            self.points = Points(start, chain, store, library, settings.start_block)
            self.points_ticker.every(5, "rounds", self.points.run_rounds)
            self.points_ticker.every(60, "miners", self.points.scan)  # also after the last day
            self.points_ticker.every(60, "days", self.points.settle_days)
            if settings.TEST_TOKEN_ADDRESS:
                self.points_ticker.every(60, "minting", Minting(settings.TEST_TOKEN_ADDRESS, chain, self.points).run)
            every(settings.POLL_SECONDS, "point checks", self.points.run_checks)
        every(60, "memory", library.release_idle)  # in the thread that uses the models
        self.fetcher = Ticker("infer-models")
        self.fetcher.every(60, "models", library.fetch_expected)

    # --- role ----------------------------------------------------------------------------------------------------------
    def role(self) -> str:
        """What this key may do on-chain: operator, verifier or none."""
        me = to_checksum_address(self.chain.address)
        if self.chain.call("VerifierRegistry", "operatorVerifier").lower() == self.chain.address:
            return "operator"
        if self.chain.call("VerifierRegistry", "isActiveVerifier", me) or self.chain.call("VerifierRegistry", "keyOwner", me).lower() != p.ZERO_ADDRESS:
            return "verifier"
        return "none"

    def _quorum(self, digest: str, signature: str) -> bool:
        """With an independent verifier set one signature is not enough. The signed finding then stays local."""
        ok, _ = self.chain.call("VerifierRegistry", "checkQuorum", p.bytes32(digest), [p.to_bytes(signature)])
        return ok

    # --- events ---------------------------------------------------------------------------------------------------------
    def scan_events(self) -> None:
        before = int(self.store.get("next_block") or self.s.start_block)
        for next_block in self._events.read(before, self._on_event):
            if next_block > before:
                self.store.put("scanned_time", str(self.chain.block_time(next_block - 1)))
                self.store.put("next_block", str(next_block))
                before = next_block

    def _on_event(self, e: Event) -> None:
        a = e.args
        if e.name == "ProofRecorded":
            at = self.chain.block_time(e.block)
            self.store.run(
                "INSERT INTO works (work_id, miner, epoch, turns, is_channel, block, deadline) VALUES (?,?,?,?,?,?,?)"
                # The same record again means that a reorganisation moved it.
                " ON CONFLICT (work_id) DO UPDATE SET epoch=excluded.epoch, turns=excluded.turns, block=excluded.block, deadline=excluded.deadline",
                a["workId"], a["miner"], at // self.epoch_length, a["turns"], int(a["isChannel"]), e.block, a["challengeDeadline"],
            )
        elif e.name == "DisputeOpened":
            self.store.run("INSERT OR IGNORE INTO disputes (dispute_id, work_id, status, updated_at) VALUES (?,?,'open',?)", a["disputeId"], a["workId"], int(time.time()))
        elif e.name == "BisectionMove":
            self.store.run("INSERT OR REPLACE INTO moves VALUES (?,?,?,?)", a["disputeId"], a["by"], a["mid"], a["commitment"])

    # --- sampling -------------------------------------------------------------------------------------------------------------
    def _value(self, row: dict[str, Any]) -> int:
        if row["is_channel"]:
            return self.chain.call("EarningsVault", "earningOf", p.bytes32(row["work_id"]))[2]
        s = self.chain.session(row["work_id"])
        return s.fee if s else 0

    def _works(self, rows: list[dict[str, Any]]) -> list[Work]:
        return [Work(r["work_id"], self._value(r), r["turns"]) for r in rows]

    def draw_epoch(self, epoch: int) -> tuple[str, bool, list[Sample], int]:
        seed, weak = self.chain.call("AuditPool", "seedOf", epoch)
        if not any(seed):
            raise ValueError(f"epoch {epoch} has no seed yet")
        works = self._works(self.store.rows("SELECT * FROM works WHERE epoch=?", epoch))
        return p.to_hex(seed), weak, select(p.to_hex(seed), self.s.AUDIT_RATE_BPS, works), len(works)

    def _queue(self, samples: list[Sample], seed: str, source: str, weak: bool) -> None:
        for x in samples:
            deadline = self.store.rows("SELECT deadline FROM works WHERE work_id=?", x.work_id)[0]["deadline"]
            self.store.queue_audit(x.work_id, x.turn_index, seed, source, weak, deadline)
            log.info("sampled %s turn %s (%s)", x.work_id, x.turn_index, source)

    def sample_now(self) -> None:
        """Local demo only: seed = hash of the newest block, drawn as soon as work is recorded. A miner could predict
        and influence such a seed, so this mode is refused on every other chain."""
        rows = self.store.rows("SELECT * FROM works WHERE drawn=0")
        if not rows:
            return
        block = self.chain.head()
        seed = self.chain.block_hash(block)
        self._queue(select(seed, self.s.AUDIT_RATE_BPS, self._works(rows)), seed, f"block {block}", True)
        for r in rows:
            self.store.run("UPDATE works SET drawn=1 WHERE work_id=?", r["work_id"])

    def epoch_secret(self, epoch: int) -> bytes:
        """Derived from the key, so a lost disk never makes a reveal impossible. Revealing it tells nothing about the key."""
        message = f"infer/audit-epoch/v1|{self.chain.chain_id}|{self.chain.addresses['AuditPool']}|{epoch}".encode()
        return hmac.new(self.chain.key, message, hashlib.sha256).digest()

    def _miner_seen(self) -> bool:
        """Has any miner ever registered? Before that no work can exist, so no epoch needs a seed. If the first one comes after
        the time to commit, that one epoch is drawn from a later block hash instead and is marked weak."""
        if self.store.get("miner_seen"):
            return True
        found: list[Event] = []
        before = int(self.store.get("next_miner_block") or self.s.start_block)
        for next_block in self._miners.read(before, lambda e: found.append(e) if e.name == "MinerRegistered" else None):
            if found:
                self.store.put("miner_seen", "1")
                return True
            self.store.put("next_miner_block", str(next_block))
        return False

    def run_epochs(self) -> None:
        now, length = self.chain.now(), self.epoch_length
        grace = self.chain.call("AuditPool", "commitGrace")
        reveal_grace = self.chain.call("AuditPool", "revealGrace")
        current = now // length
        self._commit(current, now, length, grace)
        first = int(self.store.get("first_epoch") or current)
        if self.store.get("first_epoch") is None:
            oldest = self.store.rows("SELECT MIN(epoch) AS e FROM works")[0]["e"]
            first = min(current, oldest) if oldest is not None else current
            self.store.put("first_epoch", str(first))
        done = {r["epoch"] for r in self.store.rows("SELECT epoch FROM epochs WHERE sampled=1")}
        for epoch in range(first, current):
            if epoch in done:
                continue
            try:
                self._finish_epoch(epoch, now, length, reveal_grace)
            except ChainError as e:
                log.warning("epoch %s: %s", epoch, e)
            except Exception:  # noqa: BLE001 - one epoch must never stop the later ones
                log.exception("epoch %s failed", epoch)

    def _commit(self, epoch: int, now: int, length: int, grace: int) -> None:
        commitment, anchor_hash, _, _, _, anchor_block, _ = self.chain.call("AuditPool", "epochOf", epoch)
        if not any(commitment):
            if now <= epoch * length + grace and self._miner_seen():
                self.chain.send("AuditPool", "commitEpoch", epoch, keccak(self.epoch_secret(epoch)))
            return
        if not any(anchor_hash) and self.chain.call("AuditPool", "chainBlockNumber") > anchor_block:
            self.chain.send("AuditPool", "anchorEpoch", epoch)

    def _finish_epoch(self, epoch: int, now: int, length: int, reveal_grace: int) -> None:
        end = (epoch + 1) * length
        if int(self.store.get("scanned_time") or 0) < end + SETTLE_SECONDS:
            return  # work of this epoch may still be unread
        commitment, anchor_hash, seed, _, _, anchor_block, _ = self.chain.call("AuditPool", "epochOf", epoch)
        if not any(seed):
            if not self.store.rows("SELECT 1 FROM works WHERE epoch=? LIMIT 1", epoch):
                self.store.run("INSERT OR REPLACE INTO epochs VALUES (?,1,0,0)", epoch)  # nothing to draw from, so no transaction either
                return
            ours = keccak(self.epoch_secret(epoch)) == bytes(commitment)
            if ours and now <= end + reveal_grace:
                if not any(anchor_hash):
                    if self.chain.call("AuditPool", "chainBlockNumber") > anchor_block:
                        self.chain.send("AuditPool", "anchorEpoch", epoch)
                    return
                self.chain.send("AuditPool", "revealEpoch", epoch, self.epoch_secret(epoch))
            elif now > end + reveal_grace:
                if not self.store.rows("SELECT 1 FROM works WHERE epoch=? AND deadline>? LIMIT 1", epoch, now):
                    self.store.run("INSERT OR REPLACE INTO epochs VALUES (?,1,0,0)", epoch)  # nothing left to audit
                    return
                self.chain.send("AuditPool", "fallbackEpoch", epoch)
            else:
                return
        seed_hex, weak, samples, count = self.draw_epoch(epoch)
        self._queue(samples, seed_hex, f"epoch {epoch}", weak)
        self.store.put(f"sample:{epoch}", json.dumps({
            "epoch": epoch, "seed": seed_hex, "weak": weak, "rateBps": self.s.AUDIT_RATE_BPS, "works": count,
            "samples": [{"workId": x.work_id, "turnIndex": x.turn_index} for x in samples],
        }))
        self.store.run("INSERT OR REPLACE INTO epochs VALUES (?,1,?,?)", epoch, count, len(samples))
        log.info("epoch %s: %s of %s works sampled", epoch, len(samples), count)

    # --- audits --------------------------------------------------------------------------------------------------------------
    def _evidence(self, work_id: str, evidence_hash: str) -> bytes:
        return fetch_evidence(self.http, self.s.EVIDENCE_URL, evidence_hash, self.s.MAX_EVIDENCE_BYTES)

    def _proof(self, work_id: str):
        proof = self.chain.proof(work_id)
        if proof is None:
            raise NotOnChain("the RPC node has no record of this work")
        return proof

    @contextmanager
    def _survivable(self, work_id: str) -> Iterator[None]:
        """Counts the check on disk before it starts. If the evidence ends the process, the count is still there after the
        restart, and the check is given up instead of ending the process again."""
        key = f"checking:{work_id}"
        crashes = int(self.store.get(key) or 0)
        if crashes >= MAX_CRASHES:
            raise CheckCrashed(f"The auditor stopped {crashes} times while it checked this evidence")
        self.store.put(key, str(crashes + 1))
        try:
            yield
        finally:
            self.store.run("DELETE FROM kv WHERE k=?", key)

    def _check(self, work_id: str, turn_index: int, proof=None) -> tuple[Finding, Any]:
        """Raises EvidenceMissing or EvidenceUnreachable when there is nothing to check. Any other exception is a failure of
        the auditor and must never become a verdict."""
        proof = proof or self._proof(work_id)
        data = self._evidence(work_id, proof.result.evidence_hash)
        self._attest_available(work_id)
        return check_recorded_turn(data, proof, work_id, self.chain.model_hash_of(work_id), turn_index, self.library), proof

    def _attest_available(self, work_id: str) -> None:
        me = to_checksum_address(self.chain.address)
        if self.role() == "none" or self.chain.call("EvidenceStore", "attestedBy", p.bytes32(work_id), me):
            return
        try:
            self.chain.send("EvidenceStore", "attestAvailable", p.bytes32(work_id))
        except ChainError as e:
            log.info("availability of %s not attested: %s", work_id, e)

    def run_audits(self) -> None:
        rows = self.store.rows("SELECT * FROM audits WHERE outcome='pending' AND next_try<=? ORDER BY updated_at LIMIT 20", time.time())
        if not rows:
            return
        now = self.chain.now()
        for r in rows:
            work_id, turn = r["work_id"], r["turn_index"]
            if now > r["deadline"]:
                self.store.finish_audit(work_id, turn, "inconclusive", r["reason"] or "The challenge window ended before the check", {}, "", None)
                continue
            try:
                with self._survivable(work_id):
                    f, proof = self._check(work_id, turn)
                tx = None
                if f.outcome != "inconclusive":
                    tx = self._report(work_id, turn, f, proof.result.evidence_hash)
            except CheckCrashed as e:
                self.store.finish_audit(work_id, turn, "inconclusive", f"Needs a person: {e}", {}, "", None)
                log.error("audit of %s turn %s given up: %s", work_id, turn, e)
                continue
            except EvidenceMissing as e:
                self._retry(r, str(e))
                if self.s.DISPUTE_MISSING_EVIDENCE and r["attempts"] + 1 >= len(RETRY_SECONDS):
                    self._dispute_missing(work_id, turn)
                continue
            except (EvidenceUnreachable, ModelNotReady, NotOnChain, ChainError) as e:
                log.warning("audit of %s turn %s: %s", work_id, turn, e)
                self._retry(r, str(e))
                continue
            except Exception as e:  # noqa: BLE001 - one work must never stop the audits of all others
                log.exception("audit of %s turn %s failed", work_id, turn)
                self._retry(r, f"The auditor could not finish the check ({type(e).__name__})")
                continue
            self.store.finish_audit(work_id, turn, f.outcome, f.reason, f.detail, proof.result.evidence_hash, tx)
            log.info("audit of %s turn %s: %s (%s)", work_id, turn, f.outcome, f.reason)

    def _retry(self, r: dict[str, Any], reason: str) -> None:
        self.store.retry_audit(r["work_id"], r["turn_index"], reason, RETRY_SECONDS[min(r["attempts"], len(RETRY_SECONDS) - 1)])

    def _dispute_missing(self, work_id: str, turn: int) -> None:
        """Optional: turns an unanswered evidence request into a dispute, which starts the on-chain evidence deadline."""
        if any(self.chain.call("DisputeManager", "activeDisputeOf", p.bytes32(work_id))):
            return
        active = self.chain.call("VerifierRegistry", "isActiveVerifier", to_checksum_address(self.chain.address))
        bond = 0 if active else self.chain.call("DisputeManager", "challengeBond")
        if bond:
            self.chain.ensure_allowance("DisputeManager", bond)
        self.chain.send("DisputeManager", "openDispute", p.bytes32(work_id), turn, p.CLAIMS.index("EvidenceUnavailable"), bond)

    def _report(self, work_id: str, turn: int, f: Finding, evidence_hash: str) -> str | None:
        ok = f.outcome == "pass"
        audit_id = p.audit_dispute_id(work_id, turn)
        if self.chain.call("DisputeManager", "auditReported", p.bytes32(audit_id)):
            return None
        if not ok:
            if self.chain.call("DisputeManager", "fraudProven", p.bytes32(work_id)):
                return None  # the miner has lost its stake over this work already
            # Any other open dispute gives way to a failed audit, so nobody can keep the audit out with a dispute of its own.
            active = p.to_hex(self.chain.call("DisputeManager", "activeDisputeOf", p.bytes32(work_id)))
            if int(active, 16):
                d = self.chain.dispute(active)
                silent = self.chain.call("DisputeManager", "progressOf", p.bytes32(active))[3]
                if d.claim == "FailedAudit" or (d.status == "VerdictPending" and d.verdict == p.FRAUD and not silent):
                    raise ChainError(f"failed: {f.reason}. Dispute {active} already rests on a fraud finding; reported again if it ends without one")
        signature = self._sign_verdict(audit_id, work_id, turn, p.FRIVOLOUS if ok else p.FRAUD, 2, evidence_hash, f.reason)
        if signature is None:
            return None
        return self.chain.send("DisputeManager", "reportAudit", p.bytes32(work_id), turn, ok, p.bytes32(evidence_hash), f.reason, [p.to_bytes(signature)])

    def _sign_verdict(self, dispute_id: str, work_id: str, turn: int, verdict: int, round_: int, evidence_hash: str, reason: str) -> str | None:
        v = p.VerdictData(dispute_id, work_id, turn, verdict, round_, evidence_hash, p.keccak(reason.encode()))
        message = p.verdict_message(self.chain.ctx("DisputeManager"), v)
        signature = p.sign(message, self.chain.key)
        if self._quorum(p.digest(message), signature):
            return signature
        log.warning("one signature does not reach the verifier quorum; %s is kept as a local finding", dispute_id)
        return None

    # --- disputes ------------------------------------------------------------------------------------------------------------------
    def run_disputes(self) -> None:
        rows = self.store.rows("SELECT * FROM disputes WHERE status='open' AND next_try<=?", time.time())
        if not rows:
            return
        now = self.chain.now()
        for r in rows:
            try:
                d = self.chain.dispute(r["dispute_id"])
                if d.status == "None":
                    raise NotOnChain("the RPC node has no record of this dispute")
                if d.status == "Resolved":
                    self.store.note_dispute(r["dispute_id"], "closed", r["note"])
                    continue
                self._advance(r, d, now)
            except (ChainError, EvidenceUnreachable, ModelNotReady, NotOnChain) as e:
                self.store.note_dispute(r["dispute_id"], "open", str(e), delay=15)
                log.warning("dispute %s: %s", r["dispute_id"], e)
            except Exception as e:  # noqa: BLE001 - one dispute must never stop the rulings on all others
                log.exception("dispute %s failed", r["dispute_id"])
                self.store.note_dispute(r["dispute_id"], "open", f"The auditor could not finish the check ({type(e).__name__})", delay=300)

    def _advance(self, r: dict[str, Any], d: Dispute, now: int) -> None:
        did = p.bytes32(r["dispute_id"])
        if d.status == "VerdictPending":
            if now >= d.executable_at:
                self.chain.send("DisputeManager", "execute", did)
            return
        if self._rule_on_missing_evidence(r["dispute_id"], d, now):
            return
        if d.status in ("AwaitingResponse", "Bisecting"):
            if now > d.deadline:
                self.chain.send("DisputeManager", "resolveTimeout", did)
            return
        try:
            with self._survivable(d.work_id):
                f, proof = self._check_dispute(r["dispute_id"], d)
        except CheckCrashed as e:
            self.store.note_dispute(r["dispute_id"], "open", f"needs a person: {e}", delay=3600)
            return
        except EvidenceMissing as e:
            self.store.note_dispute(r["dispute_id"], "open", f"waiting for evidence: {e}", delay=min(30, self.s.POLL_SECONDS * 3))
            return
        if f.outcome == "inconclusive":
            self.store.note_dispute(r["dispute_id"], "open", f"needs a person: {f.reason}", delay=600)
            return
        verdict = p.FRIVOLOUS if f.outcome == "pass" else p.FRAUD
        evidence_hash = proof.result.evidence_hash
        signature = self._sign_verdict(r["dispute_id"], d.work_id, d.turn_index, verdict, 0, evidence_hash, f.reason)
        if signature is None:
            self.store.note_dispute(r["dispute_id"], "open", f"own finding: {f.outcome}; the quorum needs more signatures", delay=600)
            return
        self.chain.send("DisputeManager", "resolve", did, verdict, p.bytes32(evidence_hash), f.reason, [p.to_bytes(signature)])
        self.store.note_dispute(r["dispute_id"], "open", f"verdict posted: {f.reason}")
        log.info("dispute %s: verdict %s (%s)", r["dispute_id"], "fraud" if verdict == p.FRAUD else "frivolous", f.reason)

    def _check_dispute(self, dispute_id: str, d: Dispute) -> tuple[Finding, Any]:
        proof = self._proof(d.work_id)
        moves = self.store.rows("SELECT * FROM moves WHERE dispute_id=?", dispute_id)
        if moves:
            bundle = p.verify_evidence(self._evidence(d.work_id, proof.result.evidence_hash), result=proof.result)
            if bundle.ok:
                for m in moves:
                    if m["commitment"] != p.prefix_root(bundle.leaves, m["mid"]):
                        # The recorded root binds every leaf, so a prefix root is either right or a false statement.
                        by_miner = m["by_address"] == d.miner
                        who = "miner" if by_miner else "challenger"
                        return finding("fail" if by_miner else "pass", f"The {who} posted a false root for the first {m['mid']} turns"), proof
        f, proof = self._check(d.work_id, d.turn_index, proof)
        if f.outcome == "pass" and d.claim == "BadTranscript" and not proof.co_signed:
            return finding("inconclusive", "The model run checks out, but the buyer never signed this transcript and disputes its content"), proof
        return f, proof

    def _rule_on_missing_evidence(self, dispute_id: str, d: Dispute, now: int) -> bool:
        """After the evidence deadline: states on-chain that the bundle was not served. True when it acted."""
        work = p.bytes32(d.work_id)
        if not self.chain.call("EvidenceStore", "isUnavailable", work):
            deadline = self.chain.call("EvidenceStore", "deadlineOf", work)
            if not deadline or now <= deadline:
                return False
            try:
                self._evidence(d.work_id, self._proof(d.work_id).result.evidence_hash)
                return False
            except EvidenceMissing:
                pass
            message = p.unavailable_message(self.chain.ctx("EvidenceStore"), d.work_id, deadline)
            signature = p.sign(message, self.chain.key)
            if not self._quorum(p.digest(message), signature):
                return False
            self.chain.send("EvidenceStore", "attestUnavailable", work, [p.to_bytes(signature)])
        self.chain.send("DisputeManager", "resolveUnavailable", p.bytes32(dispute_id))
        return True

