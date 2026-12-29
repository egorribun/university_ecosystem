"""Keep the runtime dependency hygiene gate wired into CI."""

from __future__ import annotations

import importlib
import sys
import tomllib
from pathlib import Path

import pytest
import yaml
from uvicorn.loops.auto import auto_loop_factory

from scripts import s3_cutover_preflight

ROOT = Path(__file__).resolve().parents[1]


def _project() -> dict:
    return tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))


def test_ci_runs_deptry_on_the_application_package() -> None:
    workflow = yaml.safe_load(
        (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
    )
    steps = workflow["jobs"]["backend-type-check"]["steps"]
    gate = next(
        step for step in steps if step.get("name") == "Check runtime dependency hygiene"
    )

    assert gate["run"] == "uv run deptry app"
    assert "continue-on-error" not in gate


def test_deptry_is_pinned_and_scoped_to_the_application() -> None:
    project = _project()
    config = project["tool"]["deptry"]

    assert "deptry==0.25.1" in project["dependency-groups"]["dev"]
    assert config["known_first_party"] == ["app"]
    # Security floors for transitive packages are constraints, not direct
    # dependencies that the application pretends to import.
    constraints = project["tool"]["uv"]["constraint-dependencies"]
    assert "urllib3>=2.8.0,<2.9" in constraints
    assert "h2>=4.4.1,<5" in constraints
    dependencies = project["project"]["dependencies"]
    assert not any(dep.startswith(("urllib3", "h2>")) for dep in dependencies)


def test_minio_runtime_exception_is_required_by_the_cutover_entrypoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = _project()
    assert any(dep.startswith("minio>=") for dep in project["project"]["dependencies"])
    assert "minio" in project["tool"]["deptry"]["per_rule_ignores"]["DEP002"]
    # The cutover runbook mounts this script into the production backend image.
    # A future client replacement must remove the exception with the SDK import.
    monkeypatch.setitem(sys.modules, "minio", None)
    with pytest.raises(ModuleNotFoundError, match="minio"):
        s3_cutover_preflight._client_from_environment("SOURCE", allow_http=False)


def test_psycopg_runtime_exception_is_required_by_the_backup_agent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = _project()
    dependencies = project["project"]["dependencies"]
    assert any(dep.startswith("psycopg[binary]>=") for dep in dependencies)
    assert "psycopg" in project["tool"]["deptry"]["per_rule_ignores"]["DEP002"]
    # The production backup agent runs from the backend image, which installs no
    # dev group. A client replacement must remove the exception with the import.
    source = (ROOT / "docker-compose.prod.yml").read_text(encoding="utf-8")
    compose = yaml.safe_load(source.replace("!reset", "").replace("!override", ""))
    agent = compose["services"]["backup-agent"]
    assert agent["build"]["dockerfile"] == "backend.Dockerfile"
    assert agent["command"] == ["python", "-m", "scripts.backup_agent", "run"]
    monkeypatch.setitem(sys.modules, "psycopg", None)
    monkeypatch.delitem(sys.modules, "scripts.backup_agent", raising=False)
    monkeypatch.delitem(sys.modules, "scripts.backup_db", raising=False)
    with pytest.raises(ModuleNotFoundError, match="psycopg"):
        importlib.import_module("scripts.backup_agent")


def test_uvloop_runtime_exception_is_required_by_the_server_workers() -> None:
    project = _project()
    assert any(dep.startswith("uvloop>=") for dep in project["project"]["dependencies"])
    assert "uvloop" in project["tool"]["deptry"]["per_rule_ignores"]["DEP002"]
    # Both production start commands run a UvicornWorker with loop="auto": no
    # line of app/ imports uvloop, uvicorn does it for every worker on Linux.
    package = "asyncio" if sys.platform == "win32" else "uvloop"
    assert auto_loop_factory().__module__.partition(".")[0] == package
