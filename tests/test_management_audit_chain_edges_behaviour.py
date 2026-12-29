"""Edge behaviour of ``python -m app.management.audit_chain`` CLI and ownership gate."""

from __future__ import annotations

import sys
from types import SimpleNamespace, TracebackType
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import Executable
from sqlalchemy.exc import ArgumentError

from app.management import audit_chain
from app.services.audit_service import AuditMarkOutcome


class _Transaction:
    def __init__(self, owner: _PostgresSession) -> None:
        self._owner = owner

    async def __aenter__(self) -> _Transaction:
        self._owner.begin_entries += 1
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        if exc_type is None:
            self._owner.begin_commits += 1
        return False


class _PostgresSession:
    """Async session boundary that requires executable SQL statements."""

    def __init__(self, *, is_owner: bool) -> None:
        self._is_owner = is_owner
        self.scalar_calls = 0
        self.begin_entries = 0
        self.begin_commits = 0

    def get_bind(self) -> SimpleNamespace:
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

    async def scalar(self, statement: object) -> bool:
        if not isinstance(statement, Executable):
            raise ArgumentError(
                f"Executable SQL or text() construct expected, got {statement!r}."
            )
        self.scalar_calls += 1
        return self._is_owner

    def begin(self) -> _Transaction:
        return _Transaction(self)

    async def __aenter__(self) -> _PostgresSession:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False


class _PostgresSessionFactory:
    def __init__(self, *, is_owner: bool) -> None:
        self._is_owner = is_owner
        self.sessions: list[_PostgresSession] = []

    def __call__(self) -> _PostgresSession:
        session = _PostgresSession(is_owner=self._is_owner)
        self.sessions.append(session)
        return session


class _StubAuditService:
    def __init__(
        self,
        chains: list[tuple[str, str]],
        outcomes: list[AuditMarkOutcome],
    ) -> None:
        self._chains = chains
        self._outcomes = iter(outcomes)
        self.list_calls: list[_PostgresSession] = []
        self.mark_calls: list[tuple[_PostgresSession, tuple[str, str]]] = []

    async def list_chains(self, db: _PostgresSession) -> list[tuple[str, str]]:
        self.list_calls.append(db)
        return list(self._chains)

    async def mark_chain(
        self, db: _PostgresSession, chain: tuple[str, str]
    ) -> AuditMarkOutcome:
        self.mark_calls.append((db, chain))
        return next(self._outcomes)


def _configure_help_env(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    monkeypatch.setattr(sys, "argv", ["audit_chain"])
    monkeypatch.setenv("COLUMNS", "80")
    monkeypatch.setenv("NO_COLOR", "1")
    monkeypatch.setenv("PYTHON_COLORS", "0")
    disposed = AsyncMock()
    monkeypatch.setattr(audit_chain, "engine", SimpleNamespace(dispose=disposed))
    return disposed


def _configure_postgres_mark(
    monkeypatch: pytest.MonkeyPatch,
    *,
    is_owner: bool,
    chains: list[tuple[str, str]],
    outcomes: list[AuditMarkOutcome],
) -> tuple[_PostgresSessionFactory, _StubAuditService, AsyncMock, list[bool]]:
    factory = _PostgresSessionFactory(is_owner=is_owner)
    service = _StubAuditService(chains, outcomes)
    disposed = AsyncMock()
    log_stream_is_stderr: list[bool] = []
    monkeypatch.setattr(audit_chain, "async_session", factory)
    monkeypatch.setattr(audit_chain, "get_secure_audit_service", lambda: service)
    monkeypatch.setattr(audit_chain, "engine", SimpleNamespace(dispose=disposed))
    monkeypatch.setattr(
        audit_chain,
        "configure_logging",
        lambda: log_stream_is_stderr.append(sys.stdout is sys.stderr),
    )
    return factory, service, disposed, log_stream_is_stderr


def test_help_output_describes_program_and_subcommands(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    disposed = _configure_help_env(monkeypatch)

    with pytest.raises(SystemExit) as stopped:
        audit_chain.main(["--help"])

    assert stopped.value.code == 0
    lines = [line.lstrip() for line in capsys.readouterr().out.splitlines()]
    assert len(lines) == 11
    assert lines[0] == (
        "usage: python -m app.management.audit_chain [-h] {verify,mark} ..."
    )
    assert lines[1] == ""
    assert lines[2] == "Verify the audit hash chains and their head marks."
    assert lines[3] == ""
    assert lines[4] == "positional arguments:"
    assert lines[5] == "{verify,mark}"
    assert lines[6].split(maxsplit=1) == [
        "verify",
        "check every chain and head mark",
    ]
    assert lines[7].split(maxsplit=1) == [
        "mark",
        "give existing chains their head mark",
    ]
    assert lines[8] == ""
    assert lines[9] == "options:"
    assert lines[10].split(maxsplit=2) == [
        "-h,",
        "--help",
        "show this help message and exit",
    ]
    disposed.assert_not_awaited()


@pytest.mark.parametrize("subcommand", ["verify", "mark"])
def test_subcommand_help_uses_program_name(
    subcommand: str,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    disposed = _configure_help_env(monkeypatch)

    with pytest.raises(SystemExit) as stopped:
        audit_chain.main([subcommand, "--help"])

    assert stopped.value.code == 0
    lines = [line.lstrip() for line in capsys.readouterr().out.splitlines()]
    assert len(lines) == 4
    assert lines[0] == f"usage: python -m app.management.audit_chain {subcommand} [-h]"
    assert lines[1] == ""
    assert lines[2] == "options:"
    assert lines[3].split(maxsplit=2) == [
        "-h,",
        "--help",
        "show this help message and exit",
    ]
    disposed.assert_not_awaited()


def test_mark_rejects_postgresql_non_owner_after_executable_check(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    factory, service, disposed, log_stream_is_stderr = _configure_postgres_mark(
        monkeypatch,
        is_owner=False,
        chains=[],
        outcomes=[],
    )

    assert audit_chain.main(["mark"]) == 1

    assert capsys.readouterr().out == (
        "mark runs as the schema owner (Compose: the migrations service).\n"
    )
    assert len(factory.sessions) == 1
    assert factory.sessions[0].scalar_calls == 1
    assert factory.sessions[0].begin_entries == 0
    assert factory.sessions[0].begin_commits == 0
    assert service.list_calls == []
    assert service.mark_calls == []
    assert log_stream_is_stderr == [True]
    disposed.assert_awaited_once()


def test_mark_checks_ownership_and_marks_each_chain_in_its_own_transaction(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    chains = [("grade", "g-1"), ("grade", "g-2")]
    factory, service, disposed, log_stream_is_stderr = _configure_postgres_mark(
        monkeypatch,
        is_owner=True,
        chains=chains,
        outcomes=[AuditMarkOutcome.MARKED, AuditMarkOutcome.SUSPECT],
    )

    assert audit_chain.main(["mark"]) == 1

    assert capsys.readouterr().out.splitlines() == [
        "SKIPPED grade/g-2: its head mark disagrees with its records",
        "Chains: 2; marked: 1; advanced: 0; current: 0; broken: 0; suspect: 1; "
        "missing: 0",
    ]
    assert len(factory.sessions) == 3
    assert factory.sessions[0].scalar_calls == 1
    assert factory.sessions[0].begin_entries == 0
    assert factory.sessions[0].begin_commits == 0
    for session in factory.sessions[1:]:
        assert session.scalar_calls == 0
        assert session.begin_entries == 1
        assert session.begin_commits == 1
    assert service.list_calls == [factory.sessions[0]]
    assert service.mark_calls == [
        (factory.sessions[1], ("grade", "g-1")),
        (factory.sessions[2], ("grade", "g-2")),
    ]
    assert log_stream_is_stderr == [True]
    disposed.assert_awaited_once()


def test_mark_returns_zero_when_all_postgresql_chains_complete(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    chains = [("grade", "g-1"), ("grade", "g-2"), ("grade", "g-3")]
    factory, service, disposed, log_stream_is_stderr = _configure_postgres_mark(
        monkeypatch,
        is_owner=True,
        chains=chains,
        outcomes=[
            AuditMarkOutcome.MARKED,
            AuditMarkOutcome.ADVANCED,
            AuditMarkOutcome.CURRENT,
        ],
    )

    assert audit_chain.main(["mark"]) == 0

    assert capsys.readouterr().out.splitlines() == [
        "Chains: 3; marked: 1; advanced: 1; current: 1; broken: 0; suspect: 0; "
        "missing: 0"
    ]
    assert len(factory.sessions) == 4
    assert factory.sessions[0].scalar_calls == 1
    assert factory.sessions[0].begin_entries == 0
    for session in factory.sessions[1:]:
        assert session.scalar_calls == 0
        assert session.begin_entries == 1
        assert session.begin_commits == 1
    assert service.list_calls == [factory.sessions[0]]
    assert service.mark_calls == [
        (factory.sessions[1], ("grade", "g-1")),
        (factory.sessions[2], ("grade", "g-2")),
        (factory.sessions[3], ("grade", "g-3")),
    ]
    assert log_stream_is_stderr == [True]
    disposed.assert_awaited_once()
