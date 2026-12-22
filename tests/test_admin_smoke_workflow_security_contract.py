from __future__ import annotations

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
