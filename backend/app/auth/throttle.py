"""Failed password logins per email address (TDD §8, "Login throttling").

After `max_failures` wrong passwords for one email address within `window`,
`POST /auth/dev/login` answers `429 too_many_attempts` for that address until
the oldest of those failures leaves the window. A successful login clears the
address's failures. An unknown address is counted like a known one, so the
answer tells nothing about which addresses have accounts.

The record lives in the API process. Compose runs one API process, so the
limit holds for the whole site; a restart clears it. It is keyed by email
address, not by client address, because behind a proxy that hides clients
(rootless Podman's port forwarding, for one) every client would share one
limit. At most `max_addresses` addresses are kept, the least recently failed
dropped first, so a flood of made-up addresses cannot grow the record.

Google login (`AUTH_MODE=prod`) has no password, so it is not throttled here.
"""

import math
import time
from collections import OrderedDict, deque
from collections.abc import Callable

MAX_FAILURES = 5
WINDOW_SECONDS = 15 * 60
MAX_ADDRESSES = 10_000


class LoginThrottle:
    def __init__(
        self,
        max_failures: int = MAX_FAILURES,
        window_seconds: float = WINDOW_SECONDS,
        max_addresses: int = MAX_ADDRESSES,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.max_failures = max_failures
        self.window = window_seconds
        self.max_addresses = max_addresses
        self.clock = clock
        self._failures: OrderedDict[str, deque[float]] = OrderedDict()

    def retry_after(self, email: str) -> int | None:
        """Seconds until `email` may try again, or None if it may now."""
        failures = self._recent(email.lower())
        if failures is None or len(failures) < self.max_failures:
            return None
        return max(1, math.ceil(failures[-self.max_failures] + self.window - self.clock()))

    def failed(self, email: str) -> None:
        key = email.lower()
        failures = self._recent(key) or deque()
        failures.append(self.clock())
        while len(failures) > self.max_failures:
            failures.popleft()
        self._failures[key] = failures
        self._failures.move_to_end(key)
        while len(self._failures) > self.max_addresses:
            self._failures.popitem(last=False)

    def succeeded(self, email: str) -> None:
        self._failures.pop(email.lower(), None)

    def _recent(self, key: str) -> deque[float] | None:
        failures = self._failures.get(key)
        if failures is None:
            return None
        cutoff = self.clock() - self.window
        while failures and failures[0] <= cutoff:
            failures.popleft()
        if not failures:
            del self._failures[key]
            return None
        return failures
