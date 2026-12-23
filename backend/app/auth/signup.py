"""The sign-up policy (TDD §8, "Accounts: status, role and sign-up policy"; W4-11).

`SIGNUP_MODE` decides what a first login (prod) or a registration (dev) makes:

- `open`: an active account;
- `allowlist`: an active account if the email is listed in `SIGNUP_ALLOWLIST`
  (as an address or by its `@domain`), otherwise none;
- `approval`: a pending account, which an admin activates with
  `python -m app.auth.admin activate <email>`.

The policy applies only to new accounts. An existing account is governed by its
status, so taking an address off the allowlist does not lock its user out; an
admin suspends them.
"""

from collections.abc import Iterable
from typing import Literal

from app.db.models import UserStatus

SignupMode = Literal["open", "allowlist", "approval"]


class SignupClosed(Exception):
    """This email may not create an account."""


class SignupPolicy:
    def __init__(self, mode: SignupMode, allowlist: Iterable[str] = ()) -> None:
        self.mode = mode
        entries = [entry.strip().lower() for entry in allowlist if entry.strip()]
        self.domains = frozenset(entry[1:] for entry in entries if entry.startswith("@"))
        self.addresses = frozenset(entry for entry in entries if not entry.startswith("@"))

    def allows(self, email: str) -> bool:
        """Whether `email` (already normalised: trimmed, lower case) is on the allowlist."""
        domain = email.rpartition("@")[2]
        return email in self.addresses or domain in self.domains

    def new_account_status(self, email: str) -> UserStatus:
        """The status a new account for `email` starts with. Raises SignupClosed."""
        if self.mode == "approval":
            return "pending"
        if self.mode == "allowlist" and not self.allows(email):
            raise SignupClosed(email)
        return "active"
