"""Contract for the database backup cadence: every 12 hours (owner decision 2026-12-17).

Two scheduled backups exist and they must agree. The Helm backup CronJob's default
schedule runs twice a day, 12 hours apart. The production Compose stack runs the
``db-backup`` pg_dump sidecar (owner decision 2026-12-20) at the same two slots, 02:00
and 14:00, and keeps 14 dumps, which is 7 days; since owner decision 2026-12-22 the
``backup-agent`` service adds the uploaded files on the same slots. The Job history limits and the
24-hour Job TTL are not part of the decision and stay as they were: the TTL bounds how
long finished Jobs stay visible, and the long-term history lives in the Job logs and
the bucket objects. These tests pin the chart, the sidecar's slots against the chart,
the restore drill's default interval and the places that document the cadence.
"""

from __future__ import annotations

import asyncio
import os
import re
from itertools import pairwise
from pathlib import Path
from typing import Any

import pytest
import yaml

from scripts import restore_drill
from tests.test_ci_fail_closed import _bash
from tests.test_helm_staging_contract import _render_staging, _values

ROOT = Path(__file__).resolve().parents[1]
CHART = ROOT / "charts" / "university-ecosystem"
SCHEDULE = "0 2,14 * * *"
CADENCE_HOURS = 12
HISTORY_LIMIT = 3
SECONDS_PER_DAY = 24 * 60 * 60
DECISION = "2026-12-17"
COMPOSE_DECISION = "2026-12-20"
COMPOSE_KEEP = 14
COMPOSE_FILE = ROOT / "docker-compose.prod.yml"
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
    assert spec["jobTemplate"]["spec"]["activeDeadlineSeconds"] == 3600
    assert (
        0 < spec["jobTemplate"]["spec"]["activeDeadlineSeconds"] < CADENCE_HOURS * 3600
    )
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


async def _run_script(command: list[str], env: dict[str, str]) -> tuple[int, str]:
    process = await asyncio.create_subprocess_exec(
        *command,
        env=env,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await asyncio.wait_for(process.communicate(), timeout=30)
    assert process.returncode is not None
    return process.returncode, stderr.decode("utf-8", errors="replace")


@pytest.mark.parametrize(
    ("url", "argument", "password"),
    [
        (
            "postgresql://ue_backup:p%40ss%25w\\d:x@db.internal:5432/app?sslmode=require",
            "postgresql://ue_backup@db.internal:5432/app?sslmode=require",
            "p@ss%w\\d:x",
        ),
        (
            "postgresql://ue_backup@db.internal/app",
            "postgresql://ue_backup@db.internal/app",
            "",
        ),
        (
            "postgresql://db.internal/app?user=ue_backup",
            "postgresql://db.internal/app?user=ue_backup",
            "",
        ),
        (
            "postgresql://db.internal:5432?user=ue_backup@tenant",
            "postgresql://db.internal:5432?user=ue_backup@tenant",
            "",
        ),
        (
            "postgresql://db.internal:5432?application_name=ops@backup",
            "postgresql://db.internal:5432?application_name=ops@backup",
            "",
        ),
    ],
    ids=[
        "password",
        "user-only",
        "no-userinfo",
        "query-user-at",
        "query-appname-at",
    ],
)
def test_rendered_dump_keeps_the_password_out_of_the_process_arguments(
    url: str, argument: str, password: str, tmp_path: Path
) -> None:
    resources = _render_staging(
        "--set-string",
        "global.environment=development",
        "--set",
        "backup.enabled=true",
        release_name="backup-arguments",
    )
    cronjob = next(item for item in resources if item.get("kind") == "CronJob")
    pod = cronjob["spec"]["jobTemplate"]["spec"]["template"]["spec"]
    dump = pod["initContainers"][0]
    interpreter, options = dump["command"]
    assert options == "-ec"
    # A file keeps the backslashes: Git Bash on Windows rewrites them in arguments.
    script = tmp_path / "dump.sh"
    script.write_text(dump["args"][0], encoding="utf-8", newline="\n")

    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    stub = bin_dir / "pg_dump"
    stub.write_text(
        "#!/bin/sh\n"
        'printf "%s\\n" "$@" > "$RECORD/arguments"\n'
        'printf "%s" "${PGPASSWORD-}" > "$RECORD/password"\n',
        encoding="utf-8",
        newline="\n",
    )
    stub.chmod(0o755)
    env = {
        key: os.environ[key]
        for key in ("SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR")
        if key in os.environ
    }
    env["PATH"] = f"{bin_dir}{os.pathsep}{os.environ['PATH']}"
    env["RECORD"] = tmp_path.as_posix()
    env["DATABASE_URL"] = url

    returncode, stderr = asyncio.run(
        _run_script([_bash(), "-e", script.as_posix()], env)
    )

    assert returncode == 0, stderr
    arguments = (tmp_path / "arguments").read_text(encoding="utf-8").splitlines()
    assert arguments == [
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        "--file=/backup/database.dump",
        argument,
    ]
    assert (tmp_path / "password").read_text(encoding="utf-8") == password
    # The script is Bash: the image's /bin/sh is dash, which has no `[[`.
    assert interpreter == "/bin/bash"


def _compose_services(compose_file: Path) -> dict[str, Any]:
    # Compose's `!reset` and `!override` tags only mark merge behaviour.
    source = compose_file.read_text(encoding="utf-8")
    document = yaml.safe_load(source.replace("!override", "").replace("!reset", ""))
    return document.get("services") or {}


def _compose_default(value: str) -> str:
    """The default of a ``${NAME:-default}`` interpolation."""
    match = re.fullmatch(r"\$\{[A-Z_]+:-([^}]*)\}", value)
    assert match is not None, value
    return match.group(1)


def _compose_slots(times: str) -> list[tuple[int, int]]:
    return sorted(
        (int(hour), int(minute))
        for hour, minute in (item.split(":") for item in times.split())
    )


def test_only_the_production_compose_file_defines_a_backup_service() -> None:
    compose_files = sorted(ROOT.glob("docker-compose*.yml"))
    assert COMPOSE_FILE in compose_files
    for compose_file in compose_files:
        for name, service in _compose_services(compose_file).items():
            launch = " ".join(
                str(service.get(key, "")) for key in ("command", "entrypoint")
            )
            if compose_file == COMPOSE_FILE and name in {
                "db-backup",
                "db-backup-init",
                "backup-agent",
            }:
                continue
            # Overlays only add settings to the agent: its TLS trust in the
            # production TLS stack, and the off-host store.
            if name == "backup-agent" and compose_file.name in {
                "docker-compose.prod-tls.yml",
                "docker-compose.backup-offhost.yml",
            }:
                assert "image" not in service and not launch.strip(), launch
                continue
            assert "backup" not in name, f"{compose_file.name}: {name}"
            assert "pg_dump" not in launch, f"{compose_file.name}: {name}"
            assert "backup.sh" not in launch, f"{compose_file.name}: {name}"


def test_compose_sidecar_runs_at_the_helm_slots_and_keeps_seven_days(
    backup_values: dict[str, Any],
) -> None:
    helm_hours = _daily_run_hours(backup_values["schedule"])
    environment = _compose_services(COMPOSE_FILE)["db-backup"]["environment"]
    slots = _compose_slots(_compose_default(environment["DB_BACKUP_TIMES"]))
    # The same two slots on the clock, at the top of the hour.
    assert slots == [(hour, 0) for hour in helm_hours]
    assert _gaps_between_runs([hour for hour, _ in slots]) == [CADENCE_HOURS] * 2
    keep = int(_compose_default(environment["DB_BACKUP_KEEP"]))
    assert keep == COMPOSE_KEEP
    assert keep == 7 * len(slots)
    # Moscow time has no daylight saving, so the slots stay 12 hours apart.
    assert _compose_default(environment["DB_BACKUP_TIMEZONE"]) == "Europe/Moscow"
    # The two sidecar slots are inside the 24-hour RPO target with the 12-hour cadence.
    assert CADENCE_HOURS * 2 <= restore_drill.checks.RPO_TARGET_SECONDS / 3600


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
    # Compose: the sidecar of the 2026-12-20 decision, no longer an operator duty.
    assert "runs the `db-backup` and `backup-agent`" in cadence
    assert f"(owner decisions {COMPOSE_DECISION} and 2026-12-22" in cadence
    assert "02:00 and 14:00 Moscow time" in cadence
    assert f"newest {COMPOSE_KEEP} rounds (7 days)" in cadence
    assert "#compose-database-backup-sidecar" in cadence
    assert "no scheduler and no scheduled backup service" not in cadence
    assert "at least every 12 hours" not in cadence
    assert "back up the application, SpiceDB and Temporal databases" in cadence
    assert "and the uploaded files" in cadence


def test_backup_runbook_documents_the_sidecar_restore_retention_and_off_host_copy() -> (
    None
):
    sidecar = _section(
        BACKUP_RUNBOOK.read_text(encoding="utf-8"), "Compose database backup sidecar"
    )
    assert f"Owner decision ({COMPOSE_DECISION})" in sidecar
    for name in ("DB_BACKUP_TIMES", "DB_BACKUP_TIMEZONE", "DB_BACKUP_KEEP"):
        assert f"`{name}`" in sidecar
    assert "`02:00 14:00`" in sidecar and "`Europe/Moscow`" in sidecar
    assert "| `DB_BACKUP_KEEP` | `14` |" in sidecar
    assert "Change the retention" in sidecar
    assert "Copy the dumps off the host" in sidecar and "docker compose" in sidecar
    assert "sha256sum -c" in sidecar
    assert "restore_drill restore-dump" in sidecar
    assert "Restore into the production stack" in sidecar
    assert "has not been rehearsed on the production" in sidecar
    assert "`ue_backup_db_password`" in sidecar
    assert "never from the environment" in sidecar
    # What the 2026-12-22 decision added, and what an operator must not assume.
    assert "`docker-compose.observability.yml`" not in sidecar
    assert "-f docker-compose.observability.yml" in sidecar
    # The metric is the completion time, and a refused backup has a way out.
    assert "When the newest successful backup completed" in sidecar
    assert "backup.sh accept university" in sidecar
    assert "scripts.backup_agent accept-files" in sidecar
    assert "`BackupFailed`" in sidecar
    assert "docker-compose.backup-offhost.yml" in sidecar
    assert "What can be inconsistent" in sidecar
    assert "datastore repair" in sidecar and "transaction-ids" in sidecar
    # The one-shot is idempotent, and a failed slot is retried until it succeeds.
    assert "every later `up` finds that done" in sidecar
    assert "no dump for the latest slot yet; trying again in N s" in sidecar
    assert "at most one hour" in sidecar
    # The restore runs as the migration role; the RPO is not counted twice.
    assert "--role=ue_migrator" in sidecar
    assert "needs no new variable" not in sidecar
    assert "plus the 12-hour interval" not in sidecar


@pytest.mark.parametrize("guide", DEPLOY_GUIDES, ids=lambda path: path.name)
def test_deployment_guides_state_the_schedule_and_the_compose_sidecar(
    guide: Path,
) -> None:
    text = guide.read_text(encoding="utf-8")
    assert f'backup.schedule: "{SCHEDULE}"' in text
    assert DECISION in text
    assert COMPOSE_DECISION in text
    assert "runbooks/database-backup-restore.md#backup-cadence" in text
    assert "runbooks/database-backup-restore.md#compose-database-backup-sidecar" in text
    assert "`db-backup`" in text and "DB_BACKUP_KEEP" in text
    assert "Compose has no backup scheduler" not in text
    for alert in ("BackupStale", "BackupFailed", "BackupMetricsMissing"):
        assert f"`{alert}`" in text
    assert "runbooks/database-backup-restore.md#a-refused-backup" in text


def test_restore_drill_runbook_records_the_cadence_as_decided() -> None:
    text = DRILL_RUNBOOK.read_text(encoding="utf-8")
    decisions = _section(text, "Decisions")
    assert f"Cadence (owner decision, {DECISION})" in decisions
    assert "every 12 hours" in decisions
    assert f"`{SCHEDULE}`" in decisions
    assert f"Compose backups (owner decision, {COMPOSE_DECISION})" in decisions
    assert "`db-backup`" in decisions and "restore-dump" in decisions
    assert "Compose has no scheduled backup job" not in decisions
    proposals = _section(text, "Proposals awaiting an owner decision")
    assert "**Cadence.**" not in proposals
    assert "Reference dataset" in proposals
    assert "Live snapshot mode" in proposals
    # The drill assesses the decided cadence unless told otherwise.
    assert "| `--backup-interval-hours` | 12 |" in text
    assert "No document defines that dataset or the backup cadence" not in text
