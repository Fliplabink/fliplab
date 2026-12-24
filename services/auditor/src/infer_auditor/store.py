"""SQLite record of seen work, audits, disputes and bisection moves."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS works (
  work_id TEXT PRIMARY KEY, miner TEXT NOT NULL, epoch INTEGER NOT NULL, turns INTEGER NOT NULL,
  is_channel INTEGER NOT NULL, block INTEGER NOT NULL, deadline INTEGER NOT NULL, drawn INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS audits (
  work_id TEXT NOT NULL, turn_index INTEGER NOT NULL, seed TEXT NOT NULL, seed_source TEXT NOT NULL, weak INTEGER NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'pending', reason TEXT, detail TEXT, evidence_hash TEXT, tx_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_try REAL NOT NULL DEFAULT 0, deadline INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (work_id, turn_index)
);
CREATE TABLE IF NOT EXISTS epochs (epoch INTEGER PRIMARY KEY, sampled INTEGER NOT NULL DEFAULT 0, works INTEGER, samples INTEGER);
CREATE TABLE IF NOT EXISTS disputes (
  dispute_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, status TEXT NOT NULL, note TEXT, next_try REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS moves (dispute_id TEXT NOT NULL, by_address TEXT NOT NULL, mid INTEGER NOT NULL, commitment TEXT NOT NULL, PRIMARY KEY (dispute_id, by_address, mid));
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
"""


class Store:
    def __init__(self, path: Path | str):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._lock = threading.RLock()
        self._db.executescript(SCHEMA)

    def script(self, sql: str) -> None:
        with self._lock:
            self._db.executescript(sql)

    def settle_points(self, day: int, rows: list[tuple], total: int) -> None:
        """All of a day or nothing."""
        with self._lock:
            self._db.execute("BEGIN")
            try:
                self._db.executemany("INSERT INTO point_days VALUES (?,?,?,?)", rows)
                self._db.execute("INSERT INTO point_settled VALUES (?,?)", (day, total))
                self._db.execute("COMMIT")
            except BaseException:
                self._db.execute("ROLLBACK")
                raise

    def run(self, sql: str, *args: Any) -> int:
        with self._lock:
            return self._db.execute(sql, args).rowcount

    def rows(self, sql: str, *args: Any) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._db.execute(sql, args).fetchall()]

    def get(self, key: str) -> str | None:
        r = self.rows("SELECT v FROM kv WHERE k=?", key)
        return r[0]["v"] if r else None

    def put(self, key: str, value: str) -> None:
        self.run("INSERT OR REPLACE INTO kv VALUES (?,?)", key, value)

    def queue_audit(self, work_id: str, turn_index: int, seed: str, source: str, weak: bool, deadline: int) -> None:
        self.run(
            "INSERT OR IGNORE INTO audits (work_id, turn_index, seed, seed_source, weak, deadline, updated_at) VALUES (?,?,?,?,?,?,?)",
            work_id, turn_index, seed, source, int(weak), deadline, int(time.time()),
        )

    def finish_audit(self, work_id: str, turn_index: int, outcome: str, reason: str, detail: dict[str, Any], evidence_hash: str, tx_hash: str | None) -> None:
        self.run(
            "UPDATE audits SET outcome=?, reason=?, detail=?, evidence_hash=?, tx_hash=?, attempts=attempts+1, updated_at=? WHERE work_id=? AND turn_index=?",
            outcome, reason, json.dumps(detail), evidence_hash, tx_hash, int(time.time()), work_id, turn_index,
        )

    def retry_audit(self, work_id: str, turn_index: int, reason: str, delay: float) -> None:
        self.run(
            "UPDATE audits SET reason=?, attempts=attempts+1, next_try=?, updated_at=? WHERE work_id=? AND turn_index=?",
            reason, time.time() + delay, int(time.time()), work_id, turn_index,
        )

    def note_dispute(self, dispute_id: str, status: str, note: str | None, delay: float = 0) -> None:
        self.run("UPDATE disputes SET status=?, note=?, next_try=?, updated_at=? WHERE dispute_id=?", status, note, time.time() + delay, int(time.time()), dispute_id)
