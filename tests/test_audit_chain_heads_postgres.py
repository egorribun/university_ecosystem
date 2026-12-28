"""The head marks on a migrated PostgreSQL, written by the real login roles.

The server is bootstrapped, migrated and maintained as the migrations one-shot
does it, with the read-only backup login of a production stand. ``ue_app`` and
``ue_worker`` write through the application's code and through plain SQL, to
show what the database lets them do to a mark.
"""

from __future__ import annotations

import asyncio
import signal
from collections.abc import Awaitable, Callable, Iterator
from datetime import UTC, datetime
from uuid import UUID, uuid4

import psycopg
import pytest
from alembic.config import Config
from psycopg import errors
from sqlalchemy.dialects.postgresql import psycopg as psycopg_dialect
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from alembic import command
from app.management import audit_chain
from app.models.domain_events import StoredEvent
from app.services.audit_service import (
    AuditChainReport,
    AuditHeadFault,
    AuditMarkOutcome,
    SecureAuditService,
)
from tests.fixtures.owned_baseline_postgres import (
    OwnedPostgres,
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
from tests.test_backup_role_bootstrap_postgres import _run_in_server
from tests.test_runtime_grants_postgres import ROOT, _administer, _upgrade_and_maintain
from tests.test_service_role_bootstrap_postgres import (
    APP_DATABASE,
    _login,
    _provision,
    _run_roles_bootstrap,
)

pytestmark = [
    pytest.mark.integration,
    pytest.mark.timeout(
        600, method="signal" if hasattr(signal, "SIGALRM") else "thread"
    ),
]

_AT = datetime(2026, 3, 4, 5, 6, 7, tzinfo=UTC)
_SIGNER = SecureAuditService(signing_key=b"postgres-head-key")
_ZERO = "0" * 64
_RECORD = (
    "INSERT INTO public.stored_events (id, event_type, aggregate_type, "
    "aggregate_id, payload, version, status, error_count, created_at, "
    "sequence_number, prev_hash, hash) VALUES (gen_random_uuid(), 'RAW', "
    "'raw', %s, '{}', 1, 'pending', 0, now(), %s, repeat('0', 64), %s)"
)
_MARK = (
    "INSERT INTO public.audit_chain_heads (aggregate_type, aggregate_id, "
    "last_sequence, last_hash, signature) VALUES ('raw', %s, %s, %s, 'h1:raw')"
)
_MOVE = (
    "UPDATE public.audit_chain_heads SET last_sequence = %s, last_hash = %s "
    "WHERE aggregate_type = 'raw' AND aggregate_id = %s"
)


class _Stand:
    """One migrated server and the passwords of its login roles."""

    def __init__(self, server: OwnedPostgres, passwords: dict[str, str]) -> None:
        self.server = server
        self.passwords = passwords

    def url(self, role: str) -> str:
        return self.server.url.set(
            drivername="postgresql+asyncpg",
            username=role,
            password=self.passwords[role],
            database=APP_DATABASE,
            query={},
        ).render_as_string(hide_password=False)

    def sessions(self, role: str) -> async_sessionmaker[AsyncSession]:
        engine = create_async_engine(self.url(role), poolclass=NullPool)
        return async_sessionmaker(engine, expire_on_commit=False)

    def commit[Result](
        self, role: str, work: Callable[[AsyncSession], Awaitable[Result]]
    ) -> Result:
        async def run() -> Result:
            async with self.sessions(role)() as db, db.begin():
                return await work(db)

        return asyncio.run(run())

    def login(self, role: str) -> psycopg.Connection:
        return _login(self.server, role, self.passwords[role], APP_DATABASE)

    def verify(self) -> AuditChainReport:
        return self.commit("ue_app", _SIGNER.verify_chains)

    def faults(self) -> list[tuple[str, AuditHeadFault]]:
        return [
            (problem.chain[1], problem.fault) for problem in self.verify().head_problems
        ]

    def marks(self) -> dict[str, int]:
        with self.login("ue_app") as connection:
            return dict(
                connection.execute(
                    "SELECT aggregate_id, last_sequence FROM public.audit_chain_heads"
                ).fetchall()
            )

    def remove_record(self, aggregate_id: str, sequence: int) -> None:
        """As someone with write access to the database."""
        with self.login("ue_migrator") as owner:
            owner.execute(
                "DELETE FROM public.stored_events "
                "WHERE aggregate_id = %s AND sequence_number = %s",
                (aggregate_id, sequence),
            )


async def _write(
    db: AsyncSession, aggregate_id: str, count: int = 1, *, marked: bool = True
) -> None:
    """Append records as this release does, or as one that knows no marks."""
    previous = _ZERO
    for number in range(count):
        record = {
            "event_type": "GRADE_ASSIGNED",
            "aggregate_type": "grade",
            "aggregate_id": aggregate_id,
            "payload": {"score": number},
            "actor_id": None,
            "created_at": _AT,
        }
        if marked:
            await _SIGNER.record_domain_event(db, **record)
        else:
            event = _SIGNER._chained_event(previous, number + 1, marked=False, **record)
            db.add(event)
            previous = event.hash


@pytest.fixture(scope="module")
def stand(request: pytest.FixtureRequest) -> Iterator[_Stand]:
    request.getfixturevalue("default_database_guard")
    with owned_postgres_server() as server, pytest.MonkeyPatch.context() as patch:
        passwords = _provision(server)
        passwords["ue_backup"] = uuid4().hex + uuid4().hex
        assert (
            _run_roles_bootstrap(
                server, passwords, backup_password=passwords["ue_backup"]
            ).exit_code
            == 0
        )
        _upgrade_and_maintain(server, passwords["ue_migrator"], patch)
        yield _Stand(server, passwords)


@pytest.fixture(autouse=True)
def empty_chains(stand: _Stand) -> None:
    _administer(stand.server, "TRUNCATE public.stored_events, public.audit_chain_heads")


def test_a_cut_off_last_record_is_found(stand: _Stand) -> None:
    stand.commit("ue_app", lambda db: _write(db, "g-1", 3))
    report = stand.verify()
    assert report.is_valid
    assert stand.marks() == {"g-1": 3}

    stand.remove_record("g-1", 3)

    report = stand.verify()
    assert report.chain_failures == ()
    assert [problem.fault for problem in report.head_problems] == [
        AuditHeadFault.SHORTENED
    ]
    valid, _event, error = stand.commit("ue_app", _SIGNER.verify_chain_integrity)
    assert valid is False
    assert error is not None
    assert "no longer holds record 3" in error

    # The next write does not hide the cut.
    stand.commit("ue_app", lambda db: _write(db, "g-1", 2))
    assert stand.marks() == {"g-1": 3}
    assert stand.faults() == [("g-1", AuditHeadFault.SHORTENED)]


@pytest.mark.parametrize("role", ["ue_app", "ue_worker"])
def test_a_runtime_login_cannot_remove_or_rename_a_mark(
    stand: _Stand, role: str
) -> None:
    stand.commit(role, lambda db: _write(db, "g-1", 2))

    with stand.login(role) as connection:
        for statement in (
            "DELETE FROM public.audit_chain_heads",
            "TRUNCATE public.audit_chain_heads",
            "UPDATE public.audit_chain_heads SET aggregate_id = 'g-2'",
            "UPDATE public.audit_chain_heads SET aggregate_type = 'x'",
        ):
            with pytest.raises(errors.InsufficientPrivilege):
                connection.execute(statement)

    assert stand.marks() == {"g-1": 2}


def test_a_worker_login_that_cuts_a_chain_is_found(stand: _Stand) -> None:
    stand.commit("ue_app", lambda db: _write(db, "g-1", 2))

    # The worker may delete outbox rows, and records are rows of the same table.
    with stand.login("ue_worker") as connection:
        connection.execute("DELETE FROM public.stored_events WHERE sequence_number = 2")

    assert stand.faults() == [("g-1", AuditHeadFault.SHORTENED)]


@pytest.mark.parametrize("role", ["ue_app", "ue_worker"])
def test_a_mark_is_written_only_with_a_record_of_the_same_transaction(
    stand: _Stand, role: str
) -> None:
    refused_record = "written only with its record"
    hashes = [number * 64 for number in "123456"]
    with stand.login(role) as connection:
        # A record committed earlier cannot be marked afterwards.
        connection.execute(_RECORD, ("a", 1, hashes[0]))
        with pytest.raises(errors.InsufficientPrivilege, match=refused_record):
            connection.execute(_MARK, ("a", 1, hashes[0]))
        # Nor can a record that does not exist.
        with pytest.raises(errors.InsufficientPrivilege, match=refused_record):
            connection.execute(_MARK, ("a", 2, hashes[1]))

        with connection.transaction():
            connection.execute(_RECORD, ("a", 2, hashes[1]))
            connection.execute(_MARK, ("a", 2, hashes[1]))

        # Backwards or in place: refused whatever the transaction holds.
        for sequence, record_hash in ((1, hashes[0]), (2, hashes[1])):
            with pytest.raises(errors.InsufficientPrivilege, match="only moves"):
                connection.execute(_MOVE, (sequence, record_hash, "a"))
        # Forwards, but to a record of another transaction.
        connection.execute(_RECORD, ("a", 3, hashes[2]))
        with pytest.raises(errors.InsufficientPrivilege, match=refused_record):
            connection.execute(_MOVE, (3, hashes[2], "a"))

        # Savepoints give their rows identifiers of their own.
        with connection.transaction():
            with connection.transaction():
                connection.execute(_RECORD, ("a", 4, hashes[3]))
            with connection.transaction():
                connection.execute(_MOVE, (4, hashes[3], "a"))
        with connection.transaction():
            connection.execute(_RECORD, ("a", 5, hashes[4]))
            with connection.transaction():
                connection.execute(_MOVE, (5, hashes[4], "a"))

        # A record committed while this transaction was open is not its own,
        # although its identifier is higher.
        with stand.login(role) as other:
            with pytest.raises(errors.InsufficientPrivilege, match=refused_record):
                with connection.transaction():
                    connection.execute("SELECT pg_current_xact_id()")
                    other.execute(_RECORD, ("a", 6, hashes[5]))
                    connection.execute(_MOVE, (6, hashes[5], "a"))

    assert stand.marks() == {"a": 5}


def test_the_schema_owner_may_write_a_mark_for_an_older_record(
    stand: _Stand,
) -> None:
    with stand.login("ue_app") as connection:
        connection.execute(_RECORD, ("a", 1, "1" * 64))

    with stand.login("ue_migrator") as owner:
        owner.execute(_MARK, ("a", 1, "1" * 64))

    assert stand.marks() == {"a": 1}


def test_concurrent_writers_keep_every_chain_marked(stand: _Stand) -> None:
    single, first, second = "g-1", UUID(int=1), UUID(int=2)

    async def one(sessions: async_sessionmaker[AsyncSession]) -> None:
        async with sessions() as db, db.begin():
            await _write(db, single)

    async def several(
        sessions: async_sessionmaker[AsyncSession], ids: tuple[UUID, ...]
    ) -> None:
        async with sessions() as db, db.begin():
            await _SIGNER.record_domain_events(
                db,
                event_type="LINKS_CHANGED",
                aggregate_type="schedule",
                events=[(aggregate_id, {}) for aggregate_id in ids],
            )

    async def race() -> None:
        sessions = stand.sessions("ue_app")
        await asyncio.gather(
            *(one(sessions) for _ in range(8)),
            *(several(sessions, (first, second)) for _ in range(4)),
            *(several(sessions, (second, first)) for _ in range(4)),
        )

    asyncio.run(race())

    assert stand.marks() == {single: 8, str(first): 8, str(second): 8}
    report = stand.verify()
    assert report.is_valid
    assert (report.unmarked, report.behind) == (0, 0)


def test_the_backup_login_reads_and_dumps_the_marks_and_changes_none(
    stand: _Stand,
) -> None:
    stand.commit("ue_app", lambda db: _write(db, "g-1", 2))

    with stand.login("ue_backup") as connection:
        assert connection.execute(
            "SELECT aggregate_id, last_sequence FROM public.audit_chain_heads"
        ).fetchall() == [("g-1", 2)]
        # The session may turn its read-only default off: the grants still hold.
        connection.execute("SET default_transaction_read_only = off")
        for statement in (
            "INSERT INTO public.audit_chain_heads VALUES ('t', 'a', 1, 'h', 's')",
            "UPDATE public.audit_chain_heads SET signature = 'h1:other'",
            "DELETE FROM public.audit_chain_heads",
            "TRUNCATE public.audit_chain_heads",
        ):
            with pytest.raises(errors.InsufficientPrivilege):
                connection.execute(statement)

    # As the backup script reads it: with row security off, data included.
    dump = (
        "pg_dump --host=/var/run/postgresql --username=ue_backup "
        f"--dbname={APP_DATABASE} --data-only --table=public.audit_chain_heads "
        "| grep -q g-1"
    )
    assert _run_in_server(stand.server, dump, stand.passwords["ue_backup"]) == 0


def test_two_writers_and_the_marking_step_work_on_one_old_chain(
    stand: _Stand,
) -> None:
    stand.commit("ue_app", lambda db: _write(db, "old", 2, marked=False))

    async def race() -> list[AuditMarkOutcome]:
        writers = stand.sessions("ue_app")
        owner = stand.sessions("ue_migrator")

        async def write() -> None:
            async with writers() as db, db.begin():
                await _write(db, "old")

        async def mark() -> AuditMarkOutcome:
            async with owner() as db, db.begin():
                return await _SIGNER.mark_chain(db, ("grade", "old"))

        results = await asyncio.gather(*(write() for _ in range(6)), mark(), mark())
        return [result for result in results if result is not None]

    outcomes = asyncio.run(race())

    # Whichever came first, the mark ends on the newest record.
    assert set(outcomes) <= {
        AuditMarkOutcome.MARKED,
        AuditMarkOutcome.ADVANCED,
        AuditMarkOutcome.CURRENT,
    }
    assert stand.marks() == {"old": 8}
    report = stand.verify()
    assert report.is_valid
    assert (report.unmarked, report.behind) == (0, 0)


def test_old_chains_are_marked_by_the_owner_in_one_step(
    stand: _Stand,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    stand.commit("ue_app", lambda db: _write(db, "old", 2, marked=False))
    assert stand.verify().unmarked == 1
    monkeypatch.setattr(audit_chain, "get_secure_audit_service", lambda: _SIGNER)
    monkeypatch.setattr(audit_chain, "configure_logging", lambda: None)

    def run(role: str, *arguments: str) -> int:
        sessions = stand.sessions(role)
        monkeypatch.setattr(audit_chain, "async_session", sessions)
        monkeypatch.setattr(audit_chain, "engine", sessions.kw["bind"])
        return audit_chain.main(list(arguments))

    assert run("ue_app", "mark") == 1
    assert "runs as the schema owner" in capsys.readouterr().out
    assert stand.marks() == {}

    assert run("ue_migrator", "mark") == 0
    assert stand.marks() == {"old": 2}
    # Reading needs no more than the application's login: one read-only snapshot.
    assert run("ue_app", "verify") == 0
    assert capsys.readouterr().out.splitlines()[-1] == "OK"

    stand.commit("ue_app", lambda db: _write(db, "old"))
    assert stand.marks() == {"old": 3}


def test_downgrade_and_upgrade_keep_the_records_and_say_what_was_lost(
    stand: _Stand, monkeypatch: pytest.MonkeyPatch
) -> None:
    stand.commit("ue_app", lambda db: _write(db, "new", 2))
    url = stand.url("ue_migrator")
    monkeypatch.delenv("DATABASE_URL_FILE", raising=False)
    monkeypatch.setenv("DATABASE_URL", url)
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(ROOT / "alembic"))
    config.set_main_option("sqlalchemy.url", url)

    def schema() -> tuple[object, ...]:
        with stand.login("ue_migrator") as owner:
            row = owner.execute(
                "SELECT to_regclass('public.audit_chain_heads')::text, "
                "to_regproc('public.audit_chain_heads_guard')::text, "
                "(SELECT count(*) FROM public.stored_events)"
            ).fetchone()
        assert row is not None
        return row

    try:
        command.downgrade(config, "202612220005")
        assert schema() == (None, None, 2)
        # Written while the database has no marks: data of the old schema.
        stand.commit("ue_app", lambda db: _write(db, "old", marked=False))
    finally:
        _upgrade_and_maintain(stand.server, stand.passwords["ue_migrator"], monkeypatch)

    assert schema() == ("audit_chain_heads", "audit_chain_heads_guard", 3)
    report = stand.verify()
    assert report.chain_failures == ()
    assert report.unmarked == 1
    assert stand.faults() == [("new", AuditHeadFault.MISSING)]
    with stand.login("ue_app") as connection:
        with pytest.raises(errors.InsufficientPrivilege):
            connection.execute("DELETE FROM public.audit_chain_heads")
    with stand.login("ue_backup") as connection:
        assert connection.execute(
            "SELECT count(*) FROM public.audit_chain_heads"
        ).fetchone() == (0,)
    # The application writes on, and the loss stays reported.
    stand.commit("ue_app", lambda db: _write(db, "new"))
    assert stand.marks() == {}
    assert stand.faults() == [("new", AuditHeadFault.MISSING)]

    # The marking step does not give a lost mark back either.
    outcomes = [
        stand.commit(
            "ue_migrator",
            lambda db, chain=chain: _SIGNER.mark_chain(db, chain),
        )
        for chain in (("grade", "new"), ("grade", "old"))
    ]
    assert outcomes == [AuditMarkOutcome.MISSING, AuditMarkOutcome.MARKED]
    assert stand.marks() == {"old": 1}


def test_a_broken_record_hides_no_fault_of_another_chain(stand: _Stand) -> None:
    for aggregate_id, count in (("g-1", 2), ("g-2", 3), ("g-3", 1)):
        stand.commit("ue_app", lambda db, a=aggregate_id, n=count: _write(db, a, n))
    with stand.login("ue_app") as connection:
        earlier = connection.execute(
            "SELECT last_sequence, last_hash, signature "
            "FROM public.audit_chain_heads WHERE aggregate_id = 'g-3'"
        ).fetchone()

    async def append(db: AsyncSession) -> None:
        await _SIGNER.record_domain_event(
            db,
            event_type="GRADE_ASSIGNED",
            aggregate_type="grade",
            aggregate_id="g-3",
            payload={},
            actor_id=None,
            created_at=_AT,
        )

    stand.commit("ue_app", append)
    with stand.login("ue_migrator") as owner:
        owner.execute(
            "UPDATE public.stored_events SET payload = '{}' "
            "WHERE aggregate_id = 'g-1' AND sequence_number = 2"
        )
        owner.execute("DELETE FROM public.audit_chain_heads WHERE aggregate_id = 'g-2'")
        owner.execute(
            "UPDATE public.audit_chain_heads SET last_sequence = %s, "
            "last_hash = %s, signature = %s WHERE aggregate_id = 'g-3'",
            earlier,
        )
    stand.remove_record("g-2", 3)

    report = stand.verify()

    assert len(report.chain_failures) == 1
    assert sorted(stand.faults()) == [
        ("g-2", AuditHeadFault.MISSING),
        ("g-3", AuditHeadFault.OUTDATED),
    ]
    outcomes = [
        stand.commit(
            "ue_migrator",
            lambda db, a=aggregate_id: _SIGNER.mark_chain(db, ("grade", a)),
        )
        for aggregate_id in ("g-1", "g-2", "g-3")
    ]
    assert outcomes == [
        AuditMarkOutcome.BROKEN,
        AuditMarkOutcome.MISSING,
        AuditMarkOutcome.SUSPECT,
    ]


def test_a_row_without_a_position_does_not_stop_the_audited_writes(
    stand: _Stand,
) -> None:
    stand.commit("ue_app", lambda db: _write(db, "g-1", 2))
    with stand.login("ue_app") as connection:
        connection.execute(
            "INSERT INTO public.stored_events (id, event_type, aggregate_type, "
            "aggregate_id, payload, version, status, error_count, created_at) "
            "VALUES (gen_random_uuid(), 'RAW', 'grade', 'g-1', '{}', 1, "
            "'pending', 0, now())"
        )

    async def one(db: AsyncSession) -> None:
        await _SIGNER.record_domain_event(
            db,
            event_type="GRADE_ASSIGNED",
            aggregate_type="grade",
            aggregate_id="g-1",
            payload={},
            actor_id=None,
            created_at=_AT,
        )

    stand.commit("ue_app", one)

    assert stand.marks() == {"g-1": 3}


def test_verification_reads_the_chains_through_their_index(stand: _Stand) -> None:
    for name in ("g-1", "g-2", "g-3"):
        stand.commit("ue_app", lambda db, name=name: _write(db, name, 3))
    statements = []

    async def verify(db: AsyncSession) -> AuditChainReport:
        execute = db.execute

        async def recording(statement, *args, **kwargs):
            statements.append(statement)
            return await execute(statement, *args, **kwargs)

        db.execute = recording
        return await _SIGNER.verify_chains(db, batch_size=2)

    report = stand.commit("ue_app", verify)
    assert (report.is_valid, report.chains) == (True, 3)
    pages = [
        statement
        for statement in statements
        if statement.column_descriptions[0]["entity"] is StoredEvent
    ]
    with stand.login("ue_app") as connection:
        # What else could answer is made expensive: what stays is what an index
        # allows. A condition that does not match the partial index leaves it
        # unused.
        for option in ("seqscan", "bitmapscan", "sort", "incremental_sort"):
            connection.execute(f"SET enable_{option} = off")
        plans = []
        for statement in pages[:2]:
            compiled = statement.compile(
                dialect=psycopg_dialect.dialect(),
                compile_kwargs={"render_postcompile": True},
            )
            rows = connection.execute(f"EXPLAIN {compiled}", compiled.params)
            plans.append("\n".join(row[0] for row in rows.fetchall()))

    for plan in plans:
        assert "ix_stored_events_chain_order" in plan, plan
        assert "Sort" not in plan, plan
    # The second page starts where the first one ended, not at the first chain.
    assert "Index Cond" in plans[1], plans[1]


def test_a_row_with_a_nul_escape_is_stored_and_verified(stand: _Stand) -> None:
    """The index condition reads the metadata of every new row."""
    with stand.login("ue_app") as connection:
        connection.execute(
            "INSERT INTO public.stored_events (id, event_type, aggregate_type, "
            "aggregate_id, payload, metadata, version, status, error_count, "
            "created_at) VALUES (gen_random_uuid(), 'RAW', 'raw', 'n-1', '{}', "
            "%s::json, 1, 'pending', 0, now())",
            ('{"note": "a\\u0000b"}',),
        )

    assert stand.verify().is_valid


def test_marks_saved_before_a_downgrade_load_back_after_the_upgrade(
    stand: _Stand, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The way back the runbook gives for a rolled-back release."""
    stand.commit("ue_app", lambda db: _write(db, "kept", 2))
    stand.commit("ue_app", lambda db: _write(db, "old", 2, marked=False))
    stand.commit("ue_migrator", lambda db: _SIGNER.mark_chain(db, ("grade", "old")))
    with stand.login("ue_migrator") as owner:
        saved = owner.execute(
            "SELECT aggregate_type, aggregate_id, last_sequence, last_hash, "
            "signature FROM public.audit_chain_heads"
        ).fetchall()
    url = stand.url("ue_migrator")
    monkeypatch.delenv("DATABASE_URL_FILE", raising=False)
    monkeypatch.setenv("DATABASE_URL", url)
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(ROOT / "alembic"))
    config.set_main_option("sqlalchemy.url", url)

    try:
        command.downgrade(config, "202612220005")
    finally:
        _upgrade_and_maintain(stand.server, stand.passwords["ue_migrator"], monkeypatch)
    # An application started before the marks are loaded: a chain whose records
    # carry the flag keeps no mark, one that only ``mark`` marked gets a new one.
    for name in ("kept", "old"):
        stand.commit("ue_app", lambda db, name=name: _write(db, name))
    with stand.login("ue_migrator") as owner:
        for mark in saved:
            owner.execute(
                "INSERT INTO public.audit_chain_heads (aggregate_type, "
                "aggregate_id, last_sequence, last_hash, signature) "
                "VALUES (%s, %s, %s, %s, %s) ON CONFLICT DO NOTHING",
                mark,
            )

    report = stand.verify()
    assert (report.is_valid, report.behind) == (True, 1)
    # The saved mark of "kept" is back; the new one of "old" is not overwritten.
    assert stand.marks() == {"kept": 2, "old": 3}
