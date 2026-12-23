"""Plans, usage counters and the limit checks (TDD §8, "User Management and
Usage Limits"; W4-11): the counters on real PostgreSQL, each limited route, the
caller's usage and the admin commands for plans. The worker's claim reservation
is tested in test_audit_worker.py."""

import asyncio
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from app.api import discovery
from app.auth.accounts import AccountError
from app.auth.admin import main as admin_main
from app.auth.admin import run as admin_run
from app.db.models import Paper, User
from app.factory import create_app
from app.papers.discovery import LookupRequest, LookupResult, McpServer
from app.settings import Settings
from app.usage import counters
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import func, select
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

pytestmark = pytest.mark.usefixtures("clean_env")

Sessions = async_sessionmaker[AsyncSession]
SECRET = "s" * 40
PDF = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"
UNREACHABLE_MQ = "amqp://citeguard:x@127.0.0.1:1/"


def url_of(database: URL) -> str:
    return database.render_as_string(hide_password=False)


def build(database: URL, tmp_path: Path, rabbitmq_url: str = UNREACHABLE_MQ) -> TestClient:
    return TestClient(
        create_app(
            Settings(
                database_url=url_of(database),
                rabbitmq_url=rabbitmq_url,
                paper_storage_dir=tmp_path / "papers",
                jwt_secret_key=SecretStr(SECRET),
                academic_mcp_url="http://academic/mcp",
                academic_mcp_token=SecretStr("t"),
            )
        )
    )


def register(api: TestClient, email: str = "ada@example.org") -> None:
    api.cookies.clear()
    response = api.post(
        "/api/v1/auth/dev/register", json={"email": email, "password": "correct horse"}
    )
    assert response.status_code == 201, response.text


def new_project(api: TestClient) -> str:
    response = api.post("/api/v1/projects", json={"title": "Thesis"})
    assert response.status_code == 201, response.text
    project_id: str = response.json()["id"]
    return project_id


def set_plan(database: URL, name: str = "standard", **limits: int | None) -> str:
    concurrent = limits.pop("concurrent_audits", None)
    return asyncio.run(
        admin_run(url_of(database), "plan", None, None, name, dict(limits), concurrent)
    )


def upload(api: TestClient, project_id: str, cite_key: str) -> Any:
    return api.post(
        f"/api/v1/projects/{project_id}/papers",
        files={"file": ("paper.pdf", PDF, "application/pdf")},
        data={"cite_key": cite_key},
    )


def assert_quota(response: Any, metric: str, limit: int, used: int) -> None:
    assert response.status_code == 429, response.text
    problem = response.json()
    assert problem["code"] == "quota_exceeded"
    assert (problem["metric"], problem["limit"], problem["used"]) == (metric, limit, used)
    resets_at = datetime.fromisoformat(problem["resets_at"])
    assert resets_at > datetime.now(UTC)
    assert 0 < int(response.headers["Retry-After"]) <= 32 * 24 * 3600


# --- periods ---------------------------------------------------------------------------


def test_periods_and_their_ends() -> None:
    december = datetime(2026, 12, 31, 23, 59, tzinfo=UTC)
    assert counters.period_of("claims", december) == "2026-12"
    assert counters.period_of("lookups", december) == "2026-12-31"
    assert counters.resets_at("papers", december) == datetime(2027, 1, 1, tzinfo=UTC)
    assert counters.resets_at("lookups", december) == datetime(2027, 1, 1, tzinfo=UTC)
    june = datetime(2026, 6, 15, 8, tzinfo=UTC)
    assert counters.resets_at("claims", june) == datetime(2026, 7, 1, tzinfo=UTC)
    assert counters.resets_at("lookups", june) == datetime(2026, 6, 16, tzinfo=UTC)


def test_the_quota_message_says_what_ran_out_and_when() -> None:
    reset = datetime(2027, 1, 1, tzinfo=UTC)
    assert str(counters.QuotaExceeded("claims", 500, 500, 1, reset)) == (
        "You have used 500 of your 500 claims audited this month. "
        "The limit resets on 2027-01-01 (UTC)."
    )
    assert str(counters.QuotaExceeded("lookups", 10, 7, 5, reset)) == (
        "This needs 5, and 3 of your 10 paper lookups today are left. "
        "The limit resets on 2027-01-01 (UTC)."
    )


# --- the counters ------------------------------------------------------------------------


async def new_user(sessions: Sessions) -> uuid.UUID:
    async with sessions() as db, db.begin():
        user = User(email=f"{uuid.uuid4().hex}@example.org", auth_provider="dev_local")
        db.add(user)
        await db.flush()
        return user.id


async def test_two_requests_for_the_last_unit_get_one(sessions: Sessions) -> None:
    user = await new_user(sessions)
    async with sessions() as db, db.begin():
        await counters.take(db, user, "papers", 2, limit=3)
    started = asyncio.Event()

    async def take_one(pause: float) -> str:
        async with sessions() as db, db.begin():
            try:
                await counters.take(db, user, "papers", 1, limit=3)
            except counters.QuotaExceeded:
                return "refused"
            started.set()
            await asyncio.sleep(pause)  # holds the row's lock
            return "taken"

    async def second() -> str:
        await started.wait()
        return await take_one(0)

    assert sorted(await asyncio.gather(take_one(0.3), second())) == ["refused", "taken"]
    async with sessions() as db:
        assert await counters.used(db, user, "papers") == 3


async def test_a_new_period_starts_at_zero_and_units_come_back(sessions: Sessions) -> None:
    user = await new_user(sessions)
    january = datetime(2027, 1, 31, 12, tzinfo=UTC)
    february = datetime(2027, 2, 1, 0, 1, tzinfo=UTC)
    async with sessions() as db, db.begin():
        period = await counters.take(db, user, "claims", 5, limit=5, now=january)
        with pytest.raises(counters.QuotaExceeded):
            await counters.take(db, user, "claims", 1, limit=5, now=january)
        assert await counters.take(db, user, "claims", 5, limit=5, now=february) == "2027-02"
        await counters.give_back(db, user, "claims", 2, period)
        await counters.give_back(db, user, "claims", 9, "2027-02")
    async with sessions() as db:
        assert await counters.used(db, user, "claims", january) == 3
        assert await counters.used(db, user, "claims", february) == 0, "never below zero"


async def test_no_limit_counts_without_refusing(sessions: Sessions) -> None:
    user = await new_user(sessions)
    async with sessions() as db, db.begin():
        await counters.take(db, user, "lookups", 10_000, limit=None)
    async with sessions() as db:
        assert await counters.used(db, user, "lookups") == 10_000


# --- the caller's usage and the API's checks --------------------------------------------


@pytest.fixture
def api(migrated_database: URL, tmp_path: Path) -> Iterator[TestClient]:
    with build(migrated_database, tmp_path) as client:
        register(client)
        yield client


def test_usage_shows_the_plan_and_what_is_left(api: TestClient) -> None:
    new_project(api)
    usage = api.get("/api/v1/usage")
    assert usage.status_code == 200
    body = usage.json()
    assert body["plan"] == "standard"
    assert body["claims"] | {"resets_at": None} == {
        "limit": 500, "used": 0, "period": datetime.now(UTC).strftime("%Y-%m"),
        "resets_at": None,
    }  # fmt: skip
    assert body["lookups"]["period"] == datetime.now(UTC).date().isoformat()
    assert body["projects"] == {"limit": 10, "used": 1}
    assert body["concurrent_audits"] == {"limit": 1, "used": 0}
    assert body["max_papers_per_project"] == 300
    api.cookies.clear()
    assert api.get("/api/v1/usage").status_code == 401


def test_the_project_limit(api: TestClient, migrated_database: URL) -> None:
    set_plan(migrated_database, max_projects=2)
    new_project(api)
    new_project(api)
    refused = api.post("/api/v1/projects", json={"title": "Third"})
    assert (refused.status_code, refused.json()["code"]) == (409, "project_limit")
    assert refused.json()["detail"] == "Your plan allows 2 projects at once."
    register(api, "grace@example.org")
    new_project(api)  # the limit is per user


def test_lookups_count_per_day(
    api: TestClient, migrated_database: URL, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def found(academic: McpServer, request: LookupRequest) -> LookupResult:
        return LookupResult(found=False)

    monkeypatch.setattr(discovery, "look_up", found)
    set_plan(migrated_database, lookups_per_day=2)
    url = f"/api/v1/projects/{new_project(api)}/papers/lookup"
    for _ in range(2):
        assert api.post(url, json={"doi": "10.1234/x"}).status_code == 200
    assert_quota(api.post(url, json={"doi": "10.1234/x"}), "lookups", 2, 2)
    assert api.get("/api/v1/usage").json()["lookups"]["used"] == 2


def test_a_plan_without_a_limit_refuses_nothing(api: TestClient, migrated_database: URL) -> None:
    set_plan(migrated_database, max_projects=None)
    for _ in range(12):
        new_project(api)
    assert api.get("/api/v1/usage").json()["projects"] == {"limit": None, "used": 12}


# --- papers and audits (RabbitMQ) --------------------------------------------------------


@pytest.fixture
def queued_api(migrated_database: URL, rabbitmq: str, tmp_path: Path) -> Iterator[TestClient]:
    with build(migrated_database, tmp_path, rabbitmq) as client:
        register(client)
        yield client


def count_papers(database: URL) -> int:
    async def count() -> int:
        from app.db.session import create_engine, create_session_factory

        engine = create_engine(database)
        try:
            async with create_session_factory(engine)() as db:
                return await db.scalar(select(func.count()).select_from(Paper)) or 0
        finally:
            await engine.dispose()

    return asyncio.run(count())


def test_paper_uploads_count_per_month(queued_api: TestClient, migrated_database: URL) -> None:
    api = queued_api
    set_plan(migrated_database, papers_per_month=2)
    project_id = new_project(api)
    assert upload(api, project_id, "first2020").status_code == 201
    duplicate = upload(api, project_id, "first2020")
    assert duplicate.status_code == 409, "refused for its cite key"
    assert api.get("/api/v1/usage").json()["papers"]["used"] == 1, "a refused upload is free"
    assert upload(api, project_id, "second2021").status_code == 201
    assert_quota(upload(api, project_id, "third2022"), "papers", 2, 2)
    assert count_papers(migrated_database) == 2


def test_a_project_holds_a_limited_number_of_papers(
    queued_api: TestClient, migrated_database: URL
) -> None:
    api = queued_api
    set_plan(migrated_database, max_papers_per_project=1)
    project_id = new_project(api)
    assert upload(api, project_id, "first2020").status_code == 201
    full = upload(api, project_id, "second2021")
    assert (full.status_code, full.json()["code"]) == (409, "project_paper_limit")
    assert upload(api, new_project(api), "second2021").status_code == 201


def test_an_import_counts_whole_or_not_at_all(
    queued_api: TestClient, migrated_database: URL
) -> None:
    api = queued_api
    set_plan(migrated_database, papers_per_month=2)
    url = f"/api/v1/projects/{new_project(api)}/papers/import"
    papers = [
        {"cite_key": f"key{n}", "pdf_url": f"https://arxiv.org/pdf/2105.0{n}"} for n in range(3)
    ]
    refused = api.post(url, json={"papers": papers})
    assert_quota(refused, "papers", 2, 0)
    assert refused.json()["detail"].startswith("This needs 3, and 2 of your 2 papers added")
    assert count_papers(migrated_database) == 0
    assert api.post(url, json={"papers": papers[:2]}).status_code == 201
    assert api.get("/api/v1/usage").json()["papers"]["used"] == 2


def start(api: TestClient, project_id: str) -> Any:
    return api.post(f"/api/v1/projects/{project_id}/audits", json={"file_path": "chapters/one.tex"})


def test_audits_run_one_at_a_time_and_need_claims_left(
    queued_api: TestClient, migrated_database: URL
) -> None:
    api = queued_api
    project_id = new_project(api)
    assert start(api, project_id).status_code == 202
    busy = start(api, new_project(api))
    assert (busy.status_code, busy.json()["code"]) == (409, "audit_in_progress")
    assert "1 audit at a time" in busy.json()["detail"]
    assert api.get("/api/v1/usage").json()["concurrent_audits"] == {"limit": 1, "used": 1}

    set_plan(migrated_database, concurrent_audits=3, claims_per_month=0)
    assert_quota(start(api, project_id), "claims", 0, 0)
    set_plan(migrated_database, claims_per_month=None)
    assert start(api, project_id).status_code == 202


# --- the admin commands for plans --------------------------------------------------------


async def test_the_plan_commands(migrated_database: URL) -> None:
    database = url_of(migrated_database)
    listing = await admin_run(database, "plans", None, None)
    assert listing.splitlines()[0].startswith("standard\tclaims_per_month=500 ")
    assert listing.splitlines()[1] == (
        "unlimited\tclaims_per_month=- papers_per_month=- max_projects=- "
        "max_papers_per_project=- lookups_per_day=- concurrent_audits=3"
    )
    created = await admin_run(database, "plan", None, None, "group", {"claims_per_month": 50})
    assert created.startswith("Created group\tclaims_per_month=50 papers_per_month=- ")
    changed = await admin_run(database, "plan", None, None, "group", {}, 2)
    assert changed.startswith("Changed group\tclaims_per_month=50 ")
    assert changed.endswith("concurrent_audits=2")

    with pytest.raises(AccountError, match="cannot be negative"):
        await admin_run(database, "plan", None, None, "group", {"max_projects": -1})
    with pytest.raises(AccountError, match="at least one audit"):
        await admin_run(database, "plan", None, None, "group", {}, 0)

    with TestClient(create_app(Settings(database_url=database, jwt_secret_key=SECRET))) as api:  # type: ignore[arg-type]
        register(api)
    assert await admin_run(database, "set-plan", "Ada@Example.org", None, "group") == (
        "ada@example.org is on the group plan."
    )
    assert "ada@example.org\tactive\tuser\tgroup\t" in await admin_run(database, "list", None, None)
    with pytest.raises(AccountError, match="No plan is called 'gold'"):
        await admin_run(database, "set-plan", "ada@example.org", None, "gold")


def test_the_plan_command_line(
    migrated_database: URL, clean_env: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    clean_env.setenv("DATABASE_URL", url_of(migrated_database))
    admin_main(["plan", "standard", "--claims-per-month", "none", "--max-projects", "3"])
    printed = capsys.readouterr().out
    assert printed.startswith("Changed standard\tclaims_per_month=- ")
    assert "max_projects=3" in printed

    with pytest.raises(SystemExit) as refused:
        admin_main(["set-plan", "nobody@example.org", "standard"])
    assert refused.value.code == 1
    with pytest.raises(SystemExit):  # argparse refuses it before the database
        admin_main(["plan", "standard", "--max-projects", "-1"])
    assert "a limit cannot be negative" in capsys.readouterr().err
