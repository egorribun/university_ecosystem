"""The ue_backup login on a disposable PostgreSQL 17 server.

The real bootstrap runs through psql, as the one-shot roles job does with the
production backup password. The login must read everything a dump needs,
including rows that row-level security hides and objects created after the job,
and must not be able to write anything even with its read-only default turned
off. ``pg_dump`` runs inside the server container as that login.
"""

from __future__ import annotations

import base64
from collections.abc import Iterator
from pathlib import Path
from uuid import uuid4

import psycopg
import pytest
from psycopg import errors

from tests.fixtures.owned_baseline_postgres import (
    OwnedPostgres,
    _docker_call,
    owned_postgres_server,
)
from tests.fixtures.owned_baseline_postgres import (
    clean_database as clean_database,
)
from tests.fixtures.owned_baseline_postgres import (
    default_database_guard as default_database_guard,
)
from tests.fixtures.owned_baseline_postgres import (
    initialize_database_for_tests as initialize_database_for_tests,
)
from tests.fixtures.owned_baseline_postgres import (
    prepare_database as prepare_database,
)
from tests.test_app_db_role_bootstrap_postgres import _connect, _wait_for_exec
from tests.test_postgres_backup_script import _restore_step
from tests.test_service_role_bootstrap_postgres import (
    _PASSWORD_VARIABLES,
    APP_DATABASE,
    _create_databases,
    _login,
    _run_roles_bootstrap,
)

pytestmark = [pytest.mark.integration, pytest.mark.timeout(300)]

SIDECAR = (
    Path(__file__).resolve().parents[1]
    / "infrastructure"
    / "postgres-backup"
    / "backup.sh"
)

# Database -> the role that creates its tables after the roles job.
DUMPED = {
    APP_DATABASE: "ue_migrator",
    "spicedb": "ue_spicedb",
    "temporal": "ue_temporal",
    "temporal_visibility": "ue_temporal",
}
# Every statement must fail with insufficient_privilege, not merely because the
# session is read-only.
WRITES = (
    "INSERT INTO public.marker VALUES (2)",
    "UPDATE public.marker SET id = 2",
    "DELETE FROM public.marker",
    "TRUNCATE public.marker",
    "DROP TABLE public.marker",
    "ALTER TABLE public.marker ADD COLUMN extra integer",
    "SELECT nextval('public.marker_seq')",
    "SELECT setval('public.marker_seq', 9)",
    "CREATE TABLE public.made_by_backup (id integer)",
    "CREATE TEMP TABLE made_by_backup (id integer)",
    "CREATE SCHEMA made_by_backup",
    "CREATE ROLE made_by_backup",
    "CREATE DATABASE made_by_backup",
    "SET ROLE ue_migrator",
    "SELECT rolpassword FROM pg_authid",
)


@pytest.fixture
def backup_server(request: pytest.FixtureRequest) -> Iterator[OwnedPostgres]:
    request.getfixturevalue("default_database_guard")
    with owned_postgres_server() as server:
        yield server


def _create_marker(connection: psycopg.Connection) -> None:
    connection.execute("CREATE TABLE public.marker (id integer PRIMARY KEY)")
    connection.execute("CREATE SEQUENCE public.marker_seq")
    connection.execute("INSERT INTO public.marker VALUES (1)")


def _provision_with_backup(server: OwnedPostgres) -> tuple[dict[str, str], str]:
    _create_databases(server)
    passwords = {role: uuid4().hex + uuid4().hex for role in _PASSWORD_VARIABLES}
    backup_password = uuid4().hex + uuid4().hex
    result = _run_roles_bootstrap(server, passwords, backup_password=backup_password)
    assert result.exit_code == 0, f"bootstrap failed: {result}"
    # Created after the job, by the owners that migrate these databases.
    for database, owner in DUMPED.items():
        with _login(server, owner, passwords[owner], database) as creator:
            _create_marker(creator)
    return passwords, backup_password


def _run_in_server(server: OwnedPostgres, command: str, password: str) -> int:
    server._lease.verify(server)
    client = server._lease.client
    execution = _docker_call(
        lambda: client.exec_create(
            server.container_id,
            cmd=["sh", "-ec", command],
            environment={"PGPASSWORD": password},
            user="postgres",
        ),
        "backup role exec creation",
    )
    execution_id = execution["Id"]
    _docker_call(
        lambda: client.exec_start(execution_id, detach=True),
        "backup role detached execution",
    )
    return _wait_for_exec(server, execution_id)


def test_the_backup_login_has_only_the_attributes_a_dump_needs(
    backup_server: OwnedPostgres,
) -> None:
    _, password = _provision_with_backup(backup_server)
    with _connect(backup_server) as admin:
        attributes = admin.execute(
            "SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, "
            "rolreplication, rolbypassrls, rolconfig FROM pg_roles "
            "WHERE rolname = 'ue_backup'"
        ).fetchone()
        edges = admin.execute(
            "SELECT count(*) FROM pg_auth_members WHERE "
            "member = 'ue_backup'::regrole OR roleid = 'ue_backup'::regrole"
        ).fetchone()
        owned = admin.execute(
            "SELECT count(*) FROM pg_shdepend WHERE "
            "refclassid = 'pg_authid'::regclass AND "
            "refobjid = 'ue_backup'::regrole AND deptype = 'o'"
        ).fetchone()
    assert attributes == (
        True,
        False,
        False,
        False,
        False,
        True,
        ["default_transaction_read_only=on"],
    )
    assert edges == (0,)
    assert owned == (0,)
    with _login(backup_server, "ue_backup", password, APP_DATABASE) as backup:
        assert backup.execute("SHOW default_transaction_read_only").fetchone() == (
            "on",
        )
        with pytest.raises(errors.ReadOnlySqlTransaction):
            backup.execute("INSERT INTO public.marker VALUES (2)")
    with pytest.raises(psycopg.OperationalError, match="permission denied"):
        _login(backup_server, "ue_backup", password, "postgres")


@pytest.mark.parametrize("database", DUMPED)
def test_the_backup_login_cannot_write_with_read_only_turned_off(
    backup_server: OwnedPostgres, database: str
) -> None:
    _, password = _provision_with_backup(backup_server)
    with _login(backup_server, "ue_backup", password, database) as backup:
        backup.execute("SET default_transaction_read_only = off")
        for statement in WRITES:
            with pytest.raises(errors.InsufficientPrivilege):
                backup.execute(statement)
        assert backup.execute("SELECT id FROM public.marker").fetchall() == [(1,)]


def test_the_backup_login_dumps_every_database_including_later_objects(
    backup_server: OwnedPostgres,
) -> None:
    passwords, password = _provision_with_backup(backup_server)
    with _login(
        backup_server, "ue_migrator", passwords["ue_migrator"], APP_DATABASE
    ) as migrator:
        migrator.execute("CREATE SCHEMA later_schema")
        migrator.execute("CREATE TABLE later_schema.hidden (id integer)")
        migrator.execute("INSERT INTO later_schema.hidden VALUES (41), (42)")
        migrator.execute("ALTER TABLE later_schema.hidden ENABLE ROW LEVEL SECURITY")
        migrator.execute("ALTER TABLE later_schema.hidden FORCE ROW LEVEL SECURITY")
        migrator.execute(
            "CREATE POLICY nobody ON later_schema.hidden USING (false) "
            "WITH CHECK (true)"
        )
    with _login(backup_server, "ue_backup", password, APP_DATABASE) as backup:
        assert backup.execute(
            "SELECT id FROM later_schema.hidden ORDER BY id"
        ).fetchall() == [(41,), (42,)]
    for database in DUMPED:
        dump = f"/var/lib/postgresql/{database}.dump"
        command = (
            "pg_dump --host=127.0.0.1 --username=ue_backup --no-password "
            f"--format=custom --no-owner --no-privileges --file={dump} {database} && "
            f"pg_restore --list {dump} | grep -q 'TABLE DATA public marker '"
        )
        assert _run_in_server(backup_server, command, password) == 0, database
    hidden = (
        f"pg_restore --data-only --table=hidden --file=- "
        f"/var/lib/postgresql/{APP_DATABASE}.dump | grep -qx 42"
    )
    assert _run_in_server(backup_server, hidden, password) == 0


def test_a_rerun_removes_extra_grants_and_refuses_a_public_write_grant(
    backup_server: OwnedPostgres,
) -> None:
    passwords, password = _provision_with_backup(backup_server)
    with _login(
        backup_server, "ue_migrator", passwords["ue_migrator"], APP_DATABASE
    ) as migrator:
        migrator.execute("GRANT INSERT, DELETE ON public.marker TO ue_backup")
    result = _run_roles_bootstrap(backup_server, passwords, backup_password=password)
    assert result.exit_code == 0, f"bootstrap failed: {result}"
    with _login(backup_server, "ue_backup", password, APP_DATABASE) as backup:
        backup.execute("SET default_transaction_read_only = off")
        with pytest.raises(errors.InsufficientPrivilege):
            backup.execute("DELETE FROM public.marker")
    with _login(
        backup_server, "ue_migrator", passwords["ue_migrator"], APP_DATABASE
    ) as migrator:
        migrator.execute("GRANT DELETE ON public.marker TO PUBLIC")
    refused = _run_roles_bootstrap(backup_server, passwords, backup_password=password)
    assert refused.exit_code != 0
    assert refused.sqlstate == "P0001"


def test_without_a_backup_password_there_is_no_backup_login(
    backup_server: OwnedPostgres,
) -> None:
    _create_databases(backup_server)
    passwords = {role: uuid4().hex + uuid4().hex for role in _PASSWORD_VARIABLES}
    result = _run_roles_bootstrap(backup_server, passwords)
    assert result.exit_code == 0, f"bootstrap failed: {result}"
    with _connect(backup_server) as admin:
        assert admin.execute(
            "SELECT count(*) FROM pg_roles WHERE rolname = 'ue_backup'"
        ).fetchone() == (0,)


def test_the_sidecar_script_refuses_an_emptied_database_until_accepted(
    backup_server: OwnedPostgres,
) -> None:
    passwords, password = _provision_with_backup(backup_server)
    with _login(
        backup_server, "ue_migrator", passwords["ue_migrator"], APP_DATABASE
    ) as migrator:
        migrator.execute("INSERT INTO public.marker SELECT generate_series(2, 40)")
    encoded = base64.b64encode(SIDECAR.read_bytes().replace(b"\r\n", b"\n")).decode()
    install = (
        "cd /var/lib/postgresql && mkdir -p sidecar && "
        f"printf %s {encoded} | base64 -d > backup.sh && "
        'printf %s "$PGPASSWORD" > sidecar.password'
    )
    assert _run_in_server(backup_server, install, password) == 0

    def sidecar(arguments: str) -> int:
        command = (
            "unset PGPASSWORD; PGHOST=127.0.0.1 PGUSER=ue_backup "
            f"PGDATABASE={APP_DATABASE} DB_BACKUP_ATTEMPTS=1 "
            "PGPASSWORD_FILE=/var/lib/postgresql/sidecar.password "
            "DB_BACKUP_DIR=/var/lib/postgresql/sidecar "
            f"sh /var/lib/postgresql/backup.sh {arguments}"
        )
        return _run_in_server(backup_server, command, password)

    def check(expression: str) -> int:
        return _run_in_server(
            backup_server, f"cd /var/lib/postgresql/sidecar && {expression}", password
        )

    one_dump = f'test "$(ls {APP_DATABASE}-*.dump | wc -l)" -eq 1'
    assert sidecar("once") == 0
    # 40 rows, then the identity of the cluster and of the database.
    reference = f"grep -qx '40 [0-9]*:[0-9]*' .reference-{APP_DATABASE}"
    assert check(f"{reference} && {one_dump}") == 0

    with _login(
        backup_server, "ue_migrator", passwords["ue_migrator"], APP_DATABASE
    ) as migrator:
        migrator.execute("TRUNCATE public.marker")
    assert sidecar("once") == 1
    failed = f"grep -q ' failed$' .last-result-{APP_DATABASE}"
    assert check(f"{reference} && {one_dump} && {failed}") == 0

    assert sidecar(f"accept {APP_DATABASE}") == 0
    assert check(f"grep -q '^0 ' .reference-{APP_DATABASE}") == 0


def test_the_runbook_swaps_all_four_databases_or_none(
    backup_server: OwnedPostgres,
) -> None:
    names = ("university", "spicedb", "temporal", "temporal_visibility")
    with _connect(backup_server) as admin:
        admin.execute("CREATE ROLE university SUPERUSER LOGIN")
        for name in names:
            for database in (name, f"{name}_restored"):
                admin.execute(f"CREATE DATABASE {database}")
            admin.execute(f"COMMENT ON DATABASE {name}_restored IS 'restore complete'")

    def databases() -> dict[str, int]:
        with _connect(backup_server) as admin:
            rows = admin.execute(
                "SELECT datname, oid FROM pg_database "
                "WHERE datname ~ '^(university|spicedb|temporal)'"
            ).fetchall()
        return dict(rows)

    # `compose exec -T postgres psql ...` runs inside the server itself.
    script = 'compose() { shift 3; "$@"; }\n' + _restore_step(5)
    encoded = base64.b64encode(script.encode()).decode()

    def swap() -> int:
        return _run_in_server(
            backup_server, f"printf %s {encoded} | base64 -d | sh -e", ""
        )

    before = databases()
    # A session on the last database, after three renames that would succeed.
    with psycopg.connect(
        host=backup_server.url.host,
        port=backup_server.url.port,
        user=backup_server.url.username,
        password=backup_server.url.password,
        dbname="temporal_visibility",
        connect_timeout=5,
    ):
        assert swap() != 0
    assert databases() == before

    # A leftover of an earlier restore.
    with _connect(backup_server) as admin:
        admin.execute("CREATE DATABASE spicedb_before_restore")
    assert swap() != 0
    with _connect(backup_server) as admin:
        admin.execute("DROP DATABASE spicedb_before_restore")
    assert databases() == before

    assert swap() == 0
    swapped = databases()
    for name in names:
        assert swapped[name] == before[f"{name}_restored"]
        assert swapped[f"{name}_before_restore"] == before[name]
    assert swap() == 0
    assert databases() == swapped
