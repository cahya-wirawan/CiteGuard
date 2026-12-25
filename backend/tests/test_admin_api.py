"""The administration routes (TDD §8, "Routes"; W4-11): accounts and plans, for
admins only, with the same rules as `python -m app.auth.admin`."""

import asyncio
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path

import pytest
from app.auth.admin import run as admin_run
from app.db.models import Project, UsageCounter, UsageEvent, User
from app.factory import create_app
from app.settings import Settings
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import select
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

pytestmark = pytest.mark.usefixtures("clean_env")

SECRET = "s" * 40
ADMIN = "root@example.org"


def url_of(database: URL) -> str:
    return database.render_as_string(hide_password=False)


def admin_command(database: URL, command: str, email: str) -> str:
    return asyncio.run(admin_run(url_of(database), command, email, None))


def client(database: URL, tmp_path: Path) -> TestClient:
    return TestClient(
        create_app(
            Settings(
                database_url=url_of(database),
                paper_storage_dir=tmp_path / "papers",
                jwt_secret_key=SecretStr(SECRET),
            )
        )
    )


def log_in(api: TestClient, email: str) -> None:
    api.cookies.clear()
    response = api.post(
        "/api/v1/auth/dev/register", json={"email": email, "password": "correct horse"}
    )
    if response.status_code == 409:
        response = api.post(
            "/api/v1/auth/dev/login", json={"email": email, "password": "correct horse"}
        )
    assert response.status_code in (200, 201), response.text


@pytest.fixture
def api(migrated_database: URL, tmp_path: Path) -> Iterator[TestClient]:
    """Logged in as an admin, with two ordinary accounts made before."""
    with client(migrated_database, tmp_path) as test_client:
        for email in ("ada@example.org", "bob@example.org", ADMIN):
            log_in(test_client, email)
        admin_command(migrated_database, "promote", ADMIN)
        yield test_client


def users_by_email(api: TestClient, **params: str) -> dict[str, dict[str, object]]:
    response = api.get("/api/v1/admin/users", params=params)
    assert response.status_code == 200, response.text
    return {user["email"]: user for user in response.json()["items"]}


def user_id(api: TestClient, email: str) -> str:
    return str(users_by_email(api)[email]["id"])


def test_only_admins_find_the_routes(api: TestClient) -> None:
    log_in(api, "ada@example.org")
    for method, path in (
        ("GET", "/api/v1/admin/users"),
        ("GET", "/api/v1/admin/plans"),
        ("POST", "/api/v1/admin/plans"),
    ):
        response = api.request(method, path, json={"name": "x"})
        assert response.status_code == 404
        assert response.json()["code"] == "not_found"
    api.cookies.clear()
    assert api.get("/api/v1/admin/users").status_code == 401


def test_the_user_list(api: TestClient) -> None:
    response = api.get("/api/v1/admin/users")
    body = response.json()
    assert body["total"] == 3
    # Newest first, with role, plan and this period's usage.
    assert [user["email"] for user in body["items"]] == [
        ADMIN,
        "bob@example.org",
        "ada@example.org",
    ]
    first = body["items"][0]
    assert first["role"] == "admin"
    assert first["plan"] == "standard"
    assert first["usage"] == {"claims": 0, "papers": 0, "lookups": 0}
    # Each registered, so each has logged in once.
    assert first["last_login_at"] is not None
    assert first["last_seen_at"] == first["last_login_at"]

    api.post("/api/v1/projects", json={"title": "Thesis"})
    page = api.get("/api/v1/admin/users", params={"limit": 1, "offset": 1}).json()
    assert page["total"] == 3
    assert [user["email"] for user in page["items"]] == ["bob@example.org"]
    assert users_by_email(api, status="pending") == {}


def test_suspending_and_activating(api: TestClient) -> None:
    ada = user_id(api, "ada@example.org")
    response = api.patch(f"/api/v1/admin/users/{ada}", json={"status": "suspended"})
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "suspended"

    log_in(api, ADMIN)
    response = api.patch(f"/api/v1/admin/users/{ada}", json={"status": "active"})
    assert response.json()["status"] == "active"
    # `pending` is not something an admin sets.
    assert api.patch(f"/api/v1/admin/users/{ada}", json={"status": "pending"}).status_code == 422


def test_roles(api: TestClient) -> None:
    me = user_id(api, ADMIN)
    for change in ({"role": "user"}, {"status": "suspended"}):
        response = api.patch(f"/api/v1/admin/users/{me}", json=change)
        assert response.status_code == 409
        assert response.json()["code"] == "own_account"

    ada = user_id(api, "ada@example.org")
    response = api.patch(f"/api/v1/admin/users/{ada}", json={"role": "admin"})
    assert response.json()["role"] == "admin"

    # Ada, now an admin, demotes root, who then no longer finds the routes.
    log_in(api, "ada@example.org")
    assert api.patch(f"/api/v1/admin/users/{me}", json={"role": "user"}).status_code == 200
    log_in(api, ADMIN)
    assert api.get("/api/v1/admin/users").status_code == 404


def test_activating_a_pending_user_and_making_them_admin(
    migrated_database: URL, tmp_path: Path
) -> None:
    app = create_app(
        Settings(
            database_url=url_of(migrated_database),
            paper_storage_dir=tmp_path / "papers",
            jwt_secret_key=SecretStr(SECRET),
            signup_mode="approval",
        )
    )
    with TestClient(app) as approval:
        pending_admin(approval, migrated_database)


def pending_admin(approval: TestClient, migrated_database: URL) -> None:
    log_in(approval, "new@example.org")
    log_in(approval, ADMIN)
    admin_command(migrated_database, "activate", ADMIN)
    admin_command(migrated_database, "promote", ADMIN)
    log_in(approval, ADMIN)
    pending = users_by_email(approval, status="pending")
    assert list(pending) == ["new@example.org"]
    new = str(pending["new@example.org"]["id"])

    # Promoting a pending account alone is refused; with the activation it works.
    response = approval.patch(f"/api/v1/admin/users/{new}", json={"role": "admin"})
    assert response.status_code == 409
    assert response.json()["code"] == "account_not_active"
    response = approval.patch(
        f"/api/v1/admin/users/{new}", json={"status": "active", "role": "admin"}
    )
    assert (response.json()["status"], response.json()["role"]) == ("active", "admin")


def test_moving_a_user_to_another_plan(api: TestClient) -> None:
    ada = user_id(api, "ada@example.org")
    response = api.patch(f"/api/v1/admin/users/{ada}", json={"plan": "unlimited"})
    assert response.json()["plan"] == "unlimited"
    response = api.patch(f"/api/v1/admin/users/{ada}", json={"plan": "gold"})
    assert response.status_code == 422
    assert response.json()["code"] == "unknown_plan"
    # An admin may change their own plan.
    me = user_id(api, ADMIN)
    assert api.patch(f"/api/v1/admin/users/{me}", json={"plan": "unlimited"}).status_code == 200
    assert (
        api.patch(
            "/api/v1/admin/users/0190a000-0000-7000-8000-000000000000", json={"plan": "standard"}
        ).status_code
        == 404
    )


def test_plans(api: TestClient) -> None:
    plans = {plan["name"]: plan for plan in api.get("/api/v1/admin/plans").json()["items"]}
    assert list(plans) == ["standard", "unlimited"]
    assert plans["standard"]["users"] == 3
    assert plans["standard"]["claims_per_month"] == 500
    assert plans["unlimited"]["claims_per_month"] is None

    response = api.post(
        "/api/v1/admin/plans", json={"name": "course", "claims_per_month": 50, "max_projects": 2}
    )
    assert response.status_code == 201, response.text
    course = response.json()
    assert (course["claims_per_month"], course["papers_per_month"], course["users"]) == (
        50,
        None,
        0,
    )
    assert course["concurrent_audits"] == 1
    assert api.post("/api/v1/admin/plans", json={"name": "course"}).json()["code"] == "plan_exists"
    assert api.post("/api/v1/admin/plans", json={"name": "Has Spaces"}).status_code == 422
    assert (
        api.post("/api/v1/admin/plans", json={"name": "x", "max_projects": -1}).status_code == 422
    )

    # Only the fields sent change; null removes a limit.
    response = api.patch(
        f"/api/v1/admin/plans/{course['id']}",
        json={"claims_per_month": None, "papers_per_month": 9},
    )
    changed = response.json()
    assert (changed["claims_per_month"], changed["papers_per_month"], changed["max_projects"]) == (
        None,
        9,
        2,
    )
    assert (
        api.patch(f"/api/v1/admin/plans/{course['id']}", json={"concurrent_audits": 0}).status_code
        == 422
    )


def test_renaming_a_plan_moves_its_users(api: TestClient) -> None:
    ada = user_id(api, "ada@example.org")
    plans = {plan["name"]: plan for plan in api.get("/api/v1/admin/plans").json()["items"]}
    standard = plans["standard"]["id"]
    response = api.patch(f"/api/v1/admin/plans/{standard}", json={"name": "unlimited"})
    assert response.status_code == 409
    response = api.patch(f"/api/v1/admin/plans/{standard}", json={"name": "basic"})
    assert response.status_code == 200, response.text
    assert response.json()["users"] == 3
    assert users_by_email(api)["ada@example.org"]["plan"] == "basic"
    assert api.get("/api/v1/usage").json()["plan"] == "basic"
    assert ada


async def add_usage(database: URL, email: str, rows: list[dict[str, object]]) -> None:
    engine = create_async_engine(url_of(database))
    try:
        async with AsyncSession(engine) as session, session.begin():
            user = await session.scalar(select(User).where(User.email == email))
            assert user is not None
            project = Project(
                owner_id=user.id, title="T", lightrag_workspace=f"p{uuid.uuid4().hex}"
            )
            session.add(project)
            await session.flush()
            for row in rows:
                if "metric" in row:
                    session.add(UsageCounter(user_id=user.id, **row))
                else:
                    session.add(UsageEvent(user_id=user.id, project_id=project.id, **row))
    finally:
        await engine.dispose()


def event(kind: str, tier: str, prompt: int, completion: int, when: datetime) -> dict[str, object]:
    return {
        "kind": kind,
        "tier": tier,
        "calls": 1,
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "created_at": when,
    }


def test_a_months_usage(api: TestClient, migrated_database: URL) -> None:
    december = datetime(2026, 12, 10, tzinfo=UTC)
    november = datetime(2026, 11, 30, 23, 59, tzinfo=UTC)
    asyncio.run(
        add_usage(
            migrated_database,
            "ada@example.org",
            [
                {"metric": "claims", "period": "2026-12", "used": 40},
                {"metric": "lookups", "period": "2026-12-01", "used": 3},
                {"metric": "lookups", "period": "2026-12-09", "used": 4},
                {"metric": "claims", "period": "2026-11", "used": 99},
                event("claim", "strong", 1000, 100, december),
                event("claim", "strong", 500, 50, december),
                event("extraction", "fast", 200, 20, december),
                event("claim", "strong", 7, 7, november),
            ],
        )
    )
    asyncio.run(
        add_usage(
            migrated_database,
            "bob@example.org",
            [event("ingest_embedding", "embedding", 9000, 0, december)],
        )
    )

    report = api.get("/api/v1/admin/usage", params={"period": "2026-12"}).json()
    assert report["period"] == "2026-12"
    # Most tokens first; root used nothing and is not listed.
    assert [item["email"] for item in report["items"]] == ["bob@example.org", "ada@example.org"]
    ada = report["items"][1]
    assert (ada["claims"], ada["papers"], ada["lookups"], ada["plan"]) == (40, 0, 7, "standard")
    assert ada["tokens"] == [
        {"kind": "claim", "tier": "strong", "calls": 2, "prompt_tokens": 1500,
         "completion_tokens": 150},
        {"kind": "extraction", "tier": "fast", "calls": 1, "prompt_tokens": 200,
         "completion_tokens": 20},
    ]  # fmt: skip

    november_report = api.get("/api/v1/admin/usage", params={"period": "2026-11"}).json()
    (only,) = november_report["items"]
    assert (only["email"], only["claims"]) == ("ada@example.org", 99)
    assert only["tokens"][0]["prompt_tokens"] == 7

    assert api.get("/api/v1/admin/usage", params={"period": "2026-13"}).status_code == 422
    assert api.get("/api/v1/admin/usage").json()["period"] == datetime.now(UTC).strftime("%Y-%m")
    log_in(api, "ada@example.org")
    assert api.get("/api/v1/admin/usage").status_code == 404
