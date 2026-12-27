"""``python -m app.management.audit_chain``: what it prints, writes and returns."""

from __future__ import annotations

import asyncio
import runpy
import sys
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import create_engine, delete, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core import database
from app.management import audit_chain
from app.models.domain_events import AuditChainHead, StoredEvent
from app.services.audit_service import SecureAuditService

_AT = datetime(2026, 3, 4, 5, 6, 7, tzinfo=UTC)


class _Cli:
    """The command over a database of its own."""

    def __init__(self, path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        schema = create_engine(f"sqlite:///{path.as_posix()}")
        StoredEvent.__table__.create(schema)
        AuditChainHead.__table__.create(schema)
        schema.dispose()
        engine = create_async_engine(
            f"sqlite+aiosqlite:///{path.as_posix()}", poolclass=NullPool
        )
        self.sessions = async_sessionmaker(engine, expire_on_commit=False)
        self.signer = SecureAuditService(signing_key=b"command-head-key")
        self.disposed = AsyncMock()
        self.log_stream_is_stderr: list[bool] = []
        monkeypatch.setattr(audit_chain, "async_session", self.sessions)
        monkeypatch.setattr(
            audit_chain, "engine", SimpleNamespace(dispose=self.disposed)
        )
        monkeypatch.setattr(
            audit_chain, "get_secure_audit_service", lambda: self.signer
        )
        monkeypatch.setattr(
            audit_chain,
            "configure_logging",
            lambda: self.log_stream_is_stderr.append(sys.stdout is sys.stderr),
        )

    def commit(self, work: Callable[..., Awaitable[object]]) -> object:
        async def run() -> object:
            async with self.sessions() as db, db.begin():
                return await work(db)

        return asyncio.run(run())

    def write(self, aggregate_id: str, count: int = 1) -> list[StoredEvent]:
        async def work(db) -> list[StoredEvent]:
            return [
                await self.signer.record_domain_event(
                    db,
                    event_type="GRADE_ASSIGNED",
                    aggregate_type="grade",
                    aggregate_id=aggregate_id,
                    payload={},
                    created_at=_AT,
                )
                for _ in range(count)
            ]

        return self.commit(work)

    def run(self, *arguments: str) -> int:
        return audit_chain.main(list(arguments))


@pytest.fixture
def cli(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> _Cli:
    return _Cli(tmp_path / "audit.sqlite", monkeypatch)


def _forget_marks(cli: _Cli) -> None:
    cli.commit(lambda db: db.execute(delete(AuditChainHead)))


def test_verify_reports_a_clean_database_and_writes_a_checkpoint(
    cli: _Cli, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    cli.write("g-1", 2)
    target = tmp_path / "checkpoint.json"

    assert cli.run("verify", "--write-checkpoint", str(target)) == 0

    assert capsys.readouterr().out.splitlines() == [
        "Chains: 1; not yet marked: 0; marks behind the newest record: 0; "
        "head faults: 0",
        f"Checkpoint written: {target}",
        "OK",
    ]
    checkpoint = cli.signer.read_checkpoint(target.read_text(encoding="utf-8"))
    assert list(checkpoint.chains) == [("grade", "g-1")]
    assert cli.log_stream_is_stderr == [True]
    cli.disposed.assert_awaited_once()

    assert cli.run("verify", "--checkpoint", str(target)) == 0
    assert capsys.readouterr().out.splitlines()[-1] == "OK"


def test_verify_names_every_cut_chain_and_writes_no_checkpoint(
    cli: _Cli, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    removed = [cli.write("g-1", 2)[-1], cli.write("g-2", 2)[-1]]
    cli.commit(
        lambda db: db.execute(
            delete(StoredEvent).where(StoredEvent.id.in_([e.id for e in removed]))
        )
    )
    target = tmp_path / "checkpoint.json"

    assert cli.run("verify", "--write-checkpoint", str(target)) == 1

    lines = capsys.readouterr().out.splitlines()
    assert [line.split(":")[0] for line in lines[:2]] == [
        "BROKEN grade/g-1 [shortened]",
        "BROKEN grade/g-2 [shortened]",
    ]
    assert lines[2].endswith("head faults: 2")
    assert len(lines) == 3
    assert not target.exists()


def test_verify_names_the_first_record_that_does_not_verify(
    cli: _Cli, capsys: pytest.CaptureFixture[str]
) -> None:
    (event,) = cli.write("g-1")
    cli.commit(
        lambda db: db.execute(
            update(StoredEvent)
            .where(StoredEvent.id == event.id)
            .values(payload={"score": 100})
        )
    )

    assert cli.run("verify") == 1

    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith(f"BROKEN chain at event {event.id}: ")
    assert lines[1] == "Chains after the first broken record were not read."


def test_an_older_consistent_database_is_told_apart_by_the_checkpoint(
    cli: _Cli, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    cli.write("g-1")
    target = tmp_path / "checkpoint.json"
    later = tmp_path / "later.json"

    cli.write("g-2", 2)
    assert cli.run("verify", "--write-checkpoint", str(target)) == 0
    capsys.readouterr()
    # The state before the second chain was written: nothing is inconsistent.
    cli.commit(
        lambda db: db.execute(
            delete(StoredEvent).where(StoredEvent.aggregate_id == "g-2")
        )
    )
    cli.commit(
        lambda db: db.execute(
            delete(AuditChainHead).where(AuditChainHead.aggregate_id == "g-2")
        )
    )

    arguments = ("--checkpoint", str(target), "--write-checkpoint", str(later))
    assert cli.run("verify", *arguments) == 3

    checkpoint = cli.signer.read_checkpoint(target.read_text(encoding="utf-8"))
    assert capsys.readouterr().out.splitlines() == [
        f"BEHIND CHECKPOINT grade/g-2: record 2 of {checkpoint.created_at} is not "
        "there",
        "A restore or a rollback of the database to an earlier time explains this. "
        "If none happened, records were removed.",
        "Chains: 1; not yet marked: 0; marks behind the newest record: 0; "
        "head faults: 0",
    ]
    assert not later.exists()


@pytest.mark.parametrize("content", [None, "not a checkpoint"])
def test_verify_refuses_a_checkpoint_it_cannot_use(
    cli: _Cli, tmp_path: Path, capsys: pytest.CaptureFixture[str], content: str | None
) -> None:
    target = tmp_path / "checkpoint.json"
    if content is not None:
        target.write_text(content, encoding="utf-8")

    assert cli.run("verify", "--checkpoint", str(target)) == 1

    assert capsys.readouterr().out.startswith(f"Checkpoint {target} cannot be used: ")


def test_a_checkpoint_that_cannot_be_written_fails_the_run(
    cli: _Cli, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    cli.write("g-1")
    target = tmp_path / "no-such-directory" / "checkpoint.json"

    assert cli.run("verify", "--write-checkpoint", str(target)) == 1

    last = capsys.readouterr().out.splitlines()[-1]
    assert last.startswith(f"Checkpoint {target} cannot be written: ")


def test_mark_marks_old_chains_and_names_the_ones_it_skips(
    cli: _Cli, capsys: pytest.CaptureFixture[str]
) -> None:
    cli.write("g-1", 2)
    cli.write("g-2", 2)
    cli.write("g-3")
    _forget_marks(cli)
    cli.commit(
        lambda db: db.execute(
            update(StoredEvent)
            .where(StoredEvent.aggregate_id == "g-3")
            .values(payload={"score": 100})
        )
    )

    assert cli.run("mark") == 1

    reason = "its records were written with a mark that is gone "
    assert capsys.readouterr().out.splitlines() == [
        f"SKIPPED grade/g-1: {reason}(see --accept-missing-marks in the runbook)",
        f"SKIPPED grade/g-2: {reason}(see --accept-missing-marks in the runbook)",
        "SKIPPED grade/g-3: its records do not verify",
        "Chains: 3; marked: 0; advanced: 0; current: 0; broken: 1; suspect: 0; "
        "missing: 2",
    ]

    assert cli.run("mark", "--accept-missing-marks") == 1
    assert capsys.readouterr().out.splitlines()[-1] == (
        "Chains: 3; marked: 2; advanced: 0; current: 0; broken: 1; suspect: 0; "
        "missing: 0"
    )


def test_mark_succeeds_when_nothing_is_skipped(
    cli: _Cli, capsys: pytest.CaptureFixture[str]
) -> None:
    cli.write("g-1")

    assert cli.run("mark") == 0

    assert capsys.readouterr().out.splitlines() == [
        "Chains: 1; marked: 0; advanced: 0; current: 1; broken: 0; suspect: 0; "
        "missing: 0"
    ]


def _postgres_session(*, scalar: object = None) -> MagicMock:
    db = AsyncMock()
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    )
    db.scalar.return_value = scalar
    factory = MagicMock()
    factory.return_value.__aenter__ = AsyncMock(return_value=db)
    factory.return_value.__aexit__ = AsyncMock(return_value=False)
    factory.db = db
    return factory


def test_only_the_schema_owner_may_mark(
    cli: _Cli, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    sessions = _postgres_session(scalar=False)
    monkeypatch.setattr(audit_chain, "async_session", sessions)

    assert cli.run("mark") == 1

    assert capsys.readouterr().out == (
        "mark runs as the schema owner (Compose: the migrations service).\n"
    )
    sessions.db.execute.assert_not_awaited()


def test_the_schema_owner_goes_on_to_the_chains(
    cli: _Cli, monkeypatch: pytest.MonkeyPatch
) -> None:
    sessions = _postgres_session(scalar=True)
    monkeypatch.setattr(audit_chain, "async_session", sessions)
    cli.signer.list_chains = AsyncMock(return_value=[])

    assert cli.run("mark") == 0

    cli.signer.list_chains.assert_awaited_once_with(sessions.db)


def test_verify_reads_postgresql_from_one_read_only_snapshot(
    cli: _Cli, monkeypatch: pytest.MonkeyPatch
) -> None:
    sessions = _postgres_session()
    monkeypatch.setattr(audit_chain, "async_session", sessions)
    calls: list[str] = []
    sessions.db.connection.side_effect = lambda **_: calls.append("snapshot")

    async def verify_chains(db):
        calls.append("read")
        return SimpleNamespace(
            chain_failure=None,
            head_problems=(),
            chains={},
            unmarked=0,
            behind=0,
            is_valid=True,
        )

    cli.signer.verify_chains = verify_chains

    assert cli.run("verify") == 0

    assert calls == ["snapshot", "read"]
    sessions.db.connection.assert_awaited_once_with(
        execution_options={
            "isolation_level": "REPEATABLE READ",
            "postgresql_readonly": True,
        }
    )


def test_a_subcommand_is_required(cli: _Cli) -> None:
    with pytest.raises(SystemExit) as stopped:
        cli.run()

    assert stopped.value.code == 2
    cli.disposed.assert_not_awaited()


def test_module_entrypoint_exits_with_the_command_status(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    engine = MagicMock()
    engine.dispose = AsyncMock()
    monkeypatch.setattr(database, "engine", engine)
    monkeypatch.setattr(sys, "argv", ["audit_chain", "--help"])
    # runpy executes a fresh copy; drop the cached module so it is not re-imported.
    monkeypatch.delitem(sys.modules, "app.management.audit_chain")

    with pytest.raises(SystemExit) as stopped:
        runpy.run_module("app.management.audit_chain", run_name="__main__")

    assert stopped.value.code == 0
    assert "mark" in capsys.readouterr().out
