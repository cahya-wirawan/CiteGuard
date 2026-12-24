"""Whole-thesis audits (W4-01): one run per included file, grouped, with a
combined report. latex-mcp's listing itself is tested in latex-mcp; here the
route is given the listing, and `thesis_files` is checked against the real
server once."""

import asyncio
import shutil
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from pathlib import Path
from typing import Any

import aio_pika
import pytest
from app.api import thesis_audits as routes
from app.db.models import AuditRun, ThesisAudit
from app.db.session import create_engine, create_session_factory
from app.factory import create_app
from app.messaging.topology import AUDIT_CHAPTER, declare_topology
from app.papers.discovery import DiscoveryError, McpServer, thesis_files
from app.settings import Settings
from app.usage import counters
from citeguard_contracts import AuditChapterRequested, ThesisFiles
from fastapi.testclient import TestClient
from fastmcp.utilities.tests import asgi_server
from latex_mcp.server import build_server as build_latex
from pydantic import SecretStr
from sqlalchemy import select, update
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import AsyncSession

pytestmark = pytest.mark.usefixtures("clean_env")

SECRET = "s" * 40
UNREACHABLE_MQ = "amqp://citeguard:x@127.0.0.1:1/"
SAMPLE = Path(__file__).resolve().parents[2] / "mcp-servers/latex-mcp/tests/fixtures/sample"
LISTING = ThesisFiles(
    main_path="thesis/main.tex",
    files=["thesis/main.tex", "thesis/chapters/intro.tex", "thesis/chapters/method.tex"],
    missing=["thesis/chapters/appendix.tex"],
)


def build(database: URL, rabbitmq_url: str, *, latex: bool = True) -> TestClient:
    mcp: dict[str, Any] = (
        {"latex_mcp_url": "http://latex/mcp", "latex_mcp_token": SecretStr("t")} if latex else {}
    )
    settings = Settings(
        database_url=database.render_as_string(hide_password=False),
        rabbitmq_url=rabbitmq_url,
        jwt_secret_key=SecretStr(SECRET),
        **mcp,
    )
    return TestClient(create_app(settings))


@pytest.fixture
def listed(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, str]]:
    """latex-mcp's answer, LISTING; records each (project, main file) asked about."""
    asked: list[tuple[str, str]] = []

    async def fake(latex: McpServer, project_id: str, main_path: str) -> ThesisFiles:
        asked.append((project_id, main_path))
        return LISTING

    monkeypatch.setattr(routes, "thesis_files", fake)
    return asked


@pytest.fixture
def api(migrated_database: URL, rabbitmq: str) -> Iterator[TestClient]:
    with build(migrated_database, rabbitmq) as client:
        yield client


def login(api: TestClient, email: str) -> None:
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


def start(api: TestClient, project_id: str, **body: Any) -> Any:
    return api.post(
        f"/api/v1/projects/{project_id}/thesis-audits",
        json={"main_path": "./thesis/main.tex", "bib_path": "references.bib"} | body,
    )


def queued(rabbitmq: str) -> list[AuditChapterRequested]:
    async def drain() -> list[AuditChapterRequested]:
        connection = await aio_pika.connect(rabbitmq)
        async with connection:
            channel = await connection.channel()
            queue = (await declare_topology(channel)).queues[AUDIT_CHAPTER.name]
            commands = []
            while (message := await queue.get(timeout=2, fail=False)) is not None:
                await message.ack()
                commands.append(AuditChapterRequested.model_validate_json(message.body))
            return commands

    return asyncio.run(drain())


def in_database[T](database: URL, work: Callable[[AsyncSession], Awaitable[T]]) -> T:
    async def run() -> T:
        engine = create_engine(database.render_as_string(hide_password=False))
        try:
            async with create_session_factory(engine)() as session, session.begin():
                result: T = await work(session)
                return result
        finally:
            await engine.dispose()

    return asyncio.run(run())


def test_a_thesis_queues_one_run_per_file_in_document_order(
    api: TestClient, migrated_database: URL, rabbitmq: str, listed: list[tuple[str, str]]
) -> None:
    login(api, "alice@example.org")
    project_id = new_project(api)

    response = start(api, project_id)

    assert response.status_code == 202, response.text
    body = response.json()
    assert listed == [(project_id, "thesis/main.tex")]
    assert (body["main_path"], body["bib_path"]) == ("thesis/main.tex", "references.bib")
    assert body["missing_files"] == ["thesis/chapters/appendix.tex"]
    assert body["status"] == "QUEUED"
    chapters = [chapter["run"] for chapter in body["chapters"]]
    assert [run["file_path"] for run in chapters] == LISTING.files
    assert {run["thesis_audit_id"] for run in chapters} == {body["id"]}
    assert {(run["status"], run["bib_path"]) for run in chapters} == {("QUEUED", "references.bib")}
    assert body["totals"] == {"claims": 0, "statuses": {}, "patches": 0}

    commands = queued(rabbitmq)
    assert [str(c.audit_run_id) for c in commands] == [run["id"] for run in chapters]
    assert [c.file_path for c in commands] == LISTING.files
    assert {c.bib_path for c in commands} == {"references.bib"}

    # The project's run list says which runs belong together.
    listed_runs = api.get(f"/api/v1/projects/{project_id}/audits").json()["items"]
    assert {run["thesis_audit_id"] for run in listed_runs} == {body["id"]}

    # The whole thesis is one audit in progress: the plan's one is taken.
    async def active(session: AsyncSession) -> int:
        thesis = await session.get(ThesisAudit, uuid.UUID(body["id"]))
        assert thesis is not None
        return await counters.active_audits(session, thesis.triggered_by)

    assert in_database(migrated_database, active) == 1
    refused = api.post(
        f"/api/v1/projects/{project_id}/audits", json={"file_path": "thesis/main.tex"}
    )
    assert (refused.status_code, refused.json()["code"]) == (409, "audit_in_progress")


def test_the_combined_report_adds_up_the_chapters(
    api: TestClient, migrated_database: URL, rabbitmq: str, listed: list[tuple[str, str]]
) -> None:
    login(api, "alice@example.org")
    project_id = new_project(api)
    thesis_id = start(api, project_id).json()["id"]
    queued(rabbitmq)
    url = f"/api/v1/projects/{project_id}/thesis-audits/{thesis_id}"

    async def finish(session: AsyncSession, outcomes: list[tuple[str, dict[str, Any]]]) -> None:
        runs = (
            await session.scalars(
                select(AuditRun)
                .where(AuditRun.thesis_audit_id == uuid.UUID(thesis_id))
                .order_by(AuditRun.id)
            )
        ).all()
        for run, (status, summary) in zip(runs, outcomes, strict=False):
            await session.execute(
                update(AuditRun)
                .where(AuditRun.id == run.id)
                .values(status=status, metrics_summary=summary)
            )

    def summary(claims: int, statuses: dict[str, int], patches: int) -> dict[str, Any]:
        return {"claims_total": claims, "statuses": statuses, "patches": patches}

    first = summary(3, {"SUPPORTED": 2, "CONTRADICTED": 1}, 1)
    in_database(migrated_database, lambda s: finish(s, [("COMPLETED", first), ("RUNNING", {})]))
    running = api.get(url).json()
    assert running["status"] == "RUNNING"
    assert running["totals"] == {
        "claims": 3,
        "statuses": {"SUPPORTED": 2, "CONTRADICTED": 1},
        "patches": 1,
    }
    assert running["chapters"][0]["statuses"] == {"SUPPORTED": 2, "CONTRADICTED": 1}
    assert running["chapters"][1]["patches"] is None

    second = summary(2, {"SUPPORTED": 1, "NOT_FOUND": 1}, 0)
    failed = {"error": "No claims left this month", "stage": "quota"}
    in_database(
        migrated_database,
        lambda s: finish(s, [("COMPLETED", first), ("COMPLETED", second), ("FAILED", failed)]),
    )
    done = api.get(url).json()
    assert done["status"] == "FAILED"
    assert done["totals"] == {
        "claims": 5,
        "statuses": {"SUPPORTED": 3, "CONTRADICTED": 1, "NOT_FOUND": 1},
        "patches": 1,
    }
    assert done["chapters"][2]["run"]["error"] == "No claims left this month"

    # Another user's project, or another project's thesis audit, looks missing.
    other = new_project(api)
    missing = api.get(f"/api/v1/projects/{other}/thesis-audits/{thesis_id}")
    assert (missing.status_code, missing.json()["code"]) == (404, "thesis_audit_not_found")
    login(api, "bob@example.org")
    assert api.get(url).status_code == 404


def test_what_latex_mcp_cannot_read_is_explained(
    api: TestClient, migrated_database: URL, monkeypatch: pytest.MonkeyPatch
) -> None:
    answers: list[ThesisFiles | DiscoveryError] = [
        DiscoveryError("no such file: thesis/main.tex"),
        DiscoveryError("down", unreachable=True),
        ThesisFiles(
            main_path="m.tex", files=[f"c{i}.tex" for i in range(routes.MAX_THESIS_FILES + 1)]
        ),
    ]

    async def fake(*args: Any) -> ThesisFiles:
        answer = answers.pop(0)
        if isinstance(answer, DiscoveryError):
            raise answer
        return answer

    monkeypatch.setattr(routes, "thesis_files", fake)
    login(api, "alice@example.org")
    project_id = new_project(api)
    for expected in [
        (422, "thesis_unreadable"),
        (503, "latex_unavailable"),
        (422, "too_many_files"),
    ]:
        response = start(api, project_id)
        assert (response.status_code, response.json()["code"]) == expected
    for body in [{"main_path": "../main.tex"}, {"main_path": "main.md"}, {"unknown": 1}]:
        refused = api.post(f"/api/v1/projects/{project_id}/thesis-audits", json=body)
        assert (refused.status_code, refused.json()["code"]) == (422, "validation_failed")

    async def count(session: AsyncSession) -> int:
        return len((await session.scalars(select(ThesisAudit))).all())

    assert in_database(migrated_database, count) == 0


def test_without_latex_mcp_or_rabbitmq_nothing_is_kept(
    migrated_database: URL, listed: list[tuple[str, str]]
) -> None:
    with build(migrated_database, UNREACHABLE_MQ, latex=False) as api:
        login(api, "alice@example.org")
        project_id = new_project(api)
        response = start(api, project_id)
        assert (response.status_code, response.json()["code"]) == (503, "latex_unavailable")
    with build(migrated_database, UNREACHABLE_MQ) as api:
        login(api, "bob@example.org")
        project_id = new_project(api)
        response = start(api, project_id)
        assert (response.status_code, response.json()["code"]) == (503, "broker_unavailable")

    async def count(session: AsyncSession) -> tuple[int, int]:
        theses = (await session.scalars(select(ThesisAudit))).all()
        runs = (await session.scalars(select(AuditRun))).all()
        return len(theses), len(runs)

    assert in_database(migrated_database, count) == (0, 0)


def test_another_users_project_cannot_be_audited(
    api: TestClient, listed: list[tuple[str, str]]
) -> None:
    login(api, "alice@example.org")
    project_id = new_project(api)
    login(api, "bob@example.org")
    response = start(api, project_id)
    assert response.status_code == 404
    assert listed == []


# --- the call to latex-mcp ------------------------------------------------------


@pytest.fixture
async def latex(tmp_path: Path) -> AsyncIterator[tuple[McpServer, str]]:
    project = str(uuid.uuid4())
    shutil.copytree(SAMPLE, tmp_path / project)
    (tmp_path / project / "main.tex").write_text(
        "\\documentclass{report}\n\\begin{document}\n"
        "\\include{chapters/related-work}\n\\input{chapters/missing}\n\\end{document}\n"
    )
    async with asgi_server(build_latex("token", projects_root=tmp_path)) as served:
        yield (
            McpServer(served.url, "token", lambda headers: served.http_client(headers=headers)),
            project,
        )


async def test_thesis_files_asks_latex_mcp(latex: tuple[McpServer, str]) -> None:
    server, project = latex
    listing = await thesis_files(server, project, "main.tex")
    assert listing == ThesisFiles(
        main_path="main.tex",
        files=["main.tex", "chapters/related-work.tex"],
        missing=["chapters/missing.tex"],
    )
    with pytest.raises(DiscoveryError, match="no such file"):
        await thesis_files(server, project, "absent.tex")
