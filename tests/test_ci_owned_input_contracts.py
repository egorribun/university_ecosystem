"""Regression contracts for CI-owned mutation and timing inputs."""

import tomllib
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


def test_mutmut_copies_live_sources_used_during_collection() -> None:
    config = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    assert "frontend/tests/e2e-live" in config["tool"]["mutmut"]["also_copy"]
    assert (ROOT / "frontend/tests/e2e-live/auth-roles.live.spec.ts").is_file()


def _weekly_shard_job() -> dict[str, object]:
    workflow = yaml.safe_load(
        (ROOT / ".github/workflows/weekly-test-durations.yml").read_text(
            encoding="utf-8"
        )
    )
    return workflow["jobs"]["refresh-shard"]


def test_weekly_duration_shards_keep_owned_postgres_prerequisites() -> None:
    job = _weekly_shard_job()
    steps = job["steps"]
    setup = next(
        index
        for index, step in enumerate(steps)
        if "backend-prepull-owned-postgres.ps1" in step.get("run", "")
    )
    execution = next(
        index
        for index, step in enumerate(steps)
        if step.get("name") == "Run the measurable test suite"
    )
    assert setup < execution
    command = steps[execution]["run"]
    assert "--timeout-disable-debugger-detection" in command
    assert "pytest tests/ --no-cov" in command
    assert "--num-shards=4" in command
    assert command.count("--ignore=") == 4


def test_weekly_duration_shards_measure_the_ci_unit_shard_population() -> None:
    """The refresh job has no external PostgreSQL, exactly like the unit shards."""
    job = _weekly_shard_job()
    # The PostgreSQL integration modules are skipped unless this opt-in is set,
    # and then they require DATABASE_URL to name a real PostgreSQL server.
    assert "RUN_INTEGRATION_TESTS" not in job["env"]
    assert "DATABASE_URL" not in job["env"]
    assert set(job["services"]) == {"redis"}

    steps = job["steps"]
    execution = next(
        index
        for index, step in enumerate(steps)
        if step.get("name") == "Run the measurable test suite"
    )
    quarantine = "--ignore=tests/integration/test_quarantine_reservations_postgres.py"
    assert quarantine in steps[execution]["run"]
    runner = (ROOT / "scripts/ci/backend-run-pytest.ps1").read_text(encoding="utf-8")
    assert f'"{quarantine}"' in runner

    # The Helm contract tests assert this exact CLI and need the chart
    # dependencies, as in reusable-backend-tests.yml.
    reusable = yaml.safe_load(
        (ROOT / ".github/workflows/reusable-backend-tests.yml").read_text(
            encoding="utf-8"
        )
    )["jobs"]["unit-tests"]["steps"]
    expected_setup = next(
        step
        for step in reusable
        if str(step.get("uses", "")).startswith("azure/setup-helm@")
    )
    expected_build = next(
        step
        for step in reusable
        if "helm_dependency_build.py" in str(step.get("run", ""))
    )
    setup = next(
        index
        for index, step in enumerate(steps)
        if str(step.get("uses", "")).startswith("azure/setup-helm@")
    )
    build = next(
        index
        for index, step in enumerate(steps)
        if "helm_dependency_build.py" in str(step.get("run", ""))
    )
    assert steps[setup]["uses"] == expected_setup["uses"]
    assert steps[setup]["with"] == expected_setup["with"]
    assert steps[build]["run"] == expected_build["run"]
    assert setup < build < execution
