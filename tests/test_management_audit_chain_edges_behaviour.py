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
