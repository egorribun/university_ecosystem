"""Checks and restore commands for ``restore_drill restore-dump``.

``restore-dump`` restores one custom-format dump of the application database into
a PostgreSQL server that the drill starts for the purpose, and then checks what
came back. The dump is the file that the Compose ``db-backup`` service writes next
to a ``.sha256`` file (see ``docs/runbooks/database-backup-restore.md``), or any
archive made with ``pg_dump --format=custom --no-owner --no-privileges``. This
module holds the parts that need no Docker daemon: reading the checksum file,
the restore commands and the checks on the restored database. The orchestration
(containers, stages, report, cleanup) lives in ``restore_drill``.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any

from scripts import backup_db
from scripts import restore_drill_checks as checks
from scripts import restore_drill_io as drill_io
from scripts import restore_drill_targets as targets

ALEMBIC_TABLE = "alembic_version"
SCOPE = (
    "one dump file restored into a disposable local PostgreSQL container created "
    "by this run; not evidence about the production host, its data volume or its "
    "infrastructure"
)
# The restore flags are those of ``scripts/backup_db.py restore``.
RESTORE_FLAGS: tuple[str, ...] = ("--exit-on-error", "--no-owner", "--no-privileges")
# The dump carries no owners. Production's schema belongs to the migration role
# (infrastructure/postgres-roles), so the restore runs as that role and the restored
# objects are owned by it, not by the bootstrap login of the disposable server.
MIGRATOR_ROLE = "ue_migrator"
_CHECKSUM_LINE = re.compile(r"(?P<digest>[0-9a-f]{64}) [ *](?P<name>[^\r\n/\\]+)")
_MAX_SHOWN_TABLES = 5

# What this command cannot show. ``restore_drill_checks.NOT_MEASURED`` describes the
# paired drill (synthetic writer, object store); this is the list for one dump.
NOT_MEASURED: tuple[str, ...] = (
    "RPO: a dump holds nothing written after it was taken, so the data lost in a "
    "failure is the age of the newest dump at that moment (up to one backup "
    "interval while backups succeed, more after a failed slot)",
    "that the file came from the production database: the drill restores any "
    "archive it is given",
    "uploaded files: they live in object storage, not in the database dump",
    "application runtime roles and grants (the dump is made with --no-owner "
    "--no-privileges; the objects are restored owned by the migration role)",
    "databases other than the one dumped (identity and workflow stores)",
    "application services start, DNS, ingress and TLS",
    "transfer time from a remote copy of the dump (the drill reads a local file)",
    "detection, escalation and the decision to start recovery",
)


def known_revisions(script_directory: Any) -> list[str]:
    """Every Alembic revision of the repository, from the oldest to the head."""
    return sorted(str(item.revision) for item in script_directory.walk_revisions())


def check_dump_file(dump: Path) -> list[checks.CheckResult]:
    """The file is a readable regular file and matches its ``.sha256`` file."""
    sidecar = dump.with_name(f"{dump.name}.sha256")
    try:
        size = dump.stat().st_size
        digest = backup_db.sha256_file(dump)
    except OSError as error:
        return [
            checks.CheckResult(
                "dump_file_readable", False, f"cannot read the file: {_reason(error)}"
            )
        ]
    results = [
        checks.CheckResult("dump_file_readable", size > 0, f"{size} bytes"),
    ]
    results.append(_compare_checksum(dump.name, digest, sidecar))
    return results


def _reason(error: OSError) -> str:
    """Why a file could not be read, without the path."""
    return error.strerror or type(error).__name__


def _compare_checksum(name: str, digest: str, sidecar: Path) -> checks.CheckResult:
    label = "dump_checksum_matches"
    try:
        text = sidecar.read_text(encoding="utf-8")
    except OSError as error:
        return checks.CheckResult(
            label,
            False,
            f"no readable {sidecar.name} beside the dump ({_reason(error)}); copy it "
            "with the dump (or create it with sha256sum) so the copy can be verified",
        )
    match = _CHECKSUM_LINE.fullmatch(text.strip())
    if match is None:
        return checks.CheckResult(
            label, False, f"{sidecar.name} is not a `sha256sum` line"
        )
    if match["name"] != name:
        return checks.CheckResult(
            label, False, f"{sidecar.name} describes {match['name']}, not {name}"
        )
    matches = match["digest"] == digest
    return checks.CheckResult(
        label,
        matches,
        f"sha256 {digest[:12]}... "
        + ("equals" if matches else "differs from")
        + f" the value in {sidecar.name}",
    )


def restore_dump(runner: Callable[..., Any], database: str, dump: Path) -> None:
    """Read the archive back, create the database and the role, and restore into it.

    ``runner`` is the drill's container tool runner: it runs the PostgreSQL client
    tools inside the disposable server, so the client matches the server version.
    """
    listing = runner(["pg_restore", "--list", str(dump)])
    if listing.returncode != 0:
        raise targets.DrillError("the file is not a readable pg_dump archive")
    created = runner(["createdb", database], env={"PGDATABASE": "postgres"})
    if created.returncode != 0:
        raise targets.DrillError("the restore database could not be created")
    # The restoring role must exist and may create extensions, like production's.
    role = runner(
        ["createuser", "--no-password", "--no-login", "--superuser", MIGRATOR_ROLE],
        env={"PGDATABASE": "postgres"},
    )
    if role.returncode != 0:
        raise targets.DrillError("the migration role could not be created")
    restored = runner(
        [
            "pg_restore",
            *RESTORE_FLAGS,
            "--dbname",
            database,
            f"--role={MIGRATOR_ROLE}",
            str(dump),
        ],
        env={"PGDATABASE": database},
    )
    if restored.returncode != 0:
        raise targets.DrillError("pg_restore failed")


class RestoredFacts:
    """What the restored database holds: revisions and exact row counts."""

    def __init__(self, revisions: Sequence[str], counts: Mapping[str, int]) -> None:
        self.revisions = list(revisions)
        self.counts = dict(counts)


def read_restored(connection: Any) -> RestoredFacts:
    """The first reads of the restored database; a missing table fails the stage."""
    return RestoredFacts(
        drill_io.read_alembic_revisions(connection),
        drill_io.read_table_counts(connection),
    )


def require_data(facts: RestoredFacts) -> None:
    """The probe of the usable-service stage: at least one table holds a row."""
    if not any(
        count > 0 for table, count in facts.counts.items() if table != ALEMBIC_TABLE
    ):
        raise targets.DrillError("the restored database answered but holds no rows")


def check_restored(
    facts: RestoredFacts,
    *,
    known: Sequence[str],
    heads: Sequence[str],
) -> list[checks.CheckResult]:
    """Revision, schema and data checks on the restored database."""
    return [
        _check_revision(facts.revisions, known, heads),
        _check_schema(facts.counts),
        _check_data(facts.counts),
    ]


def _check_revision(
    restored: Sequence[str], known: Sequence[str], heads: Sequence[str]
) -> checks.CheckResult:
    label = "alembic_revision_known"
    if not restored:
        return checks.CheckResult(label, False, "the dump holds no Alembic revision")
    unknown = sorted(set(restored) - set(known))
    if unknown:
        return checks.CheckResult(
            label,
            False,
            f"restored={sorted(restored)} is not in this repository's history: "
            "the dump comes from another version or another database",
        )
    if set(restored) == set(heads):
        state = "at the repository head"
    else:
        state = (
            f"behind the repository head {sorted(heads)}: the migrations service "
            "upgrades it when the stack starts"
        )
    return checks.CheckResult(label, True, f"restored={sorted(restored)} {state}")


def _check_schema(counts: Mapping[str, int]) -> checks.CheckResult:
    tables = sorted(table for table in counts if table != ALEMBIC_TABLE)
    return checks.CheckResult(
        "schema_present",
        bool(tables),
        f"{len(tables)} application tables restored",
    )


def _check_data(counts: Mapping[str, int]) -> checks.CheckResult:
    filled = {
        table: count
        for table, count in counts.items()
        if table != ALEMBIC_TABLE and count > 0
    }
    largest = sorted(filled.items(), key=lambda item: (-item[1], item[0]))
    shown = ", ".join(
        f"{table}={count}" for table, count in largest[:_MAX_SHOWN_TABLES]
    )
    return checks.CheckResult(
        "rows_present",
        bool(filled),
        f"{len(filled)} tables hold {sum(filled.values())} rows"
        + (f"; largest: {shown}" if shown else ""),
    )
