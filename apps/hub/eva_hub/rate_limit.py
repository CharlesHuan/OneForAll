"""Thread-safe sliding windows shared by HTTP and vault operations."""
import threading
import time
from collections import deque


class RateLimiter:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._hits: dict[tuple[str, str], deque[float]] = {}

    def exceeded(self, key: tuple[str, str], max_hits: int, window_sec: float) -> bool:
        now = time.monotonic()
        with self._lock:
            q = self._hits.setdefault(key, deque())
            while q and now - q[0] > window_sec:
                q.popleft()
            if len(q) >= max_hits:
                return True
            q.append(now)
            return False

    def clear(self, key: tuple[str, str]) -> None:
        with self._lock:
            self._hits.pop(key, None)
