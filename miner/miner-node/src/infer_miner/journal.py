"""SQLite journal. Every turn, signature and state is on disk before the node answers, so a restart loses nothing."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

SCHEMA = """
CREATE TABLE IF NOT EXISTS works (
  work_id TEXT PRIMARY KEY, kind TEXT NOT NULL, model_id TEXT NOT NULL, model_hash TEXT NOT NULL,
  agent TEXT NOT NULL, signer TEXT NOT NULL, price_in TEXT NOT NULL, price_out TEXT NOT NULL,
  deposit TEXT NOT NULL, expiry INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
  commitment TEXT, submit_by INTEGER, submit_at REAL, agent_sig TEXT,
  state TEXT, state_sig TEXT, close_result TEXT, close_sig TEXT,
  uploaded TEXT, tx_hash TEXT, settled INTEGER NOT NULL DEFAULT 0, withdrawn INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS turns (
  work_id TEXT NOT NULL REFERENCES works(work_id), turn_index INTEGER NOT NULL,
  request TEXT NOT NULL, response TEXT NOT NULL, prompt_tokens TEXT NOT NULL, fingerprints BLOB NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cumulative TEXT NOT NULL,
  leaf TEXT NOT NULL, fingerprint_hash TEXT NOT NULL, completion TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (work_id, turn_index)
);
CREATE TABLE IF NOT EXISTS nonces (work_id TEXT NOT NULL, nonce TEXT NOT NULL, used_at INTEGER NOT NULL, PRIMARY KEY (work_id, nonce));
CREATE TABLE IF NOT EXISTS disputes (dispute_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, status TEXT NOT NULL, note TEXT);
CREATE TABLE IF NOT EXISTS seen_requests (session_id TEXT PRIMARY KEY, outcome TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS refused_requests (session_id TEXT PRIMARY KEY, agent TEXT NOT NULL, commitment TEXT NOT NULL, accept_deadline INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS redemptions (
  redemption_id TEXT PRIMARY KEY, reservation_id TEXT NOT NULL, holder TEXT NOT NULL, model_hash TEXT NOT NULL, commitment TEXT NOT NULL,
  flops TEXT NOT NULL, redeemed_at INTEGER NOT NULL, deliver_by INTEGER NOT NULL, status TEXT NOT NULL, session_id TEXT
);
-- Channels that somebody opened with this miner and that may still be unused.
CREATE TABLE IF NOT EXISTS opened_channels (work_id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
"""


class Journal:
    def __init__(self, path: Path | str):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=FULL")
        self._db.execute("PRAGMA foreign_keys=ON")
        self._lock = threading.RLock()
        self._db.executescript(SCHEMA)

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                yield self._db
            except BaseException:
                self._db.execute("ROLLBACK")
                raise
            self._db.execute("COMMIT")

    def _rows(self, sql: str, *args: Any) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._db.execute(sql, args).fetchall()]

    def _one(self, sql: str, *args: Any) -> dict[str, Any] | None:
        rows = self._rows(sql, *args)
        return rows[0] if rows else None

    # --- works ---------------------------------------------------------------------------------------------------------
    def work(self, work_id: str) -> dict[str, Any] | None:
        return self._one("SELECT * FROM works WHERE work_id=?", work_id)

    def works(self, where: str = "1", *args: Any) -> list[dict[str, Any]]:
        return self._rows(f"SELECT * FROM works WHERE {where} ORDER BY created_at", *args)

    def add_work(self, **fields: Any) -> dict[str, Any]:
        fields.setdefault("created_at", int(time.time()))
        with self.transaction() as db:
            db.execute(f"INSERT OR IGNORE INTO works ({','.join(fields)}) VALUES ({','.join('?' * len(fields))})", tuple(fields.values()))
        return self.work(fields["work_id"])

    def update_work(self, work_id: str, **fields: Any) -> None:
        with self.transaction() as db:
            db.execute(f"UPDATE works SET {','.join(f'{k}=?' for k in fields)} WHERE work_id=?", (*fields.values(), work_id))

    # --- turns ---------------------------------------------------------------------------------------------------------
    def turns(self, work_id: str, limit: int | None = None) -> list[dict[str, Any]]:
        rows = self._rows("SELECT * FROM turns WHERE work_id=? ORDER BY turn_index LIMIT ?", work_id, -1 if limit is None else limit)
        return [
            {
                "turnIndex": r["turn_index"], "request": json.loads(r["request"]), "response": json.loads(r["response"]),
                "promptTokens": json.loads(r["prompt_tokens"]), "fingerprints": r["fingerprints"], "inputTokens": r["input_tokens"],
                "outputTokens": r["output_tokens"], "cumulativeAmount": int(r["cumulative"]), "leaf": r["leaf"], "fingerprintHash": r["fingerprint_hash"],
                "completion": json.loads(r["completion"]),
            }
            for r in rows
        ]

    def turn_count(self, work_id: str) -> int:
        return self._one("SELECT COUNT(*) AS n FROM turns WHERE work_id=?", work_id)["n"]

    def add_turn(self, work_id: str, turn: dict[str, Any], work_fields: dict[str, Any]) -> None:
        with self.transaction() as db:
            db.execute(
                "INSERT INTO turns VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    work_id, turn["turnIndex"], json.dumps(turn["request"]), json.dumps(turn["response"]), json.dumps(turn["promptTokens"]),
                    turn["fingerprints"], turn["inputTokens"], turn["outputTokens"], str(turn["cumulativeAmount"]), turn["leaf"],
                    turn["fingerprintHash"], json.dumps(turn["completion"]), int(time.time()),
                ),
            )
            if work_fields:
                db.execute(f"UPDATE works SET {','.join(f'{k}=?' for k in work_fields)} WHERE work_id=?", (*work_fields.values(), work_id))

    # --- replay protection -----------------------------------------------------------------------------------------------
    def use_nonce(self, work_id: str, nonce: int) -> bool:
        """False when this nonce was already used for this work."""
        with self.transaction() as db:
            return db.execute("INSERT OR IGNORE INTO nonces VALUES (?,?,?)", (work_id, str(nonce), int(time.time()))).rowcount == 1

    # --- disputes, requests, cursors ------------------------------------------------------------------------------------
    def track_dispute(self, dispute_id: str, work_id: str) -> None:
        with self.transaction() as db:
            db.execute("INSERT OR IGNORE INTO disputes VALUES (?,?,'open',NULL)", (dispute_id, work_id))

    def track_channel(self, work_id: str) -> None:
        with self.transaction() as db:
            db.execute("INSERT OR IGNORE INTO opened_channels VALUES (?)", (work_id,))

    def opened_channels(self) -> list[str]:
        return [r["work_id"] for r in self._rows("SELECT work_id FROM opened_channels")]

    def drop_channel(self, work_id: str) -> None:
        with self.transaction() as db:
            db.execute("DELETE FROM opened_channels WHERE work_id=?", (work_id,))

    def open_disputes(self) -> list[dict[str, Any]]:
        return self._rows("SELECT * FROM disputes WHERE status='open'")

    def note_dispute(self, dispute_id: str, status: str, note: str | None = None) -> None:
        with self.transaction() as db:
            db.execute("UPDATE disputes SET status=?, note=COALESCE(?, note) WHERE dispute_id=?", (status, note, dispute_id))

    def request_outcome(self, session_id: str) -> str | None:
        r = self._one("SELECT outcome FROM seen_requests WHERE session_id=?", session_id)
        return r["outcome"] if r else None

    def requests_with(self, outcome: str) -> list[str]:
        return [r["session_id"] for r in self._rows("SELECT session_id FROM seen_requests WHERE outcome=?", outcome)]

    def set_request_outcome(self, session_id: str, outcome: str) -> None:
        with self.transaction() as db:
            db.execute("INSERT OR REPLACE INTO seen_requests VALUES (?,?)", (session_id, outcome))

    def note_refusal(self, session_id: str, agent: str, commitment: str, accept_deadline: int, now: int) -> None:
        """Kept while the request can still be accepted, in case its holder redeems units for it later."""
        with self.transaction() as db:
            db.execute("DELETE FROM refused_requests WHERE accept_deadline<?", (now,))
            db.execute("INSERT OR REPLACE INTO refused_requests VALUES (?,?,?,?)", (session_id, agent, commitment, accept_deadline))

    def drop_refusal(self, session_id: str) -> None:
        with self.transaction() as db:
            db.execute("DELETE FROM refused_requests WHERE session_id=?", (session_id,))

    def requests_to_reconsider(self) -> list[str]:
        """Refused requests for which units were redeemed since, and requests whose acceptance an interruption left open."""
        rows = self._rows(
            "SELECT DISTINCT q.session_id FROM refused_requests q JOIN redemptions r ON r.holder=q.agent AND r.commitment=q.commitment "
            "WHERE r.status='open' AND r.session_id IS NULL "
            "UNION SELECT session_id FROM redemptions WHERE status='open' AND session_id IS NOT NULL AND session_id NOT IN (SELECT session_id FROM seen_requests)"
        )
        return [r["session_id"] for r in rows]

    # --- redeemed compute units -------------------------------------------------------------------------------------------
    def add_redemption(self, **fields: Any) -> None:
        with self.transaction() as db:
            db.execute(f"INSERT OR IGNORE INTO redemptions ({','.join(fields)}) VALUES ({','.join('?' * len(fields))})", tuple(fields.values()))

    def update_redemption(self, redemption_id: str, **fields: Any) -> None:
        with self.transaction() as db:
            db.execute(f"UPDATE redemptions SET {','.join(f'{k}=?' for k in fields)} WHERE redemption_id=?", (*fields.values(), redemption_id))

    def redemptions(self, where: str = "1", *args: Any) -> list[dict[str, Any]]:
        return self._rows(f"SELECT * FROM redemptions WHERE {where} ORDER BY deliver_by, redemption_id", *args)

    def redemption_of(self, session_id: str) -> dict[str, Any] | None:
        """The redemption that this session delivers."""
        return self._one("SELECT * FROM redemptions WHERE session_id=?", session_id)

    def get(self, key: str) -> str | None:
        r = self._one("SELECT v FROM kv WHERE k=?", key)
        return r["v"] if r else None

    def put(self, key: str, value: str) -> None:
        with self.transaction() as db:
            db.execute("INSERT OR REPLACE INTO kv VALUES (?,?)", (key, value))

    def close(self) -> None:
        with self._lock:
            self._db.close()
