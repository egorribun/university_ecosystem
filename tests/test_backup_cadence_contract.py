"""Contract for the database backup cadence: every 12 hours (owner decision 2026-12-17).

The Helm backup CronJob is the only scheduled backup. Its default schedule must run
twice a day, 12 hours apart. The Job history limits and the 24-hour Job TTL are not
part of the decision and stay as they were: the TTL bounds how long finished Jobs stay
visible, and the long-term history lives in the Job logs and the bucket objects.
Compose has no scheduled backup, so its 12-hour cadence is an operator duty that the
runbooks state. These tests pin the chart, the restore drill's default interval and
the places that document the cadence.
"""

from __future__ import annotations

import re
from itertools import pairwise
from pathlib import Path
from typing import Any

import pytest
import yaml

from scripts import restore_drill
from tests.test_helm_staging_contract import _render_staging, _values

ROOT = Path(__file__).resolve().parents[1]
CHART = ROOT / "charts" / "university-ecosystem"
SCHEDULE = "0 2,14 * * *"
CADENCE_HOURS = 12
HISTORY_LIMIT = 3
SECONDS_PER_DAY = 24 * 60 * 60
DECISION = "2026-12-17"
RUNBOOKS = ROOT / "docs" / "runbooks"
BACKUP_RUNBOOK = RUNBOOKS / "database-backup-restore.md"
DRILL_RUNBOOK = RUNBOOKS / "restore-drill.md"
DEPLOY_GUIDES = (ROOT / "docs" / "DEPLOY.md", ROOT / "docs" / "DEPLOY.en.md")


def _daily_run_hours(schedule: str) -> list[int]:
    """Return the hours of a schedule that fires once per listed hour, every day."""
    minute, hour, day_of_month, month, day_of_week = schedule.split()
    assert (minute, day_of_month, month, day_of_week) == ("0", "*", "*", "*")
    return sorted(int(item) for item in hour.split(","))


def _gaps_between_runs(hours: list[int]) -> list[int]:
    wrapped = [*hours, hours[0] + 24]
    return [later - earlier for earlier, later in pairwise(wrapped)]


def _section(text: str, heading: str) -> str:
    """Return one level-two section with line wrapping collapsed to single spaces."""
    match = re.search(
        rf"^## {re.escape(heading)}\n(.*?)(?=^## |\Z)", text, re.MULTILINE | re.DOTALL
    )
    assert match is not None, heading
    return " ".join(match.group(1).split())


@pytest.fixture(scope="module")
def backup_values() -> dict[str, Any]:
    backup = _values(CHART / "values.yaml")["backup"]
    assert isinstance(backup, dict)
    return backup


def test_default_schedule_runs_twice_a_day_twelve_hours_apart(
    backup_values: dict[str, Any],
) -> None:
    assert backup_values["schedule"] == SCHEDULE
    hours = _daily_run_hours(backup_values["schedule"])
    assert len(hours) == 2
    assert _gaps_between_runs(hours) == [CADENCE_HOURS, CADENCE_HOURS]


def test_history_limits_and_ttl_are_not_part_of_the_cadence_change(
    backup_values: dict[str, Any],
) -> None:
    assert backup_values["successfulJobsHistoryLimit"] == HISTORY_LIMIT
    assert backup_values["failedJobsHistoryLimit"] == HISTORY_LIMIT
    # The TTL deletes finished Jobs after 24 hours, so the history limits are never
    # reached: at most one finished Job per run in the window plus one at its edge.
    assert backup_values["ttlSecondsAfterFinished"] == SECONDS_PER_DAY
    gap_hours = _gaps_between_runs(_daily_run_hours(backup_values["schedule"]))[0]
    assert SECONDS_PER_DAY // (gap_hours * 3600) + 1 <= HISTORY_LIMIT
    assert backup_values["startingDeadlineSeconds"] == 900


def test_restore_drill_assesses_the_decided_cadence_by_default(
    backup_values: dict[str, Any],
) -> None:
    gap_hours = _gaps_between_runs(_daily_run_hours(backup_values["schedule"]))[0]
    assert restore_drill.DEFAULT_BACKUP_INTERVAL_HOURS == gap_hours


@pytest.mark.parametrize(
    "extra",
    [
        ("--set-string", "global.environment=development"),
        ("--set-string", "backup.minioEndpoint=https://minio.staging.internal:443"),
    ],
    ids=["development", "staging"],
)
def test_rendered_cronjob_runs_every_twelve_hours_and_never_overlaps(
    extra: tuple[str, ...],
) -> None:
    resources = _render_staging(
        "--set", "backup.enabled=true", *extra, release_name="backup-cadence"
    )
    cronjobs = [
        resource
        for resource in resources
        if resource.get("kind") == "CronJob"
        and resource["metadata"]["name"].endswith("-db-backup")
    ]
    assert len(cronjobs) == 1
    spec = cronjobs[0]["spec"]
    assert spec["schedule"] == SCHEDULE
    assert spec["concurrencyPolicy"] == "Forbid"
    # The CronJob has no time zone of its own; the runbooks say so.
    assert "timeZone" not in spec
    assert spec["startingDeadlineSeconds"] == 900
    assert spec["successfulJobsHistoryLimit"] == HISTORY_LIMIT
    assert spec["failedJobsHistoryLimit"] == HISTORY_LIMIT
    assert spec["jobTemplate"]["spec"]["ttlSecondsAfterFinished"] == SECONDS_PER_DAY


def test_schedule_stays_overridable_through_values() -> None:
    resources = _render_staging(
        "--set-string",
        "global.environment=development",
        "--set",
        "backup.enabled=true",
        "--set-string",
        "backup.schedule=30 6 * * *",
        release_name="backup-cadence-override",
    )
    cronjob = next(item for item in resources if item.get("kind") == "CronJob")
    assert cronjob["spec"]["schedule"] == "30 6 * * *"


def test_compose_files_define_no_scheduled_backup() -> None:
    compose_files = sorted(ROOT.glob("docker-compose*.yml"))
    assert compose_files
    for compose_file in compose_files:
        # Compose's `!reset` and `!override` tags only mark merge behaviour.
        source = compose_file.read_text(encoding="utf-8")
        document = yaml.safe_load(source.replace("!override", "").replace("!reset", ""))
        services = document.get("services") or {}
        for name, service in services.items():
            assert "backup" not in name, f"{compose_file.name}: {name}"
            launch = " ".join(
                str(service.get(key, "")) for key in ("command", "entrypoint", "image")
            )
            assert "pg_dump" not in launch, f"{compose_file.name}: {name}"
            assert "backup_db" not in launch, f"{compose_file.name}: {name}"


def test_backup_runbook_states_the_cadence_for_helm_and_compose() -> None:
    cadence = _section(BACKUP_RUNBOOK.read_text(encoding="utf-8"), "Backup cadence")
    assert f"Owner decision ({DECISION})" in cadence
    assert "backed up every 12 hours, in Compose and in Helm" in cadence
    assert f"`{SCHEDULE}`" in cadence
    assert (
        "`backup.successfulJobsHistoryLimit` and `backup.failedJobsHistoryLimit` stay 3"
        in cadence
    )
    assert "`ttlSecondsAfterFinished` (24 hours) deletes finished Jobs" in cadence
    assert "long-term history lives in the collected Job logs" in cadence
    assert "same three days" not in cadence
    assert "sets no `timeZone`" in cadence
    assert "no scheduler and no scheduled backup service" in cadence
    assert "at least every 12 hours" in cadence


@pytest.mark.parametrize("guide", DEPLOY_GUIDES, ids=lambda path: path.name)
def test_deployment_guides_state_the_schedule_and_the_compose_duty(guide: Path) -> None:
    text = guide.read_text(encoding="utf-8")
    assert f'backup.schedule: "{SCHEDULE}"' in text
    assert DECISION in text
    assert "runbooks/database-backup-restore.md#backup-cadence" in text


def test_restore_drill_runbook_records_the_cadence_as_decided() -> None:
    text = DRILL_RUNBOOK.read_text(encoding="utf-8")
    decisions = _section(text, "Decisions")
    assert f"Cadence (owner decision, {DECISION})" in decisions
    assert "every 12 hours" in decisions
    assert f"`{SCHEDULE}`" in decisions
    proposals = _section(text, "Proposals awaiting an owner decision")
    assert "**Cadence.**" not in proposals
    assert "Reference dataset" in proposals
    assert "Live snapshot mode" in proposals
    # The drill assesses the decided cadence unless told otherwise.
    assert "| `--backup-interval-hours` | 12 |" in text
    assert "No document defines that dataset or the backup cadence" not in text
