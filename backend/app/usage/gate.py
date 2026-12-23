"""The audit worker's claim reservation (TDD §8, "The claim reservation"; W4-11).

`ChapterAuditor` asks the gate for a run's claims after extraction and before
the first claim runs. A run that does not fit is failed whole. As claims
finish, a cache hit gives its unit back, and a failed run gives back the claims
it did not finish, so the counter ends at the claims that called a model. The
units go back to the period the run started in.

The benchmark runners and `python -m app.audit` pass no gate, so limits never
change a measurement.
"""

import uuid

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.db.models import User
from app.usage import counters


class ClaimReservation:
    def __init__(
        self, sessions: async_sessionmaker[AsyncSession], user_id: uuid.UUID, period: str
    ) -> None:
        self.sessions = sessions
        self.user_id = user_id
        self.period = period

    async def give_back(self, claims: int) -> None:
        if claims <= 0:
            return
        async with self.sessions() as db, db.begin():
            await counters.give_back(db, self.user_id, "claims", claims, self.period)


class UsageGate:
    def __init__(self, sessions: async_sessionmaker[AsyncSession]) -> None:
        self.sessions = sessions

    async def reserve(self, user_id: uuid.UUID, claims: int) -> ClaimReservation:
        """Count `claims` against the user's monthly limit. Raises QuotaExceeded."""
        async with self.sessions() as db, db.begin():
            user = await db.get(User, user_id)
            if user is None:
                raise ValueError("the user who started the audit no longer exists")
            plan = await counters.plan_of(db, user)
            period = await counters.take(db, user_id, "claims", claims, plan.claims_per_month)
        return ClaimReservation(self.sessions, user_id, period)
