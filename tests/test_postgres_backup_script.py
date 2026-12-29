"""Behaviour of the Compose database backup sidecar script.

``infrastructure/postgres-backup/backup.sh`` runs in the pinned PostgreSQL image.
These tests execute it with a POSIX shell against stub ``pg_dump``, ``pg_restore``,
``sleep`` and clock commands, so no database, container or real waiting is involved.
They pin the schedule arithmetic, the atomic publication of a dump, the retention
(never before a successful new dump), the retries and the failure visibility.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import textwrap
import time
import uuid
from collections.abc import Mapping
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "infrastructure" / "postgres-backup" / "backup.sh"
COMPOSE_FILE = ROOT / "docker-compose.prod.yml"
START_PROCESS = subprocess.Popen
DUMP_NAME = re.compile(r"^university-\d{8}T\d{6}Z\.dump$")
SECONDS_PER_HOUR = 3600
DEFAULT_TIMES = "02:00 14:00"
# The order of one round: the application database first, then the services.
DATABASES = ("university", "spicedb", "temporal", "temporal_visibility")
SERVICE_DATABASES = " ".join(DATABASES[1:])

_PG_DUMP_STUB = """#!/bin/sh
count_file="$STUB_STATE/pg_dump.count"
count=$(cat "$count_file" 2>/dev/null || echo 0)
count=$((count + 1))
echo "$count" > "$count_file"
{
  printf 'password-env=%s\\n' "${PGPASSWORD-unset}"
  printf 'user=%s host=%s port=%s database=%s\\n' "$PGUSER" "$PGHOST" "$PGPORT" "$PGDATABASE"
  printf 'args=%s\\n' "$*"
} >> "$STUB_STATE/pg_dump.log"
if [ "$count" -le "${STUB_PG_DUMP_FAIL_FIRST:-0}" ]; then
  echo "pg_dump: error: stub failure $count" >&2
  exit 1
fi
if [ "$PGDATABASE" = "${STUB_PG_DUMP_FAIL_DATABASE-}" ]; then
  echo "pg_dump: error: stub failure for $PGDATABASE" >&2
  exit 1
fi
for argument do
  case "$argument" in --file=*) target=${argument#--file=} ;; esac
done
case "${STUB_PG_DUMP_MODE:-ok}" in
  empty) : > "$target" ;;
  *) printf 'PGDMP stub archive %s rows=%s churn=%s' "$count" "${STUB_ROWS:-100}" \
      "${STUB_CHURN:-0}" > "$target" ;;
esac
"""

# `--data-only` prints as many COPY rows as the stub archive says it holds.
_PG_RESTORE_STUB = r"""#!/bin/sh
echo "$*" >> "$STUB_STATE/pg_restore.log"
[ "${STUB_PG_RESTORE_FAIL:-0}" = 0 ] || exit 1
case " $* " in
  *" --data-only "*)
    [ "${STUB_COUNT_FAIL:-0}" = 0 ] || exit 1
    if [ "${STUB_COUNT_CUT:-0}" = 1 ]; then
      # pg_restore dies in the middle of a line.
      printf 'COPY public.stub (id) FROM stdin;\n0\n1'
      exit 1
    fi
    for archive do :; done
    rows=$(sed -n 's/.* rows=\([0-9]*\).*/\1/p' "$archive")
    echo 'COPY public.stub (id) FROM stdin;'
    row=0
    while [ "$row" -lt "${rows:-0}" ]; do
      echo "$row"
      row=$((row + 1))
    done
    printf '%s\n' '\.'
    churn=$(sed -n 's/.* churn=\([0-9]*\).*/\1/p' "$archive")
    echo 'COPY public.relation_tuple_transaction (xid) FROM stdin;'
    row=0
    while [ "$row" -lt "${churn:-0}" ]; do
      echo "$row"
      row=$((row + 1))
    done
    printf '%s\n' '\.'
    ;;
esac
"""

# The identity of the database: cluster and database identifiers.
_PSQL_STUB = """#!/bin/sh
echo "${STUB_IDENTITY:-7000000000000000001:16384}"
"""

# Git for Windows ships no flock; the stub also lets a test hold the lock.
_FLOCK_STUB = """#!/bin/sh
echo "$*" >> "$STUB_STATE/flock.log"
[ "${STUB_FLOCK_BUSY:-0}" = 0 ] || exit 1
"""

# The nap is stubbed: record the request, and stop the script after the limit by the
# TERM that `docker stop` would send, which the loop must handle as a clean stop.
_SLEEP_STUB = """#!/bin/sh
echo "$1" >> "$STUB_STATE/sleep.log"
if [ -n "${STUB_SLEEP_LIMIT-}" ]; then
  calls=$(wc -l < "$STUB_STATE/sleep.log")
  [ "$calls" -lt "$STUB_SLEEP_LIMIT" ] || kill -TERM "$PPID"
fi
exit 0
"""

# Only the local-clock request (+'%-H %-M %-S') is answered from a queue; every
# other date call reaches the real command.
_DATE_STUB = """#!/bin/sh
case "$*" in
  *%-H*)
    line=$(head -n 1 "$STUB_STATE/clock.queue")
    if [ "$(wc -l < "$STUB_STATE/clock.queue")" -gt 1 ]; then
      tail -n +2 "$STUB_STATE/clock.queue" > "$STUB_STATE/clock.next"
      mv "$STUB_STATE/clock.next" "$STUB_STATE/clock.queue"
    fi
    echo "$line"
    ;;
  *)
    for real in /usr/bin/date /bin/date; do
      [ -x "$real" ] && exec "$real" "$@"
    done
    exit 127
    ;;
esac
"""

# A POSIX shell may put its own coreutils in front of PATH while it starts (Git for
# Windows does, every time it is launched), which would hide the stub clock and sleep.
# The wrapper puts the stub directory in front again and then reads the script into
# that same shell, so nothing starts a second shell that could undo it.
_WRAPPER = 'PATH="$STUB_BIN:$PATH"; export PATH; script=$1; shift; . "$script"'
_RUN_TIMEOUT_SECONDS = 60
# The init one-shot's command, run through the same shell with `set -e` like
# `/bin/sh -ec`; the stat/chown/chmod stubs below stand in for the volume.
_SNIPPET_WRAPPER = 'PATH="$STUB_BIN:$PATH"; export PATH; set -e; eval "$1"'

# Each directory's "uid:gid:mode" lives in <name>.state. The one-shot holds CHOWN
# only, so a mode change is refused unless root owns the directory (no FOWNER).
_STAT_STUB = """#!/bin/sh
echo "stat $*" >> "$STUB_STATE/hand-over.log"
cat "$STUB_STATE/${3#/}.state"
"""
_CHOWN_STUB = """#!/bin/sh
echo "chown $*" >> "$STUB_STATE/hand-over.log"
state="$STUB_STATE/${2#/}.state"
IFS=: read -r owner group mode < "$state"
echo "${1%%:*}:${1#*:}:$mode" > "$state"
"""
_CHMOD_STUB = """#!/bin/sh
echo "chmod $*" >> "$STUB_STATE/hand-over.log"
state="$STUB_STATE/${2#/}.state"
IFS=: read -r owner group mode < "$state"
if [ "$owner" != 0 ]; then
  echo "chmod: changing permissions of '$2': Operation not permitted" >&2
  exit 1
fi
echo "$owner:$group:${1#0}" > "$state"
"""
# The volumes of the one-shot and the owner each is handed to, mode 750.
_VOLUMES = {"backups": "999:999", "file-backups": "10001:999"}


def _posix_shell() -> str:
    git_sh = Path("C:/Program Files/Git/bin/sh.exe")
    shell = str(git_sh) if os.name == "nt" and git_sh.is_file() else shutil.which("sh")
    assert shell is not None, "a POSIX shell is required for the backup script contract"
    return shell


def _posix_path(path: Path) -> str:
    """Spell a path the way a Windows POSIX shell lists it in PATH (``/c/dir``)."""
    text = path.as_posix()
    if os.name == "nt" and len(text) > 2 and text[1] == ":":
        return f"/{text[0].lower()}{text[2:]}"
    return text


def _tool_path(shell: str) -> str:
    """The stub directory is prepended by the caller; coreutils come from here."""
    directories = [str(Path(shell).parent)]
    git_tools = Path("C:/Program Files/Git/usr/bin")
    if os.name == "nt" and git_tools.is_dir():
        directories.append(str(git_tools))
    directories.append(os.environ.get("PATH", ""))
    return os.pathsep.join(directories)


class Sandbox:
    """A backup directory, stub commands and one fake password file."""

    def __init__(self, tmp_path: Path) -> None:
        self.shell = _posix_shell()
        self.root = tmp_path
        self.backups = tmp_path / "backups"
        self.backups.mkdir()
        self.state = tmp_path / "state"
        self.state.mkdir()
        self.zoneinfo = tmp_path / "zoneinfo"
        (self.zoneinfo / "Europe").mkdir(parents=True)
        (self.zoneinfo / "Europe" / "Moscow").write_bytes(b"")
        # A random value, so the tests can prove it never reaches a log or argv.
        self.canary = "pw" + uuid.uuid4().hex
        self.password_file = tmp_path / "postgres_password"
        self.password_file.write_text(self.canary + "\r\n", encoding="utf-8")
        self.bin = tmp_path / "bin"
        self.bin.mkdir()
        for name, body in (
            ("pg_dump", _PG_DUMP_STUB),
            ("pg_restore", _PG_RESTORE_STUB),
            ("psql", _PSQL_STUB),
            ("flock", _FLOCK_STUB),
            ("sleep", _SLEEP_STUB),
            ("date", _DATE_STUB),
        ):
            stub = self.bin / name
            stub.write_text(body, encoding="utf-8", newline="\n")
            stub.chmod(0o755)
        self.environment: dict[str, str] = {
            "PATH": os.pathsep.join([str(self.bin), _tool_path(self.shell)]),
            "STUB_STATE": str(self.state),
            "PGUSER": "university",
            "PGDATABASE": "university",
            # One database, so the mechanics tests count one dump per round; the
            # tests of the whole set switch the service databases on.
            "DB_BACKUP_SERVICE_DATABASES": "",
            "PGPASSWORD_FILE": str(self.password_file),
            "DB_BACKUP_DIR": str(self.backups),
            "DB_BACKUP_ZONEINFO_DIR": str(self.zoneinfo),
            "DB_BACKUP_RETRY_DELAY_SECONDS": "7",
        }
        if "SYSTEMROOT" in os.environ:
            self.environment["SYSTEMROOT"] = os.environ["SYSTEMROOT"]

    def run(
        self, *arguments: str, **overrides: str | None
    ) -> subprocess.CompletedProcess[str]:
        environment = dict(self.environment)
        environment["STUB_BIN"] = _posix_path(self.bin)
        for name, value in overrides.items():
            if value is None:
                environment.pop(name, None)
            else:
                environment[name] = value
        return self._execute(
            [self.shell, "-c", _WRAPPER, "wrapper", str(SCRIPT), *arguments],
            environment,
        )

    def run_snippet(self, snippet: str) -> subprocess.CompletedProcess[str]:
        """Run shell text with the stub directory first on PATH, like `sh -ec`."""
        environment = dict(self.environment)
        environment["STUB_BIN"] = _posix_path(self.bin)
        return self._execute(
            [self.shell, "-c", _SNIPPET_WRAPPER, "wrapper", snippet], environment
        )

    def _execute(
        self, command: list[str], environment: dict[str, str]
    ) -> subprocess.CompletedProcess[str]:
        # Output goes to files, not pipes: a stray child that outlives a hung script
        # would otherwise keep a pipe open and block the test run forever.
        standard_output = self.root / "stdout.txt"
        standard_error = self.root / "stderr.txt"
        with (
            standard_output.open("w", encoding="utf-8") as out,
            standard_error.open("w", encoding="utf-8") as err,
        ):
            process = START_PROCESS(
                command,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=out,
                stderr=err,
            )
            try:
                returncode = process.wait(timeout=_RUN_TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired:
                process.kill()
                pytest.fail("the backup script did not finish")
        return subprocess.CompletedProcess(
            process.args,
            returncode,
            standard_output.read_text(encoding="utf-8"),
            standard_error.read_text(encoding="utf-8"),
        )

    def lines(self, name: str) -> list[str]:
        path = self.state / name
        return path.read_text(encoding="utf-8").splitlines() if path.exists() else []

    def dumps(self) -> list[str]:
        return sorted(
            path.name
            for path in self.backups.iterdir()
            if path.name.endswith(".dump") and not path.name.startswith(".")
        )

    def names(self) -> list[str]:
        return sorted(path.name for path in self.backups.iterdir())

    def add_dump(self, stamp: str, *, name: str = "university") -> str:
        dump = f"{name}-{stamp}.dump"
        (self.backups / dump).write_bytes(b"old dump " + stamp.encode())
        (self.backups / f"{dump}.sha256").write_text("sum  " + dump, encoding="utf-8")
        return dump

    def clock(self, *values: str) -> None:
        (self.state / "clock.queue").write_text(
            "\n".join(values) + "\n", encoding="utf-8", newline="\n"
        )

    def marker(self, age_seconds: int, *, database: str = "university") -> None:
        (self.backups / f".last-success-{database}").write_text(
            f"{int(time.time()) - age_seconds} {database}-old.dump\n",
            encoding="utf-8",
        )

    def result(self, database: str) -> str:
        text = (self.backups / f".last-result-{database}").read_text(encoding="utf-8")
        stamp, outcome = text.split()
        assert abs(int(stamp) - time.time()) < 120
        return outcome

    def dumped_databases(self) -> list[str]:
        """The databases pg_dump was asked for, in order."""
        return [
            line.rsplit("database=", 1)[1]
            for line in self.lines("pg_dump.log")
            if " database=" in line
        ]


@pytest.fixture
def sandbox(tmp_path: Path) -> Sandbox:
    return Sandbox(tmp_path)


def _seconds(value: str) -> int:
    hour, minute = value.split(":")
    return int(hour) * SECONDS_PER_HOUR + int(minute) * 60


@pytest.mark.parametrize(
    ("times", "now", "until_next", "since_last"),
    [
        (DEFAULT_TIMES, "00:00", "02:00", "14:00"),
        (DEFAULT_TIMES, "01:59", "02:00", "14:00"),
        (DEFAULT_TIMES, "02:00", "14:00", "02:00"),
        (DEFAULT_TIMES, "02:01", "14:00", "02:00"),
        (DEFAULT_TIMES, "13:59", "14:00", "02:00"),
        (DEFAULT_TIMES, "14:00", "02:00", "14:00"),
        (DEFAULT_TIMES, "23:59", "02:00", "14:00"),
        ("8:05 00:30", "00:10", "00:30", "08:05"),
        ("8:05 00:30", "08:05", "00:30", "08:05"),
        ("23:30", "23:30", "23:30", "23:30"),
    ],
)
def test_schedule_arithmetic_wraps_around_midnight(
    sandbox: Sandbox, times: str, now: str, until_next: str, since_last: str
) -> None:
    now_seconds = _seconds(now)
    until = sandbox.run(
        "seconds-until-next", str(now_seconds), DB_BACKUP_TIMES=times
    ).stdout.strip()
    since = sandbox.run(
        "seconds-since-last", str(now_seconds), DB_BACKUP_TIMES=times
    ).stdout.strip()

    def distance(slot: str) -> int:
        gap = (_seconds(slot) - now_seconds) % 86400
        return gap or 86400

    assert int(until) == distance(until_next)
    assert int(since) == (now_seconds - _seconds(since_last)) % 86400


def test_a_slot_that_is_exactly_now_counts_as_passed(sandbox: Sandbox) -> None:
    """A dump that ends within its own second must not trigger a second dump."""
    result = sandbox.run("seconds-until-next", str(_seconds("14:00")))
    assert result.stdout.strip() == str(12 * SECONDS_PER_HOUR)


@pytest.mark.parametrize(
    ("override", "message"),
    [
        ({"DB_BACKUP_TIMES": "25:00"}, "DB_BACKUP_TIMES"),
        ({"DB_BACKUP_TIMES": "02:60"}, "DB_BACKUP_TIMES"),
        ({"DB_BACKUP_TIMES": "2"}, "DB_BACKUP_TIMES"),
        ({"DB_BACKUP_TIMES": "  "}, "names no time"),
        ({"DB_BACKUP_TIMEZONE": "Mars/Olympus"}, "unknown time zone"),
        ({"DB_BACKUP_TIMEZONE": "../etc/passwd"}, "not a time zone name"),
        ({"DB_BACKUP_TIMEZONE": "/Europe/Moscow"}, "not a time zone name"),
        ({"DB_BACKUP_KEEP": "0"}, "DB_BACKUP_KEEP must be between"),
        ({"DB_BACKUP_KEEP": "many"}, "DB_BACKUP_KEEP must be a whole number"),
        ({"DB_BACKUP_ATTEMPTS": "0"}, "DB_BACKUP_ATTEMPTS must be between"),
        ({"PGDATABASE": "university; drop"}, "PGDATABASE"),
        ({"PGDATABASE": ""}, "PGDATABASE"),
        (
            {"DB_BACKUP_SERVICE_DATABASES": "spicedb temporal;x"},
            "DB_BACKUP_SERVICE_DATABASES must list plain database names",
        ),
        (
            {"DB_BACKUP_SERVICE_DATABASES": "spicedb university"},
            "database university is listed twice",
        ),
        ({"PGUSER": ""}, "PGUSER is required"),
        ({"PGPASSWORD_FILE": None}, "PGPASSWORD_FILE must name a readable file"),
        ({"PGPASSWORD_FILE": "/nonexistent/secret"}, "PGPASSWORD_FILE must name"),
        ({"DB_BACKUP_DIR": "/nonexistent/backups"}, "must be a writable directory"),
    ],
    ids=lambda value: str(value) if isinstance(value, str) else None,
)
def test_invalid_configuration_is_refused_before_anything_runs(
    sandbox: Sandbox, override: Mapping[str, str | None], message: str
) -> None:
    result = sandbox.run("once", **override)

    assert result.returncode == 64
    assert message in result.stderr
    assert sandbox.lines("pg_dump.log") == []
    assert sandbox.dumps() == []


def test_a_plain_password_in_the_environment_is_refused(sandbox: Sandbox) -> None:
    result = sandbox.run("once", PGPASSWORD=sandbox.canary)

    assert result.returncode == 64
    assert "plain PGPASSWORD is not accepted" in result.stderr
    assert sandbox.canary not in result.stdout + result.stderr
    assert sandbox.lines("pg_dump.log") == []


def test_an_empty_password_file_is_refused(sandbox: Sandbox) -> None:
    sandbox.password_file.write_text("\r\n", encoding="utf-8")

    result = sandbox.run("once")

    assert result.returncode == 64
    assert "the password file is empty" in result.stderr


def test_an_unknown_mode_is_refused(sandbox: Sandbox) -> None:
    result = sandbox.run("everything")

    assert result.returncode == 64
    assert "unknown mode" in result.stderr


def test_one_backup_publishes_a_verified_dump_a_checksum_and_a_marker(
    sandbox: Sandbox,
) -> None:
    result = sandbox.run("once")

    assert result.returncode == 0, result.stderr
    dumps = sandbox.dumps()
    assert len(dumps) == 1
    assert DUMP_NAME.fullmatch(dumps[0])
    dump = sandbox.backups / dumps[0]
    checksum = (sandbox.backups / f"{dumps[0]}.sha256").read_text(encoding="utf-8")
    assert checksum == f"{hashlib.sha256(dump.read_bytes()).hexdigest()}  {dumps[0]}\n"
    marker = (sandbox.backups / ".last-success-university").read_text(encoding="utf-8")
    stamp, name = marker.split()
    assert name == dumps[0]
    assert abs(int(stamp) - time.time()) < 120
    assert sandbox.result("university") == "ok"
    # Atomic publication: no temporary file survives, and the archive was read back.
    assert sandbox.names() == sorted(
        [
            dumps[0],
            f"{dumps[0]}.sha256",
            ".last-result-university",
            ".last-success-university",
            ".reference-university",
        ]
    )
    # The archive is read back while it still carries the temporary name, so a
    # corrupt dump is never published.
    listed, counted = sandbox.lines("pg_restore.log")
    assert listed.startswith("--list ")
    assert counted.startswith("--data-only --file=- ")
    assert listed.endswith(f"/.{dumps[0]}.partial")
    assert f"backup complete: {dumps[0]}" in result.stdout


def test_the_dump_is_a_custom_format_archive_without_owners_or_grants(
    sandbox: Sandbox,
) -> None:
    sandbox.run("once")

    log = sandbox.lines("pg_dump.log")
    assert "user=university host=postgres port=5432 database=university" in log
    arguments = next(line for line in log if line.startswith("args="))
    for flag in ("--format=custom", "--no-owner", "--no-privileges"):
        assert flag in arguments
    # The partial file is written beside the final name, so the rename is atomic.
    assert re.search(
        r"--file=\S*[/\\]\.university-\d{8}T\d{6}Z\.dump\.partial", arguments
    )


def test_the_password_is_read_from_the_file_and_never_logged_or_passed_as_argument(
    sandbox: Sandbox,
) -> None:
    result = sandbox.run("once")

    log = "\n".join(sandbox.lines("pg_dump.log"))
    assert f"password-env={sandbox.canary}\n" in log + "\n"
    assert "\r" not in log
    arguments = next(line for line in log.splitlines() if line.startswith("args="))
    assert sandbox.canary not in arguments
    assert sandbox.canary not in result.stdout + result.stderr
    assert sandbox.canary not in "\n".join(sandbox.names())


@pytest.mark.parametrize("keep", [1, 3, 14])
def test_retention_keeps_the_newest_dumps_and_only_those_it_wrote(
    sandbox: Sandbox, keep: int
) -> None:
    stamps = [f"202612{day:02d}T020000Z" for day in range(1, 17)]
    for stamp in stamps:
        sandbox.add_dump(stamp)
    manual = sandbox.add_dump("manual", name="university")
    other = sandbox.add_dump("20261201T020000Z", name="spicedb")
    (sandbox.backups / "notes.txt").write_text("keep me", encoding="utf-8")

    result = sandbox.run("once", DB_BACKUP_KEEP=str(keep))

    assert result.returncode == 0, result.stderr
    kept = [name for name in sandbox.dumps() if DUMP_NAME.fullmatch(name)]
    assert len(kept) == keep
    newest_old = [f"university-{stamp}.dump" for stamp in stamps][-(keep - 1) :]
    assert kept[: keep - 1] == (newest_old if keep > 1 else [])
    # Everything the script did not generate stays, with its checksum.
    assert {manual, other, "notes.txt"} <= set(sandbox.names())
    for name in kept:
        assert f"{name}.sha256" in sandbox.names()
    removed = [
        f"university-{stamp}.dump"
        for stamp in stamps
        if f"university-{stamp}.dump" not in kept
    ]
    assert removed
    for name in removed:
        assert name not in sandbox.names()
        assert f"{name}.sha256" not in sandbox.names()
    assert result.stdout.count("retention: removed") == len(removed)


def test_the_default_keeps_fourteen_dumps_which_is_seven_days_at_two_a_day(
    sandbox: Sandbox,
) -> None:
    for day in range(1, 11):
        sandbox.add_dump(f"202612{day:02d}T020000Z")
        sandbox.add_dump(f"202612{day:02d}T140000Z")

    sandbox.run("once")

    assert len(sandbox.dumps()) == 14
    assert "university-20261201T020000Z.dump" not in sandbox.dumps()


@pytest.mark.parametrize(
    ("mode", "restore_fails", "message"),
    [
        ("ok", False, "pg_dump failed"),
        ("empty", False, "pg_dump produced an empty file"),
        ("ok", True, "the dump cannot be read back"),
    ],
    ids=["pg_dump-fails", "empty-archive", "unreadable-archive"],
)
def test_a_failed_backup_deletes_nothing_publishes_nothing_and_says_so(
    sandbox: Sandbox, mode: str, restore_fails: bool, message: str
) -> None:
    for day in range(1, 15):
        sandbox.add_dump(f"202612{day:02d}T020000Z")
    before = sandbox.names()
    fail_first = "99" if message == "pg_dump failed" else "0"

    result = sandbox.run(
        "once",
        DB_BACKUP_ATTEMPTS="2",
        STUB_PG_DUMP_MODE=mode,
        STUB_PG_DUMP_FAIL_FIRST=fail_first,
        STUB_PG_RESTORE_FAIL="1" if restore_fails else "0",
    )

    assert result.returncode == 1
    assert f"ERROR: {message}" in result.stderr
    assert "backup failed after 2 attempt(s)" in result.stderr
    assert "attempt 1 of 2 failed; retrying in 7 s" in result.stderr
    # Retention runs only after a success: all fourteen dumps are still there, and
    # the only new file records the failure.
    assert sandbox.names() == sorted([*before, ".last-result-university"])
    assert sandbox.result("university") == "failed"
    assert "retention" not in result.stdout


def test_a_transient_failure_is_retried_and_the_second_attempt_publishes(
    sandbox: Sandbox,
) -> None:
    result = sandbox.run("once", STUB_PG_DUMP_FAIL_FIRST="2", DB_BACKUP_ATTEMPTS="3")

    assert result.returncode == 0
    assert len(sandbox.dumps()) == 1
    assert len(sandbox.lines("pg_dump.log")) == 9  # three attempts, three lines each
    assert sandbox.lines("sleep.log") == ["7", "7"]
    assert result.stderr.count("failed; retrying in 7 s") == 2


def test_leftovers_of_a_killed_run_are_removed_before_a_new_backup(
    sandbox: Sandbox,
) -> None:
    (sandbox.backups / ".university-20261201T020000Z.dump.partial").write_text("x")
    (sandbox.backups / ".university-20261201T020000Z.dump.partial.sha256").write_text(
        "x"
    )
    (sandbox.backups / ".last-success-university.new").write_text("x")
    (sandbox.backups / ".last-result-university.new").write_text("x")
    orphan = sandbox.backups / "university-20261201T020000Z.dump.sha256"
    orphan.write_text("sum", encoding="utf-8")

    sandbox.run("once")

    # Only the published dump, its checksum and the markers are left: no hidden file
    # of the killed run (`.partial` or `.partial.sha256`) survives.
    assert [name for name in sandbox.names() if name.startswith(".")] == [
        ".last-result-university",
        ".last-success-university",
        ".reference-university",
    ]
    assert orphan.name not in sandbox.names()
    assert len(sandbox.dumps()) == 1


def test_two_backups_in_one_second_never_replace_each_other(sandbox: Sandbox) -> None:
    sandbox.run("once")
    sandbox.run("once")

    assert len(sandbox.dumps()) == 2


def test_the_loop_takes_a_catch_up_dump_when_none_exists_then_waits_for_the_slot(
    sandbox: Sandbox,
) -> None:
    sandbox.clock("1 59 50", "1 59 50", "2 0 15")

    result = sandbox.run("loop", STUB_SLEEP_LIMIT="2")

    assert result.returncode == 0, result.stderr
    assert "no dump since the last scheduled slot; taking one now" in result.stdout
    assert "stopping" in result.stdout
    assert len(sandbox.dumps()) == 1
    # 10 s to the 02:00 slot, then the next slot is 12 hours away: poll in chunks.
    assert sandbox.lines("sleep.log") == ["10", "300"]


def test_the_loop_dumps_at_the_slot_and_does_not_repeat_it(sandbox: Sandbox) -> None:
    sandbox.marker(age_seconds=600)
    sandbox.clock("1 59 50", "2 0 15")

    result = sandbox.run("loop", STUB_SLEEP_LIMIT="2")

    assert result.returncode == 0, result.stderr
    assert "taking one now" not in result.stdout
    assert "scheduled slot reached" in result.stdout
    # The slot dump follows the 10 s nap; at 02:00:15 the next slot is 12 h away
    # (poll 300 s), so nothing else is dumped.
    assert sandbox.lines("sleep.log") == ["10", "300"]
    assert len(sandbox.dumps()) == 1
    assert len(sandbox.lines("pg_dump.log")) == 3


def test_the_loop_skips_the_catch_up_when_the_newest_dump_follows_the_last_slot(
    sandbox: Sandbox,
) -> None:
    sandbox.marker(age_seconds=600)
    sandbox.clock("3 0 0")  # 03:00, the last slot was an hour ago

    result = sandbox.run("loop", STUB_SLEEP_LIMIT="1")

    assert result.returncode == 0, result.stderr
    assert "taking one now" not in result.stdout
    assert sandbox.dumps() == []


def test_the_loop_takes_a_catch_up_dump_after_a_missed_slot(sandbox: Sandbox) -> None:
    sandbox.marker(age_seconds=5 * SECONDS_PER_HOUR)
    sandbox.clock("3 0 0")  # the last slot was one hour ago, the newest dump 5 h

    result = sandbox.run("loop", STUB_SLEEP_LIMIT="1")

    assert result.returncode == 0, result.stderr
    assert "taking one now" in result.stdout
    assert len(sandbox.dumps()) == 1


def test_a_failed_slot_does_not_stop_the_loop_and_is_retried_with_a_longer_wait(
    sandbox: Sandbox,
) -> None:
    sandbox.marker(age_seconds=600)
    sandbox.clock("1 59 59", "2 0 5")

    result = sandbox.run(
        "loop",
        STUB_SLEEP_LIMIT="8",
        STUB_PG_DUMP_FAIL_FIRST="99",
        DB_BACKUP_ATTEMPTS="2",
    )

    assert result.returncode == 0, result.stderr
    # Each round is two attempts 7 s apart, then a wait of 7 s, 14 s, 21 s, ...
    # after it: the nap to the slot, round one (7 s between attempts, 7 s wait),
    # round two (7 s between attempts, 14 s wait), round three begins.
    assert result.stderr.count("backup failed after 2 attempt(s)") >= 2
    assert "no dump for the latest slot yet; trying again in 7 s" in result.stderr
    assert "no dump for the latest slot yet; trying again in 14 s" in result.stderr
    assert result.stdout.count("retrying the dump that the latest slot") >= 2
    assert sandbox.lines("sleep.log")[:6] == ["1", "7", "7", "7", "14", "7"]
    assert sandbox.dumps() == []
    assert "stopping" in result.stdout


def test_a_failing_slot_is_retried_until_a_dump_succeeds(sandbox: Sandbox) -> None:
    sandbox.marker(age_seconds=600)
    sandbox.clock("1 59 59", "2 0 5")

    result = sandbox.run(
        "loop",
        STUB_SLEEP_LIMIT="6",
        STUB_PG_DUMP_FAIL_FIRST="4",
        DB_BACKUP_ATTEMPTS="2",
    )

    assert result.returncode == 0, result.stderr
    assert result.stderr.count("backup failed after 2 attempt(s)") == 2
    assert len(sandbox.dumps()) == 1
    # One nap to the slot, two failed rounds with their waits, the success, and then
    # the loop is back to polling for the next slot.
    assert sandbox.lines("sleep.log") == ["1", "7", "7", "7", "14", "300"]
    assert "backup complete" in result.stdout


def test_the_wait_between_failed_rounds_is_at_most_an_hour(sandbox: Sandbox) -> None:
    sandbox.marker(age_seconds=600)
    sandbox.clock("2 0 5")

    result = sandbox.run(
        "loop",
        STUB_SLEEP_LIMIT="4",
        STUB_PG_DUMP_FAIL_FIRST="99",
        DB_BACKUP_ATTEMPTS="1",
        DB_BACKUP_RETRY_DELAY_SECONDS="2000",
    )

    assert result.returncode == 0, result.stderr
    assert sandbox.lines("sleep.log") == ["2000", "3600", "3600", "3600"]
    assert "trying again in 3600 s" in result.stderr


def test_a_retry_delay_of_zero_still_waits_between_failed_rounds(
    sandbox: Sandbox,
) -> None:
    sandbox.marker(age_seconds=600)
    sandbox.clock("2 0 5")

    sandbox.run(
        "loop",
        STUB_SLEEP_LIMIT="3",
        STUB_PG_DUMP_FAIL_FIRST="99",
        DB_BACKUP_ATTEMPTS="1",
        DB_BACKUP_RETRY_DELAY_SECONDS="0",
    )

    assert sandbox.lines("sleep.log") == ["1", "1", "1"]


def test_the_loop_stops_cleanly_on_term(sandbox: Sandbox) -> None:
    sandbox.marker(age_seconds=600)
    sandbox.clock("3 0 0")

    result = sandbox.run("loop", STUB_SLEEP_LIMIT="1")

    assert result.returncode == 0
    assert "[db-backup] stopping" in result.stdout


def test_the_health_check_fails_until_a_backup_succeeded(sandbox: Sandbox) -> None:
    result = sandbox.run("healthcheck")

    assert result.returncode == 1
    assert "no successful backup recorded yet" in result.stderr


@pytest.mark.parametrize(
    ("times", "age_hours", "healthy"),
    [
        (DEFAULT_TIMES, 1, True),
        (DEFAULT_TIMES, 12.5, True),
        (DEFAULT_TIMES, 13.5, False),
        ("03:00", 24.5, True),
        ("03:00", 25.5, False),
        ("00:00 06:00 18:00", 12.5, True),
        ("00:00 06:00 18:00", 13.5, False),
    ],
)
def test_the_health_check_allows_the_longest_gap_plus_one_hour(
    sandbox: Sandbox, times: str, age_hours: float, healthy: bool
) -> None:
    sandbox.marker(age_seconds=int(age_hours * SECONDS_PER_HOUR))

    result = sandbox.run("healthcheck", DB_BACKUP_TIMES=times)

    assert (result.returncode == 0) is healthy
    if not healthy:
        assert "s old (limit" in result.stderr


def test_the_health_check_limit_can_be_overridden_and_a_garbled_marker_is_unhealthy(
    sandbox: Sandbox,
) -> None:
    sandbox.marker(age_seconds=90)
    assert sandbox.run("healthcheck", DB_BACKUP_MAX_AGE_SECONDS="60").returncode == 1
    assert sandbox.run("healthcheck", DB_BACKUP_MAX_AGE_SECONDS="120").returncode == 0
    (sandbox.backups / ".last-success-university").write_text(
        "garbage\n", encoding="utf-8"
    )
    assert sandbox.run("healthcheck").returncode == 1


# ---------------------------------------------------------- the whole set


def test_one_round_dumps_every_database_in_order_with_its_own_marker(
    sandbox: Sandbox,
) -> None:
    result = sandbox.run("once", DB_BACKUP_SERVICE_DATABASES=None)

    assert result.returncode == 0, result.stderr
    assert sandbox.dumped_databases() == list(DATABASES)
    assert [name.rsplit("-", 1)[0] for name in sandbox.dumps()] == sorted(DATABASES)
    for database in DATABASES:
        assert sandbox.result(database) == "ok"
        marker = sandbox.backups / f".last-success-{database}"
        _, name = marker.read_text(encoding="utf-8").split()
        assert name.startswith(f"{database}-") and (sandbox.backups / name).is_file()


def test_one_failing_database_does_not_stop_the_others_and_is_recorded(
    sandbox: Sandbox,
) -> None:
    result = sandbox.run(
        "once",
        DB_BACKUP_SERVICE_DATABASES=SERVICE_DATABASES,
        DB_BACKUP_ATTEMPTS="2",
        STUB_PG_DUMP_FAIL_DATABASE="spicedb",
    )

    assert result.returncode == 1
    assert "backup failed after 2 attempt(s): spicedb" in result.stderr
    assert sandbox.dumped_databases() == [
        "university",
        "spicedb",
        "spicedb",
        "temporal",
        "temporal_visibility",
    ]
    assert sandbox.result("spicedb") == "failed"
    assert not (sandbox.backups / ".last-success-spicedb").exists()
    for database in ("university", "temporal", "temporal_visibility"):
        assert sandbox.result(database) == "ok"

    health = sandbox.run("healthcheck", DB_BACKUP_SERVICE_DATABASES=SERVICE_DATABASES)

    assert health.returncode == 1
    assert "no successful backup recorded yet for spicedb" in health.stderr
    assert "for university" not in health.stderr


def test_the_health_check_names_the_stale_database(sandbox: Sandbox) -> None:
    for database in DATABASES:
        sandbox.marker(age_seconds=60, database=database)
    healthy = sandbox.run("healthcheck", DB_BACKUP_SERVICE_DATABASES=None)
    assert healthy.returncode == 0, healthy.stderr

    sandbox.marker(age_seconds=14 * SECONDS_PER_HOUR, database="temporal")
    stale = sandbox.run("healthcheck", DB_BACKUP_SERVICE_DATABASES=None)

    assert stale.returncode == 1
    assert "newest successful backup of temporal is" in stale.stderr
    assert "of temporal_visibility" not in stale.stderr


def test_a_new_application_dump_is_followed_by_new_dumps_of_the_others(
    sandbox: Sandbox,
) -> None:
    # The services already have a dump for the latest slot; the application does not.
    # SpiceDB must still be dumped again, so it is never older than the application.
    sandbox.marker(age_seconds=5 * SECONDS_PER_HOUR)
    for database in DATABASES[1:]:
        sandbox.marker(age_seconds=600, database=database)
    sandbox.clock("3 0 0")

    result = sandbox.run("loop", STUB_SLEEP_LIMIT="1", DB_BACKUP_SERVICE_DATABASES=None)

    assert result.returncode == 0, result.stderr
    assert sandbox.dumped_databases() == list(DATABASES)


def test_the_loop_dumps_only_the_databases_that_miss_the_slot(
    sandbox: Sandbox,
) -> None:
    for database in DATABASES:
        sandbox.marker(age_seconds=600, database=database)
    sandbox.marker(age_seconds=5 * SECONDS_PER_HOUR, database="temporal")
    sandbox.clock("3 0 0")

    result = sandbox.run("loop", STUB_SLEEP_LIMIT="1", DB_BACKUP_SERVICE_DATABASES=None)

    assert result.returncode == 0, result.stderr
    assert sandbox.dumped_databases() == ["temporal"]


def test_retention_counts_each_database_on_its_own(sandbox: Sandbox) -> None:
    stamps = [f"202612{day:02d}T020000Z" for day in range(1, 4)]
    for stamp in stamps:
        for database in DATABASES:
            sandbox.add_dump(stamp, name=database)

    result = sandbox.run("once", DB_BACKUP_SERVICE_DATABASES=None, DB_BACKUP_KEEP="2")

    assert result.returncode == 0, result.stderr
    for database in DATABASES:
        kept = [name for name in sandbox.dumps() if name.rsplit("-", 1)[0] == database]
        assert len(kept) == 2, database
        assert f"{database}-{stamps[2]}.dump" in kept


# ------------------------------------------------------- the volume hand-over


def _hand_over_command() -> str:
    """The `db-backup-init` command as the container's shell receives it."""
    source = COMPOSE_FILE.read_text(encoding="utf-8")
    document = yaml.safe_load(source.replace("!reset", "").replace("!override", ""))
    command = document["services"]["db-backup-init"]["command"]
    assert isinstance(command, list) and len(command) == 1
    return str(command[0]).replace("$$", "$")  # Compose writes a dollar as `$$`


def _install_volume_stubs(sandbox: Sandbox, state: str) -> None:
    for name, body in (
        ("stat", _STAT_STUB),
        ("chown", _CHOWN_STUB),
        ("chmod", _CHMOD_STUB),
    ):
        stub = sandbox.bin / name
        stub.write_text(body, encoding="utf-8", newline="\n")
        stub.chmod(0o755)
    for volume in _VOLUMES:
        (sandbox.state / f"{volume}.state").write_text(state + "\n", encoding="utf-8")


def _volume(sandbox: Sandbox, name: str) -> str:
    return (sandbox.state / f"{name}.state").read_text(encoding="utf-8").strip()


def _handed_over(sandbox: Sandbox) -> None:
    for volume, owner in _VOLUMES.items():
        assert _volume(sandbox, volume) == f"{owner}:750"


def test_the_hand_over_succeeds_on_every_run_not_only_the_first(
    sandbox: Sandbox,
) -> None:
    _install_volume_stubs(sandbox, "0:0:755")  # a new named volume belongs to root
    changes = [
        line
        for volume, owner in _VOLUMES.items()
        for line in (
            f"stat -c %u:%g:%a /{volume}",
            f"chown 0:0 /{volume}",
            f"chmod 0750 /{volume}",
            f"chown {owner} /{volume}",
        )
    ]
    looks = [f"stat -c %u:%g:%a /{volume}" for volume in _VOLUMES]

    first = sandbox.run_snippet(_hand_over_command())
    assert first.returncode == 0, first.stderr
    _handed_over(sandbox)
    assert sandbox.lines("hand-over.log") == changes

    for _ in range(2):
        again = sandbox.run_snippet(_hand_over_command())
        assert again.returncode == 0, again.stderr
        _handed_over(sandbox)
    # Later runs only look: nothing is changed on a volume that is already handed over.
    assert sandbox.lines("hand-over.log")[len(changes) :] == looks * 2


@pytest.mark.parametrize(
    "state", ["999:999:700", "10001:999:755", "0:0:700", "0:0:755", "1000:1000:750"]
)
def test_the_hand_over_repairs_a_half_done_or_hand_edited_volume(
    sandbox: Sandbox, state: str
) -> None:
    _install_volume_stubs(sandbox, state)

    result = sandbox.run_snippet(_hand_over_command())

    assert result.returncode == 0, result.stderr
    _handed_over(sandbox)


def test_negative_control_the_old_command_fails_on_the_second_run(
    sandbox: Sandbox,
) -> None:
    _install_volume_stubs(sandbox, "0:0:755")
    old_command = "chmod 0750 /backups && chown 999:999 /backups"

    assert sandbox.run_snippet(old_command).returncode == 0
    second = sandbox.run_snippet(old_command)

    # chmod on a directory another user owns needs FOWNER, which the one-shot lacks;
    # with `service_completed_successfully` this aborted every later `up`.
    assert second.returncode == 1
    assert "Operation not permitted" in second.stderr


# ------------------------------------------------ collapse, lock, disk and clock


def _reference(sandbox: Sandbox, database: str = "university") -> list[str]:
    path = sandbox.backups / f".reference-{database}"
    return path.read_text(encoding="utf-8").split()


@pytest.mark.parametrize(
    ("previous", "rows", "refused"),
    [
        (100, 0, True),
        (100, 49, True),
        (100, 50, False),
        (10, 4, True),
        (9, 1, False),
        (9, 0, True),
        (0, 0, False),
    ],
)
def test_a_collapsed_dump_is_refused_and_the_old_one_is_kept(
    sandbox: Sandbox, previous: int, rows: int, refused: bool
) -> None:
    assert sandbox.run("once", STUB_ROWS=str(previous)).returncode == 0
    first = sandbox.dumps()

    result = sandbox.run(
        "once", STUB_ROWS=str(rows), DB_BACKUP_KEEP="1", DB_BACKUP_ATTEMPTS="3"
    )

    if not refused:
        assert result.returncode == 0, result.stderr
        assert sandbox.dumps() != first
        return
    assert result.returncode == 1
    assert sandbox.dumps() == first
    assert sandbox.result("university") == "failed"
    assert "backup.sh accept university" in result.stderr
    assert _reference(sandbox)[0] == str(previous)
    # One dump for each run: a refused dump would only be refused again.
    assert len(sandbox.lines("pg_dump.log")) == 6


def test_accept_takes_a_refused_dump_and_makes_it_the_new_reference(
    sandbox: Sandbox,
) -> None:
    sandbox.run("once", STUB_ROWS="100")
    assert sandbox.run("once", STUB_ROWS="3").returncode == 1

    result = sandbox.run("accept", "university", STUB_ROWS="3")

    assert result.returncode == 0, result.stderr
    assert len(sandbox.dumps()) == 2
    assert _reference(sandbox)[0] == "3"
    assert sandbox.run("once", STUB_ROWS="3").returncode == 0


@pytest.mark.parametrize("names", [[], ["another"]])
def test_accept_needs_databases_that_are_backed_up(
    sandbox: Sandbox, names: list[str]
) -> None:
    result = sandbox.run("accept", *names)

    assert result.returncode == 64
    assert "unknown mode" not in result.stderr
    assert sandbox.dumped_databases() == []


@pytest.mark.parametrize(
    ("identity", "refused"),
    [("7000000000000000001:16384", False), ("7999999999999999999:16384", True)],
)
def test_temporal_rows_may_shrink_unless_the_database_was_recreated(
    sandbox: Sandbox, identity: str, refused: bool
) -> None:
    sandbox.run("once", PGDATABASE="temporal", STUB_ROWS="100")

    result = sandbox.run(
        "once", PGDATABASE="temporal", STUB_ROWS="10", STUB_IDENTITY=identity
    )

    assert (result.returncode == 1) is refused


def test_the_garbage_collected_transaction_log_is_not_counted(
    sandbox: Sandbox,
) -> None:
    assert sandbox.run("once", STUB_ROWS="12", STUB_CHURN="80").returncode == 0

    result = sandbox.run("once", STUB_ROWS="12")

    assert result.returncode == 0, result.stderr
    assert _reference(sandbox)[0] == "12"


def test_without_a_recorded_reference_the_newest_dump_is_counted(
    sandbox: Sandbox,
) -> None:
    sandbox.run("once", STUB_ROWS="100")
    (sandbox.backups / ".reference-university").unlink()

    assert sandbox.run("once", STUB_ROWS="2").returncode == 1


@pytest.mark.parametrize("failure", ["STUB_COUNT_FAIL", "STUB_COUNT_CUT"])
def test_a_dump_that_cannot_be_counted_is_not_published(
    sandbox: Sandbox, failure: str
) -> None:
    result = sandbox.run("once", **{failure: "1"}, DB_BACKUP_ATTEMPTS="1")

    assert result.returncode == 1
    assert sandbox.dumps() == []


def test_a_result_that_cannot_be_written_leaves_no_older_ok(sandbox: Sandbox) -> None:
    assert sandbox.run("once").returncode == 0
    # Writing the marker fails like on a full disk.
    (sandbox.backups / ".last-result-university.new").mkdir()

    sandbox.run("once", STUB_PG_DUMP_FAIL_FIRST="99", DB_BACKUP_ATTEMPTS="1")

    assert not (sandbox.backups / ".last-result-university").exists()


def test_a_marker_from_the_future_is_unhealthy_and_does_not_suppress_dumps(
    sandbox: Sandbox,
) -> None:
    sandbox.marker(age_seconds=-86_400)

    check = sandbox.run("healthcheck")

    assert check.returncode == 1
    assert "dated in the future" in check.stderr
    sandbox.clock("2 30 0")
    sandbox.run("loop", STUB_SLEEP_LIMIT="1")
    assert len(sandbox.dumps()) == 1


CHECK_THE_CLOCK = "Check the server clock first: if it is behind, this is a good dump."


def test_dumps_named_in_the_future_are_neither_counted_nor_removed(
    sandbox: Sandbox,
) -> None:
    # Names left by a clock that ran ahead sort after every new dump.
    future = {sandbox.add_dump(f"20990101T0{hour}0000Z") for hour in range(2)}
    older, previous = (sandbox.add_dump(f"2026010{day}T000000Z") for day in (1, 2))

    result = sandbox.run("once", DB_BACKUP_KEEP="2")

    assert result.returncode == 0, result.stderr
    kept = set(sandbox.dumps())
    assert older not in kept and previous in kept
    assert future <= kept and len(kept) == 4
    # A clock set back makes good dumps look like these: no deletion before a check.
    lines = [
        line for line in result.stdout.splitlines() if "ahead of the server" in line
    ]
    assert len(lines) == 2, result.stdout
    assert all(line.endswith(CHECK_THE_CLOCK) for line in lines)
    assert "remove it" not in result.stdout
    runbook = ROOT / "docs" / "runbooks" / "database-backup-restore.md"
    wrong_clock = runbook.read_text(encoding="utf-8").split("### A wrong clock")[1]
    wrong_clock = " ".join(wrong_clock.split("\n### ")[0].split())
    assert CHECK_THE_CLOCK in wrong_clock
    assert wrong_clock.index(CHECK_THE_CLOCK) < wrong_clock.index("remove it")


def test_the_reference_is_counted_from_the_last_successful_dump(
    sandbox: Sandbox,
) -> None:
    sandbox.run("once", STUB_ROWS="100")
    (sandbox.backups / ".reference-university").unlink()
    # Empty, and its name sorts after the last successful dump.
    sandbox.add_dump("20990101T000000Z")

    assert sandbox.run("once", STUB_ROWS="2").returncode == 1


def test_once_does_not_run_while_another_backup_holds_the_lock(
    sandbox: Sandbox,
) -> None:
    partial = sandbox.backups / ".university-20261201T020000Z.dump.partial"
    partial.write_text("being written", encoding="utf-8")

    result = sandbox.run("once", STUB_FLOCK_BUSY="1")

    assert result.returncode == 64
    assert partial.exists()
    assert sandbox.dumps() == []


def test_the_loop_waits_while_another_backup_holds_the_lock(sandbox: Sandbox) -> None:
    sandbox.clock("2 30 0")

    result = sandbox.run("loop", STUB_FLOCK_BUSY="1", STUB_SLEEP_LIMIT="1")

    assert result.returncode == 0, result.stderr
    assert "another backup run holds the lock" in result.stdout
    assert sandbox.dumps() == []


# ------------------------------------------------------------ the runbook's swap


def _restore_step(number: int) -> str:
    """The bash block of one step of "Restore into the production stack"."""
    runbook = ROOT / "docs" / "runbooks" / "database-backup-restore.md"
    section = runbook.read_text(encoding="utf-8").split(
        "### Restore into the production stack", 1
    )[1]
    step = section.split(f"\n{number}. **", 1)[1]
    return textwrap.dedent(step.split("```bash\n", 1)[1].split("```", 1)[0])


_COMPOSE_STUB = """
compose() {
    printf '%s\\n' "$*" >> "$STUB_STATE/compose.log"
    case "$*" in
        *"count(*)"*) echo "${STUB_READY:-4}" ;;
        *"-f -"*) cat >> "$STUB_STATE/swap.sql" ;;
        *pg_restore*) [ "${STUB_RESTORE_FAIL:-0}" = 0 ] ;;
    esac
}
"""


@pytest.mark.parametrize(("ready", "renames"), [("3", 0), ("4", 4)])
def test_the_runbook_swaps_only_when_all_four_restores_completed(
    sandbox: Sandbox, ready: str, renames: int
) -> None:
    sandbox.environment["STUB_READY"] = ready

    result = sandbox.run_snippet(_COMPOSE_STUB + _restore_step(5))

    assert result.returncode == 0, result.stderr
    swapped = [
        line for line in sandbox.lines("swap.sql") if "_restored RENAME TO" in line
    ]
    assert len(swapped) == renames


@pytest.mark.parametrize(("failing", "marked"), [("0", 4), ("1", 0)])
def test_the_runbook_marks_only_a_restore_that_completed(
    sandbox: Sandbox, failing: str, marked: int
) -> None:
    sandbox.environment["STUB_RESTORE_FAIL"] = failing
    (sandbox.root / "restore").mkdir()
    dumps = ("university", "spicedb", "temporal", "temporal_visibility")
    block = _restore_step(4).replace("-<stamp>.dump", ".dump")
    for database in dumps:
        (sandbox.root / "restore" / f"{database}.dump").write_bytes(b"PGDMP")

    # An operator's shell goes on after a failed command; the wrapper would not.
    result = sandbox.run_snippet(
        f"set +e\n{_COMPOSE_STUB}cd '{_posix_path(sandbox.root)}'\n{block}\n:"
    )

    assert result.returncode == 0, result.stderr
    completed = [
        line for line in sandbox.lines("compose.log") if "IS 'restore complete'" in line
    ]
    assert len(completed) == marked


def test_the_runbook_compose_helper_can_include_the_temporal_services(
    sandbox: Sandbox,
) -> None:
    """A host that runs Temporal has to stop and start it around a restore."""
    runbook = ROOT / "docs" / "runbooks" / "database-backup-restore.md"
    section = runbook.read_text(encoding="utf-8").split(
        "## Compose database backup sidecar", 1
    )[1]
    helper = section.split("```bash\n", 1)[1].split("```", 1)[0]

    result = sandbox.run_snippet(
        "docker() { printf '%s\\n' \"$*\"; }\n"
        + helper
        + 'compose stop\nPROFILES="$PROFILES --profile temporal"\ncompose stop\n'
    )

    assert result.returncode == 0, result.stderr
    plain, with_temporal = result.stdout.splitlines()
    assert "--profile temporal" not in plain
    assert "--profile prod --profile temporal" in with_temporal


def test_production_stack_quiesce_stop_lists_only_default_prod_services() -> None:
    runbook = (ROOT / "docs" / "runbooks" / "database-backup-restore.md").read_text(
        encoding="utf-8"
    )
    section = runbook.split("## Production Compose stack\n", 1)[1].split("\n## ", 1)[0]
    step_one = section.split("\n1. ", 1)[1].split("\n2. ", 1)[0]
    code_block = step_one.split("```bash\n", 1)[1].split("```", 1)[0]
    prose = step_one.replace(f"```bash\n{code_block}```", "")

    joined = re.sub(r"\\\r?\n\s*", " ", code_block).strip()
    tokens = joined.split()
    stop_index = tokens.index("stop")
    services_to_stop = tokens[stop_index + 1 :]
    assert services_to_stop

    all_services: set[str] = set()
    merged_profiles: dict[str, list[str]] = {}
    for compose_name in (
        "docker-compose.yml",
        "docker-compose.go.yml",
        "docker-compose.prod.yml",
        "docker-compose.prod-tls.yml",
    ):
        raw = (ROOT / compose_name).read_text(encoding="utf-8")
        doc = yaml.safe_load(raw.replace("!override", "").replace("!reset", ""))
        for name, config in (doc.get("services") or {}).items():
            all_services.add(name)
            if isinstance(config, dict) and "profiles" in config:
                merged_profiles[name] = list(config["profiles"] or [])

    for service in services_to_stop:
        assert service in all_services, service
        profiles = merged_profiles.get(service, [])
        assert not profiles or "prod" in profiles, (service, profiles)
        assert "temporal" not in profiles, (service, profiles)

    assert "--profile temporal" in prose
    assert "file-processor" in prose


def test_the_runbook_step_four_documents_leftover_restored_db_recovery() -> None:
    runbook = (ROOT / "docs" / "runbooks" / "database-backup-restore.md").read_text(
        encoding="utf-8"
    )
    section = runbook.split("### Restore into the production stack", 1)[1]
    preamble = " ".join(section.split("\n1. **", 1)[0].split())
    step_four = section.split("\n4. **", 1)[1].split("\n5. **", 1)[0]
    after_block = step_four.split("```", 2)[2]

    assert "drops nothing" in preamble
    assert 'mark "$1" NULL' in _restore_step(4)
    assert "${1}_restored" in after_block
    assert "already exists" in after_block
    assert "DROP DATABASE" in after_block
    assert "ALTER DATABASE" in after_block
