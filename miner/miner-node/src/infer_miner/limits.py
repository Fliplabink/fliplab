"""Request limit per client address, kept in memory."""

from __future__ import annotations

import threading
import time
from typing import Callable

MAX_CLIENTS = 10_000


class RateLimiter:
    """At most `per_minute` requests of one client in each fixed minute."""

    def __init__(self, per_minute: int, clock: Callable[[], float] = time.monotonic):
        self._max, self._clock = per_minute, clock
        self._lock = threading.Lock()
        self._window = -1
        self._counts: dict[str, int] = {}

    def allow(self, client: str) -> bool:
        window = int(self._clock() // 60)
        with self._lock:
            if window != self._window:
                self._window, self._counts = window, {}
            # Past the bound on remembered clients all new ones share one count, so memory stays limited.
            key = client if client in self._counts or len(self._counts) < MAX_CLIENTS else ""
            self._counts[key] = self._counts.get(key, 0) + 1
            return self._counts[key] <= self._max
