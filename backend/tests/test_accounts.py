"""Account status, role and the sign-up policy (TDD §8, "Accounts"; W4-11):
who gets an account, what an inactive account may do, and the admin command.
Tests that touch accounts use a real PostgreSQL."""

import logging
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta

import pytest
from app.auth import accounts
from app.auth.admin import main as admin_main
from app.auth.admin import run as admin_run
from app.auth.google import GoogleLoginFailed, GoogleStrategy
from app.auth.signup import SignupClosed, SignupPolicy
from app.db.models import AuditRun, Project, RefreshToken, User
from app.db.repositories import AuditRunRepository, UserRepository
from app.factory import create_app
from app.settings import Settings
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

pytestmark = pytest.mark.usefixtures("clean_env")

SECRET = "s" * 40
PROD = {
    "auth_mode": "prod",
    "jwt_secret_key": SECRET,
    "google_client_id": "client-id",
    "google_client_secret": "client-secret",
    "google_redirect_uri": "http://localhost:8000/api/v1/auth/google/callback",
}
UNREACHABLE_DB = "postgresql+asyncpg://citeguard:x@127.0.0.1:1/citeguard"
GOOGLE = {"sub": "g-1", "email": "grace@uni.example", "email_verified": True, "name": "Grace"}


def url_of(database: URL) -> str:
    return database.render_as_string(hide_password=False)


def dev_client(database: URL, **settings: object) -> TestClient:
    return TestClient(
        create_app(Settings(database_url=url_of(database), jwt_secret_key=SECRET, **settings))  # type: ignore[arg-type]
    )


def register(client: TestClient, email: str) -> object:
    return client.post(
        "/api/v1/auth/dev/register", json={"email": email, "password": "correct horse"}
    )


async def add_user(db: AsyncSession, email: str, **values: str) -> User:
    return await UserRepository(db).add(
        User(email=email, auth_provider="dev_local", password_hash="x", **values)
    )


# --- the policy itself ---------------------------------------------------------


def test_open_signup_makes_active_accounts() -> None:
    assert SignupPolicy("open").new_account_status("anyone@example.org") == "active"


def test_approval_makes_pending_accounts() -> None:
    assert SignupPolicy("approval").new_account_status("anyone@example.org") == "pending"


def test_the_allowlist_matches_addresses_and_domains() -> None:
    policy = SignupPolicy("allowlist", ["Ada@Example.org", "@uni.example", " "])
    assert policy.new_account_status("ada@example.org") == "active"
    assert policy.new_account_status("grace@uni.example") == "active"
    for refused in ("eve@example.org", "eve@sub.uni.example", "eve@uni.example.evil"):
        with pytest.raises(SignupClosed):
            policy.new_account_status(refused)


# --- dev registration and the status checks --------------------------------------


@pytest.fixture
def approval(migrated_database: URL) -> Iterator[TestClient]:
    with dev_client(migrated_database, signup_mode="approval") as client:
        yield client


def test_a_pending_account_sees_its_status_and_nothing_else(approval: TestClient) -> None:
    response = register(approval, "ada@example.org")
    assert response.status_code == 201  # type: ignore[attr-defined]
    assert response.json()["status"] == "pending"  # type: ignore[attr-defined]

    me = approval.get("/api/v1/auth/me")
    assert me.status_code == 200
    assert (me.json()["status"], me.json()["role"]) == ("pending", "user")

    projects = approval.get("/api/v1/projects")
    assert projects.status_code == 403
    assert projects.json()["code"] == "account_pending"
    assert approval.post("/api/v1/projects", json={"title": "T"}).status_code == 403

    # Logging out needs no active account.
    assert approval.post("/api/v1/auth/logout").status_code == 204


def test_an_unlisted_email_cannot_register(migrated_database: URL) -> None:
    with dev_client(
        migrated_database, signup_mode="allowlist", signup_allowlist=["@uni.example"]
    ) as client:
        refused = register(client, "eve@example.org")
        assert refused.status_code == 403  # type: ignore[attr-defined]
        assert refused.json()["code"] == "signup_closed"  # type: ignore[attr-defined]
        assert "access_token" not in client.cookies

        listed = register(client, "ada@uni.example")
        assert listed.status_code == 201  # type: ignore[attr-defined]
        assert listed.json()["status"] == "active"  # type: ignore[attr-defined]
        assert client.get("/api/v1/projects").status_code == 200


async def test_a_suspended_account_is_refused(
    migrated_database: URL, sessions: async_sessionmaker[AsyncSession]
) -> None:
    with dev_client(migrated_database) as client:
        assert register(client, "ada@example.org").status_code == 201  # type: ignore[attr-defined]
        assert client.get("/api/v1/projects").status_code == 200
        async with sessions() as db:
            await accounts.suspend(db, await accounts.find(db, "ada@example.org"))
            await db.commit()

        refused = client.get("/api/v1/projects")
        assert refused.status_code == 403
        assert refused.json()["code"] == "account_suspended"
        assert client.get("/api/v1/auth/me").json()["status"] == "suspended"
        # The refresh token was revoked, so the session cannot be renewed.
        assert client.post("/api/v1/auth/refresh").status_code == 401


# --- Google first login ------------------------------------------------------------


async def test_google_signup_follows_the_policy(
    sessions: async_sessionmaker[AsyncSession],
) -> None:
    def strategy(**settings: object) -> GoogleStrategy:
        return GoogleStrategy(
            Settings(database_url=UNREACHABLE_DB, **PROD, **settings),  # type: ignore[arg-type]
            SECRET,
        )

    async with sessions() as db:
        # Prod mode's default is approval.
        pending = await strategy().provision(db, GOOGLE)
        assert pending.status == "pending"

        allowlist = strategy(signup_mode="allowlist", signup_allowlist=["@uni.example"])
        with pytest.raises(GoogleLoginFailed) as closed:
            await allowlist.provision(db, {**GOOGLE, "sub": "g-2", "email": "eve@example.org"})
        assert closed.value.code == "signup_closed"
        assert await UserRepository(db).get_by_external_sub("g-2") is None

        listed = await allowlist.provision(db, {**GOOGLE, "sub": "g-3", "email": "ada@uni.example"})
        assert listed.status == "active"

        # The policy applies to new accounts only: an existing one logs in.
        narrowed = strategy(signup_mode="allowlist", signup_allowlist=["@other.example"])
        assert (await narrowed.provision(db, GOOGLE)).id == pending.id


def test_a_refused_google_login_goes_to_the_login_page() -> None:
    strategy = GoogleStrategy(Settings(database_url=UNREACHABLE_DB, **PROD), SECRET)  # type: ignore[arg-type]
    response = strategy.fail("signup_closed")
    assert response.headers["location"] == "http://localhost:5173/login?error=signup_closed"


def test_an_open_production_signup_is_logged(caplog: pytest.LogCaptureFixture) -> None:
    settings = Settings(
        environment="production",
        database_url="postgresql+asyncpg://citeguard:secret@db.internal:5432/citeguard",
        rabbitmq_url="amqp://citeguard:secret@mq.internal:5672/",
        neo4j_password="neo4j-secret",  # type: ignore[arg-type]
        cors_origins=["https://citeguard.example"],
        signup_mode="open",
        **PROD,  # type: ignore[arg-type]
    )
    with caplog.at_level(logging.WARNING, logger="app.factory"):
        create_app(settings)
    assert "SIGNUP_MODE=open in production" in caplog.text


# --- account changes ------------------------------------------------------------


async def test_suspending_ends_sessions_and_fails_queued_audits(
    sessions: async_sessionmaker[AsyncSession],
) -> None:
    async with sessions() as db:
        user = await add_user(db, "ada@example.org")
        tomorrow = datetime.now(UTC) + timedelta(days=1)
        db.add(RefreshToken(user_id=user.id, token_hash="h", expires_at=tomorrow))
        project = Project(owner_id=user.id, title="T", lightrag_workspace="p" + uuid.uuid4().hex)
        db.add(project)
        await db.flush()
        queued = AuditRun(project_id=project.id, triggered_by=user.id, file_path="a.tex")
        running = AuditRun(
            project_id=project.id, triggered_by=user.id, file_path="b.tex", status="RUNNING"
        )
        db.add_all([queued, running])
        await db.commit()

        assert await accounts.suspend(db, user) == 1
        await db.commit()

    async with sessions() as db:
        runs = AuditRunRepository(db)
        failed = await runs.get(queued.id)
        assert failed is not None and failed.status == "FAILED"
        assert failed.metrics_summary == {"stage": "suspended", "error": accounts.SUSPENDED_ERROR}
        still = await runs.get(running.id)
        assert still is not None and still.status == "RUNNING"
        token = await db.scalar(select(RefreshToken).where(RefreshToken.user_id == user.id))
        assert token is not None and token.revoked_at is not None


async def test_the_last_admin_stays(sessions: async_sessionmaker[AsyncSession]) -> None:
    async with sessions() as db:
        ada = await add_user(db, "ada@example.org")
        grace = await add_user(db, "grace@example.org", status="pending")
        await accounts.set_role(db, ada, "admin")

        with pytest.raises(accounts.LastAdmin):
            await accounts.set_role(db, ada, "user")
        with pytest.raises(accounts.LastAdmin):
            await accounts.suspend(db, ada)

        # A pending account is activated before it is promoted.
        with pytest.raises(accounts.AccountError, match="activate the account first"):
            await accounts.set_role(db, grace, "admin")
        await accounts.activate(db, grace)
        await accounts.set_role(db, grace, "admin")

        # With a second admin, the first may go.
        await accounts.set_role(db, ada, "user")
        assert (ada.role, grace.role) == ("user", "admin")


async def test_the_admin_commands(
    migrated_database: URL, sessions: async_sessionmaker[AsyncSession]
) -> None:
    database = url_of(migrated_database)
    async with sessions() as db:
        await add_user(db, "ada@example.org", status="pending")
        await db.commit()

    assert "ada@example.org\tpending\tuser" in await admin_run(database, "list", None, "pending")
    assert await admin_run(database, "list", None, "suspended") == "No accounts."
    assert await admin_run(database, "activate", "Ada@Example.org", None) == (
        "ada@example.org is active."
    )
    with pytest.raises(accounts.UnknownUser):
        await admin_run(database, "activate", "nobody@example.org", None)


def test_the_admin_command_line(
    migrated_database: URL, clean_env: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    with dev_client(migrated_database) as client:
        assert register(client, "ada@example.org").status_code == 201  # type: ignore[attr-defined]
    clean_env.setenv("DATABASE_URL", url_of(migrated_database))

    admin_main(["promote", "ada@example.org"])
    assert capsys.readouterr().out == "ada@example.org is an admin.\n"

    # A refused change exits with status 1 and says why.
    with pytest.raises(SystemExit) as refused:
        admin_main(["demote", "ada@example.org"])
    assert refused.value.code == 1
    assert "last active admin" in capsys.readouterr().err
