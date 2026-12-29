from __future__ import annotations

import json
import os
from pathlib import Path
from urllib.parse import urlsplit

import pytest
import yaml

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_WORKFLOW_FILE = (
    REPOSITORY_ROOT / ".github" / "workflows" / "admin-smoke-monitoring.yml"
)
WORKFLOW_FILE = Path(os.environ.get("AUD244_WORKFLOW_FILE", DEFAULT_WORKFLOW_FILE))


def test_admin_smoke_checkout_does_not_persist_checkout_credentials() -> None:
    workflow = yaml.safe_load(WORKFLOW_FILE.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["admin-smoke"]["steps"]
    checkouts = [
        step
        for step in steps
        if str(step.get("uses", "")).startswith("actions/checkout@")
    ]

    assert len(checkouts) == 1
    assert checkouts[0].get("with", {}).get("persist-credentials") is False


@pytest.mark.parametrize(
    ("workflow_file", "job_name"),
    [
        (WORKFLOW_FILE, "admin-smoke"),
        (DEFAULT_WORKFLOW_FILE.with_name("visual-audit.yml"), "visual-audit"),
    ],
    ids=["admin-smoke", "visual-audit"],
)
def test_signed_in_browser_workflows_run_a_separate_session_revocation_redis(
    workflow_file: Path, job_name: str
) -> None:
    # Authenticated requests fail closed with HTTP 503 when the revocation Redis
    # is unreachable, so these jobs need their own instance beside the cache one.
    job = yaml.safe_load(workflow_file.read_text(encoding="utf-8"))["jobs"][job_name]
    cache = urlsplit(job["env"]["CACHE_REDIS_URL"])
    revocation = urlsplit(job["env"]["REVOCATION_REDIS_URL"])
    services = job["services"]

    assert (revocation.scheme, revocation.hostname) == ("redis", "127.0.0.1")
    assert revocation.port != cache.port
    assert services["redis"]["ports"] == [f"{cache.port}:6379"]
    assert services["revocation-redis"]["ports"] == [f"{revocation.port}:6379"]
    assert services["revocation-redis"]["image"] == services["redis"]["image"]
    assert "--health-cmd" in services["revocation-redis"]["options"]


def test_admin_smoke_builds_the_production_bundle_with_real_navigation() -> None:
    # The smoke clicks through the navbar, which VITE_E2E_MODE=1 replaces with an
    # empty placeholder; VITE_LHCI=true would fake the signed-in admin.
    job = yaml.safe_load(WORKFLOW_FILE.read_text(encoding="utf-8"))["jobs"][
        "admin-smoke"
    ]
    builds = [
        step
        for step in job["steps"]
        if "npm run build" in str(step.get("run", "")).splitlines()
    ]

    assert len(builds) == 1
    environment = {**job["env"], **builds[0]["env"]}
    assert not {"VITE_E2E_MODE", "VITE_LHCI"} & set(environment)
    assert '-e "lhci-mock-user" -e "data-e2e-stub"' in builds[0]["run"]
    assert "exit 1" in builds[0]["run"]


def _smoke_step(name: str) -> tuple[int, dict]:
    workflow = yaml.safe_load(WORKFLOW_FILE.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["admin-smoke"]["steps"]
    return next(
        (index, step) for index, step in enumerate(steps) if step.get("name") == name
    )


def test_admin_smoke_runs_the_compose_spicedb_with_the_canonical_grant() -> None:
    job = yaml.safe_load(WORKFLOW_FILE.read_text(encoding="utf-8"))["jobs"][
        "admin-smoke"
    ]
    start_index, start = _smoke_step("Start SpiceDB")
    grant_index, grant = _smoke_step("Grant the seeded admin in SpiceDB")

    compose = yaml.safe_load(
        (REPOSITORY_ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    )
    assert f" {compose['services']['spicedb']['image']} " in start["run"]
    assert "-p 127.0.0.1:50051:50051" in start["run"]
    # The image has no shell: `--health-cmd` would never report healthy.
    assert "docker exec spicedb grpc_health_probe -addr=:50051" in start["run"]
    assert "--health-cmd" not in start["run"]
    assert job["env"]["SPICEDB_ENDPOINT"] == "127.0.0.1:50051"
    assert grant["run"] == "uv run python scripts/seed_live_authorization.py"
    assert start_index < _smoke_step("Start backend")[0]
    assert _smoke_step("Seed demo admin user")[0] < grant_index
    assert grant_index < _smoke_step("Run admin smoke script")[0]
    for step in (start, grant, _smoke_step("Start backend")[1]):
        values = step["env"].values()
        assert "${{ steps.service_keys.outputs.spicedb }}" in values


def test_admin_smoke_expectations_name_rows_the_seeds_create() -> None:
    from scripts import seed_admin_data, seed_demo_data

    expectations = json.loads(
        (REPOSITORY_ROOT / "frontend/scripts/admin-smoke-expectations.json").read_text(
            encoding="utf-8"
        )
    )
    routes = expectations["routes"]

    shown_actions = {
        action.replace(".", " ") for _, action, _ in seed_admin_data.AUDIT_ACTIONS
    }
    assert set(routes["/admin/audit"]["markers"].values()) <= shown_actions
    expected_topics_titles = {
        locale: json.loads(
            (
                REPOSITORY_ROOT / "frontend/src/i18n/locales" / locale / "admin.json"
            ).read_text(encoding="utf-8")
        )["notifications"]["topics"]["title"]
        for locale in ("en", "ru")
    }
    assert routes["/admin/notifications"]["markers"] == expected_topics_titles
    assert routes["/admin/notifications"]["api"] is None
    assert any(
        path.startswith("/api/v1/push/admin/topics/")
        for path in expectations["deniedToNormalUser"]
    )
    stories = routes["/admin/stories"]["markers"]
    assert any(
        (story["title"], story["title_en"]) == (stories["ru"], stories["en"])
        for story in seed_demo_data.STORIES_DATA
    )
    emails = {entry[0] for entry in seed_admin_data.EXTRA_USERS}
    assert set(routes["/admin/users"]["markers"].values()) <= emails
    assert any(
        entry[2].startswith(expectations["normalUserSearch"])
        for entry in seed_admin_data.EXTRA_USERS
    )
    assert expectations["normalUserEmail"] == seed_demo_data.DEMO_PRIMARY_USER_EMAIL
