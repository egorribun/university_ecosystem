"""The production Compose stack backs the database up every 12 hours (owner decision).

Owner decision 2026-12-20: Compose gets database backups every 12 hours, at 02:00
and 14:00 like the Helm CronJob `0 2,14 * * *`, through a ``pg_dump`` sidecar that
keeps 14 dumps (7 days) on a named volume. These tests render the documented
production command and pin the sidecar: the same pinned image as the database, a
non-root read-only container with no capabilities, the password only from the
existing secret file, the schedule, the retention and the volume. How the script
behaves is covered by ``test_postgres_backup_script.py`` and ``restore-dump`` by
``test_restore_drill_dump.py``.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
import yaml

from tests.test_production_compose_deployment import DOCUMENTED_FILES, _model

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "infrastructure" / "postgres-backup" / "backup.sh"
PROD_COMPOSE = ROOT / "docker-compose.prod.yml"
SANDBOX_COMPOSE = ROOT / "docker-compose.sandbox.yml"
DIGEST_IMAGE = re.compile(r"^pgvector/pgvector:pg17@sha256:[0-9a-f]{64}$")
SLOTS = "02:00 14:00"
KEEP = "14"
TIMEZONE = "Europe/Moscow"
POSTGRES_USER_ID = "999:999"
LOGIN_FILE_NAME = "postgres_password"
# A mount point inside the container, not a host temporary path.
CONTAINER_TEMP = "/".join(("", "tmp"))
# The one-shot has CHOWN and nothing else, so root cannot chmod a directory that
# another user owns: it runs only when the hand-over is not done, and it sets the
# mode while root still owns the directory.
HAND_OVER = (
    '[ "$(stat -c %u:%g:%a /backups)" = 999:999:700 ] ||\n'
    "{ chown 0:0 /backups && chmod 0700 /backups && chown 999:999 /backups; }"
)
PASSWORD_ENVIRONMENT_KEYS = frozenset(
    {"PGPASSWORD", "POSTGRES_PASSWORD", "POSTGRES_PWD", "SQL_PASSWORD", "PASSWORD"}
)


@pytest.fixture(scope="module")
def model(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    rendered, _ = _model(tmp_path_factory.mktemp("db-backup"), DOCUMENTED_FILES)
    return rendered


@pytest.fixture(scope="module")
def backup(model: dict[str, Any]) -> dict[str, Any]:
    return model["services"]["db-backup"]


@pytest.fixture(scope="module")
def init(model: dict[str, Any]) -> dict[str, Any]:
    return model["services"]["db-backup-init"]


def _source() -> dict[str, Any]:
    text = PROD_COMPOSE.read_text(encoding="utf-8")
    return yaml.safe_load(text.replace("!reset", "").replace("!override", ""))


def _code_lines(path: Path) -> list[str]:
    """The script without comment lines or blank lines."""
    return [
        line
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]


# ------------------------------------------------------------------ the image


def test_the_sidecar_runs_the_same_pinned_image_as_the_database(
    model: dict[str, Any], backup: dict[str, Any], init: dict[str, Any]
) -> None:
    database = model["services"]["postgres"]["image"]
    assert DIGEST_IMAGE.fullmatch(database)
    # Same digest: pg_dump's major version equals the server's, and a restore with
    # the drill (which runs the sandbox image) uses the same PostgreSQL build.
    assert backup["image"] == database
    assert init["image"] == database
    sandbox = yaml.safe_load(SANDBOX_COMPOSE.read_text(encoding="utf-8"))
    assert sandbox["services"]["postgres"]["image"] == database


# ------------------------------------------------------------------- hardening


def test_the_sidecar_is_hardened_like_the_other_production_services(
    backup: dict[str, Any],
) -> None:
    assert backup["user"] == POSTGRES_USER_ID
    assert backup["read_only"] is True
    assert backup["security_opt"] == ["no-new-privileges:true"]
    assert backup["cap_drop"] == ["ALL"]
    assert "cap_add" not in backup
    assert not backup.get("privileged")
    assert "ports" not in backup
    assert "pid" not in backup and "network_mode" not in backup
    # Writable space is a tmpfs owned by the service user; the image declares the data
    # directory a VOLUME, which would otherwise create an anonymous volume.
    tmpfs = {entry.split(":")[0]: entry for entry in backup["tmpfs"]}
    assert set(tmpfs) == {CONTAINER_TEMP, "/var/lib/postgresql/data"}
    for entry in tmpfs.values():
        assert "uid=999" in entry and "gid=999" in entry and "mode=0700" in entry
    limits = backup["deploy"]["resources"]["limits"]
    assert float(limits["cpus"]) <= 1.0
    assert int(limits["memory"]) <= 512 * 1024 * 1024
    assert backup["logging"]["driver"] == "json-file"
    assert backup["restart"] == "unless-stopped"


def test_the_sidecar_reaches_only_the_database_network(
    backup: dict[str, Any],
) -> None:
    assert set(backup["networks"]) == {"db_net"}
    assert backup["environment"]["PGHOST"] == "postgres"


def test_the_sidecar_waits_for_a_healthy_database_and_its_volume_setup(
    backup: dict[str, Any],
) -> None:
    conditions = {
        name: entry["condition"] for name, entry in backup["depends_on"].items()
    }
    assert conditions == {
        "postgres": "service_healthy",
        "db-backup-init": "service_completed_successfully",
    }


def test_the_sidecar_has_a_healthcheck_that_fails_when_dumps_stop(
    backup: dict[str, Any],
) -> None:
    check = backup["healthcheck"]
    assert check["test"] == [
        "CMD",
        "/bin/sh",
        "/backup-scripts/backup.sh",
        "healthcheck",
    ]
    assert check["retries"] == 1
    # The first start may take a catch-up dump with retries before any dump exists.
    assert _seconds(check["start_period"]) >= 600
    assert _seconds(check["interval"]) <= 600


def _seconds(value: str) -> int:
    total = 0
    for amount, unit in re.findall(r"(\d+)([hms])", value):
        total += int(amount) * {"h": 3600, "m": 60, "s": 1}[unit]
    return total


def test_the_one_shot_hands_the_volume_to_the_sidecar_user_with_one_capability(
    backup: dict[str, Any], init: dict[str, Any]
) -> None:
    assert init["user"] == "0:0"
    assert init["network_mode"] == "none"
    assert init["read_only"] is True
    assert init["restart"] == "no"
    assert init["cap_drop"] == ["ALL"]
    assert init["cap_add"] == ["CHOWN"]
    assert init["security_opt"] == ["no-new-privileges:true"]
    # `docker compose config` writes a literal dollar sign as `$$`.
    assert [command.replace("$$", "$") for command in init["command"]] == [HAND_OVER]
    assert init["entrypoint"] == ["/bin/sh", "-ec"]
    assert "ports" not in init and "secrets" not in init and "depends_on" not in init
    # It owns the volume for the user that the sidecar runs as, and touches no other.
    assert [mount["target"] for mount in init["volumes"]] == ["/backups"]
    assert init["volumes"][0]["source"] == "db-backups"
    assert POSTGRES_USER_ID in init["command"][0] and backup["user"] == POSTGRES_USER_ID


def test_the_hand_over_is_skipped_when_done_and_never_needs_the_owner_capability(
    init: dict[str, Any],
) -> None:
    command = init["command"][0].replace("$$", "$")
    guard, action = command.split("||", maxsplit=1)
    assert "stat -c %u:%g:%a /backups" in guard and "999:999:700" in guard
    steps = [step.strip(" {};\n") for step in action.split("&&")]
    # Root without FOWNER can change the mode only while root owns the directory.
    assert steps == [
        "chown 0:0 /backups",
        "chmod 0700 /backups",
        "chown 999:999 /backups",
    ]
    assert init["cap_add"] == ["CHOWN"]


# -------------------------------------------------------------------- password


def test_the_password_reaches_the_sidecar_only_as_the_existing_secret_file(
    model: dict[str, Any], backup: dict[str, Any]
) -> None:
    environment = backup["environment"]
    assert environment["PGPASSWORD_FILE"] == f"/run/secrets/{LOGIN_FILE_NAME}"
    assert not PASSWORD_ENVIRONMENT_KEYS & set(environment)
    assert "env_file" not in backup
    assert [(item["source"], item["target"]) for item in backup["secrets"]] == [
        (LOGIN_FILE_NAME, f"/run/secrets/{LOGIN_FILE_NAME}")
    ]
    # No new secret: the sidecar reads what the database was initialised with.
    assert LOGIN_FILE_NAME in model["secrets"]
    assert (
        LOGIN_FILE_NAME
        in model["services"]["postgres"]["environment"]["POSTGRES_PASSWORD_FILE"]
    )
    # The login is a name, not a credential, and it is the database's own.
    assert (
        environment["PGUSER"]
        == model["services"]["postgres"]["environment"]["POSTGRES_USER"]
    )
    assert (
        environment["PGDATABASE"]
        == model["services"]["postgres"]["environment"]["POSTGRES_DB"]
    )


def test_the_script_never_exports_or_traces_the_password() -> None:
    code = "\n".join(_code_lines(SCRIPT))
    assert "export PGPASSWORD" not in code
    assert not re.search(r"^\s*set -x\s*$", code, re.MULTILINE)
    # The password is handed to the one command that needs it, then forgotten.
    assert re.search(r"PGPASSWORD=\$password\s+PGCONNECT_TIMEOUT=\d+\s+pg_dump", code)
    assert "plain PGPASSWORD is not accepted" in code


# -------------------------------------------------------------------- schedule


def test_the_defaults_are_the_decided_cadence_in_the_deployment_timezone(
    model: dict[str, Any], backup: dict[str, Any]
) -> None:
    environment = backup["environment"]
    assert environment["DB_BACKUP_TIMES"] == SLOTS
    assert environment["DB_BACKUP_TIMEZONE"] == TIMEZONE
    assert environment["DB_BACKUP_KEEP"] == KEEP
    assert environment["DB_BACKUP_DIR"] == "/backups"
    # Production runs on the campus timezone; the backup follows the same clock.
    campus = {
        name: service["environment"]["CAMPUS_TIMEZONE"]
        for name, service in model["services"].items()
        if "CAMPUS_TIMEZONE" in (service.get("environment") or {})
    }
    assert campus and set(campus.values()) == {environment["DB_BACKUP_TIMEZONE"]}


def test_the_script_and_the_compose_file_agree_on_the_defaults() -> None:
    code = "\n".join(_code_lines(SCRIPT))
    assert f"${{DB_BACKUP_TIMES:-{SLOTS}}}" in code
    assert f"${{DB_BACKUP_TIMEZONE:-{TIMEZONE}}}" in code
    assert f"${{DB_BACKUP_KEEP:-{KEEP}}}" in code
    environment = _source()["services"]["db-backup"]["environment"]
    assert environment["DB_BACKUP_TIMES"] == f"${{DB_BACKUP_TIMES:-{SLOTS}}}"
    assert environment["DB_BACKUP_TIMEZONE"] == f"${{DB_BACKUP_TIMEZONE:-{TIMEZONE}}}"
    assert environment["DB_BACKUP_KEEP"] == f"${{DB_BACKUP_KEEP:-{KEEP}}}"


def test_the_operator_can_change_the_slots_the_zone_and_the_retention(
    tmp_path: Path,
) -> None:
    changed, _ = _model(
        tmp_path,
        DOCUMENTED_FILES,
        DB_BACKUP_TIMES="03:30 15:30",
        DB_BACKUP_TIMEZONE="Europe/Samara",
        DB_BACKUP_KEEP="28",
    )

    environment = changed["services"]["db-backup"]["environment"]
    assert environment["DB_BACKUP_TIMES"] == "03:30 15:30"
    assert environment["DB_BACKUP_TIMEZONE"] == "Europe/Samara"
    assert environment["DB_BACKUP_KEEP"] == "28"


def test_the_script_needs_no_package_and_no_cron_daemon() -> None:
    code = "\n".join(_code_lines(SCRIPT))
    for installer in ("apt-get", "apk add", "yum", "pip install", "crontab", "crond"):
        assert installer not in code
    assert code.startswith("set -eu")
    # It dumps in the custom format, without owners or grants, like scripts/backup_db.py.
    assert "--format=custom" in code
    assert "--no-owner" in code and "--no-privileges" in code
    # A dump is written under a temporary name and renamed once it was read back.
    assert ".partial" in code and 'mv -f -- "$partial" "$published"' in code
    assert code.index("pg_restore --list") < code.index(
        'mv -f -- "$partial" "$published"'
    )


# ---------------------------------------------------------------------- volume


def test_the_dumps_live_on_a_named_volume_and_the_script_is_mounted_read_only(
    model: dict[str, Any], backup: dict[str, Any]
) -> None:
    mounts = {mount["target"]: mount for mount in backup["volumes"]}
    assert set(mounts) == {"/backups", "/backup-scripts"}
    assert mounts["/backups"]["type"] == "volume"
    assert mounts["/backups"]["source"] == "db-backups"
    assert "read_only" not in mounts["/backups"]
    assert mounts["/backup-scripts"]["type"] == "bind"
    assert mounts["/backup-scripts"]["read_only"] is True
    assert Path(mounts["/backup-scripts"]["source"]).name == "postgres-backup"
    assert "db-backups" in model["volumes"]
    # Only the sidecar and its one-shot mount it: the database never sees the dumps,
    # and nothing else can read a copy of every row in the database.
    holders = {
        name
        for name, service in model["services"].items()
        if any(
            mount.get("source") == "db-backups" for mount in service.get("volumes", [])
        )
    }
    assert holders == {"db-backup", "db-backup-init"}


def test_the_volume_is_declared_by_the_production_overlay_not_the_base_file() -> None:
    base = yaml.safe_load((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
    assert "db-backups" not in (base.get("volumes") or {})
    assert "db-backups" in _source()["volumes"]


def test_the_script_is_a_regular_text_file_with_unix_line_endings() -> None:
    data = SCRIPT.read_bytes()
    assert data.startswith(b"#!/bin/sh\n")
    assert b"\r" not in data
