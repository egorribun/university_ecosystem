"""Coverage for ``app.services.data_access`` — audit-log write and cleanup helpers.

Mix of two proven patterns (Track C, session 6):
- AsyncMock-repo : ``log_data_access`` / ``batch_log_data_access`` commit-flag branches
- real-DB        : write + cleanup paths via ``db_session`` + ``user_factory``

FK gotcha (#27): ``data_access_logs.actor_user_id`` / ``subject_user_id`` FK is
enforced on the PostgreSQL integration tier (not SQLite). Every directly-seeded
row threads a real ``user_factory()`` id. Partition gotcha (#15):
``data_access_logs`` is RANGE-partitioned by ``created_at`` on PG, so seeded rows
use a *recent* timestamp.
"""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta, tzinfo
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import DataAccessLog, User
from app.services import data_access
from app.services.data_access import (
    _audit_client_ip,
    batch_log_data_access,
    cleanup_access_logs,
    log_data_access,
)


def _request(host: str | None = "1.2.3.4", user_agent: str | None = "pytest-agent"):
    """Minimal ``fastapi.Request`` stand-in exposing ``.client.host`` + ``.headers.get``."""
    client = SimpleNamespace(host=host) if host is not None else None
    headers = {"user-agent": user_agent} if user_agent is not None else {}
    return SimpleNamespace(client=client, headers=headers)


# --------------------------------------------------------------------------- #
# log_data_access — commit-flag + ip/ua extraction (AsyncMock secure service)  #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_log_data_access_skips_commit_when_commit_false():
    db = MagicMock()
    db.commit = AsyncMock()
    fake_dto = MagicMock()
    with patch("app.services.audit_service.get_secure_audit_service") as get_service:
        service = get_service.return_value
        service.create_log = AsyncMock(return_value=fake_dto)
        result = await log_data_access(
            db,
            actor_user_id=uuid.uuid4(),
            subject_user_id=None,
            resource_type="user",
            action="read",
            request=_request(host="9.9.9.9", user_agent="UA"),
            commit=False,
        )

    assert result is fake_dto
    service.create_log.assert_awaited_once()
    created = service.create_log.call_args.kwargs
    assert created["resource_type"] == "user"
    assert created["action"] == "read"
    assert created["ip_address"] == "9.9.9.9"
    assert created["user_agent"] == "UA"
    db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_log_data_access_handles_missing_client_and_commits():
    db = MagicMock()
    db.commit = AsyncMock()
    with patch("app.services.audit_service.get_secure_audit_service") as get_service:
        service = get_service.return_value
        service.create_log = AsyncMock(return_value=MagicMock())
        await log_data_access(
            db,
            actor_user_id=None,
            subject_user_id=None,
            resource_type="system",
            action="cleanup",
            request=_request(host=None, user_agent=None),
            commit=True,
        )

    created = service.create_log.call_args.kwargs
    assert created["ip_address"] == "unknown"  # request.client is None
    assert created["user_agent"] is None  # header absent
    db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_log_data_access_persists_and_signs(db_session, user_factory):
    actor = await user_factory()
    subject = await user_factory()
    dto = await log_data_access(
        db_session,
        actor_user_id=actor.id,
        subject_user_id=subject.id,
        resource_type="profile",
        action="update",
        request=_request(host="1.2.3.4", user_agent="real-agent"),
        resource_id="42",
        context={"field": "name"},
    )
    assert dto.actor_user_id == actor.id
    assert dto.subject_user_id == subject.id
    assert dto.action == "update"
    assert dto.resource_id == "42"
    assert dto.signature and dto.signature.startswith("v2:")


# --------------------------------------------------------------------------- #
# batch_log_data_access — empty short-circuit + commit-flag                    #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_batch_log_data_access_empty_is_noop():
    db = MagicMock()
    db.commit = AsyncMock()
    with patch("app.services.audit_service.get_secure_audit_service") as get_service:
        await batch_log_data_access(db, entries=[], request=_request())
        get_service.assert_not_called()
    db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_batch_log_data_access_builds_entries_and_honors_commit_flag():
    db = MagicMock()
    db.commit = AsyncMock()
    with patch("app.services.audit_service.get_secure_audit_service") as get_service:
        service = get_service.return_value
        service.create_logs = AsyncMock()
        await batch_log_data_access(
            db,
            entries=[
                {"actor_user_id": uuid.uuid4(), "resource_type": "user", "action": "a"},
                {"resource_type": None, "action": None, "resource_id": None},
            ],
            request=_request(host="5.5.5.5", user_agent="batch-agent"),
            commit=False,
        )

    service.create_logs.assert_awaited_once()
    built = service.create_logs.call_args.kwargs["entries"]
    assert len(built) == 2
    assert all(entry["ip_address"] == "5.5.5.5" for entry in built)
    assert all(entry["user_agent"] == "batch-agent" for entry in built)
    db.commit.assert_not_awaited()


# --------------------------------------------------------------------------- #
@pytest.mark.asyncio
@pytest.mark.parametrize("commit", [True, False])
async def test_batch_audit_commit_controls_durability(db_session, commit):
    resource_id = str(uuid.uuid4())
    await batch_log_data_access(
        db_session,
        entries=[
            {"resource_type": "profile", "resource_id": resource_id, "action": "read"}
        ],
        request=_request(),
        commit=commit,
    )
    await db_session.rollback()

    rows = (
        (
            await db_session.execute(
                select(DataAccessLog).where(DataAccessLog.resource_id == resource_id)
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == int(commit)
    if commit:
        assert rows[0].action == "read"
        assert rows[0].signature and rows[0].signature.startswith("v2:")


@pytest.mark.asyncio
@pytest.mark.parametrize("writer", ["single", "batch"])
async def test_active_access_writers_use_verifiable_canonical_signatures(
    db_session, user_factory, monkeypatch, writer: str
):
    from app.services.audit_service import SecureAuditService

    secure_audit = SecureAuditService(signing_key=b"synthetic-access-audit-key")
    monkeypatch.setattr(
        "app.services.audit_service.get_secure_audit_service",
        lambda: secure_audit,
    )
    actor = await user_factory(role="admin")
    subject = await user_factory(role="student")
    resource_id = f"sec03-{writer}-{uuid.uuid4()}"
    context = {"field": "synthetic"}

    if writer == "single":
        await log_data_access(
            db_session,
            actor_user_id=actor.id,
            subject_user_id=subject.id,
            resource_type="profile",
            resource_id=resource_id,
            action="read",
            context=context,
            request=_request(host="192.0.2.10", user_agent="synthetic-agent"),
            commit=False,
        )
    else:
        await batch_log_data_access(
            db_session,
            entries=[
                {
                    "actor_user_id": actor.id,
                    "subject_user_id": subject.id,
                    "resource_type": "profile",
                    "resource_id": resource_id,
                    "action": "read",
                    "context": context,
                }
            ],
            request=_request(host="192.0.2.10", user_agent="synthetic-agent"),
            commit=False,
        )

    log = await db_session.scalar(
        select(DataAccessLog).where(DataAccessLog.resource_id == resource_id)
    )
    assert log is not None
    assert log.signature is not None and log.signature.startswith("v2:")
    assert log.signature == secure_audit._compute_signature(log)
    assert secure_audit.verify_integrity(log) is True


# cleanup_access_logs — retention guard + prune-returns-zero                   #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
@pytest.mark.parametrize("retention", [0, -5])
async def test_cleanup_access_logs_non_positive_retention_returns_zero(retention):
    # No DB access required: the guard returns before touching a session.
    assert await cleanup_access_logs(db=None, retention_days=retention) == 0


@pytest.mark.asyncio
async def test_cleanup_access_logs_keeps_recent_rows(db_session, user_factory):
    actor = await user_factory()
    db_session.add(
        DataAccessLog(
            actor_user_id=actor.id,
            resource_type="user",
            action="read",
            created_at=datetime.now(UTC),  # recent → newer than the 180-day cutoff
        )
    )
    await db_session.flush()
    pruned = await cleanup_access_logs(db=db_session, retention_days=180)
    assert pruned == 0


@pytest.mark.asyncio
async def test_log_data_access_records_forwarded_client_behind_trusted_gateway(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Audit rows record the client, not the gateway peer."""
    from app.core.config import settings

    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.0/8"])
    db = MagicMock()
    db.commit = AsyncMock()
    gateway_request = SimpleNamespace(
        client=SimpleNamespace(host="10.0.0.5"),
        headers={"X-Forwarded-For": "203.0.113.8", "user-agent": "pytest-agent"},
    )
    with patch("app.services.audit_service.get_secure_audit_service") as get_service:
        service = get_service.return_value
        service.create_log = AsyncMock(return_value=MagicMock())
        await log_data_access(
            db,
            actor_user_id=None,
            subject_user_id=None,
            resource_type="system",
            action="read",
            request=gateway_request,
            commit=False,
        )

    assert service.create_log.call_args.kwargs["ip_address"] == "203.0.113.8"


@pytest.mark.asyncio
async def test_cleanup_keeps_access_logs_for_180_days_by_default(
    db_session, user_factory
):
    actor = await user_factory()
    now = datetime.now(UTC)
    db_session.add_all(
        DataAccessLog(
            actor_user_id=actor.id,
            resource_type="user",
            resource_id=resource,
            action="read",
            created_at=now - age,
        )
        for resource, age in (
            ("expired", timedelta(days=180, hours=12)),
            ("retained", timedelta(days=179, hours=12)),
        )
    )
    await db_session.flush()

    assert await cleanup_access_logs(db=db_session) == 1
    remaining = await db_session.scalars(
        select(DataAccessLog.resource_id).where(DataAccessLog.actor_user_id == actor.id)
    )
    assert remaining.all() == ["retained"]


@pytest.mark.asyncio
async def test_access_writers_stamp_utc_and_an_empty_context(
    db_session, user_factory, monkeypatch
):
    stamp = datetime(2026, 6, 1, 12, tzinfo=UTC)

    class _Clock:
        @staticmethod
        def now(tz=None):
            # A writer that asks for local time gets an unmistakably wrong value.
            return stamp if tz is UTC else datetime(2020, 1, 1)

    monkeypatch.setattr("app.services.data_access.datetime", _Clock)
    actor = await user_factory()
    single = await log_data_access(
        db_session,
        actor_user_id=actor.id,
        subject_user_id=None,
        resource_type="profile",
        action="view",
        request=_request(),
        commit=False,
    )
    await batch_log_data_access(
        db_session,
        entries=[
            {"actor_user_id": actor.id, "resource_type": "profile", "action": "list"}
        ],
        request=_request(),
        commit=False,
    )

    batched = await db_session.scalar(
        select(DataAccessLog).where(
            DataAccessLog.actor_user_id == actor.id, DataAccessLog.action == "list"
        )
    )

    assert single.created_at.replace(tzinfo=UTC) == stamp
    assert batched.created_at.replace(tzinfo=UTC) == stamp
    assert batched.context == {}


_FIXED_UTC_NOW = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)


_NAIVE_FALLBACK_NOW = datetime(2020, 1, 1, 0, 0, 0)


class _ClockStub:
    @staticmethod
    def now(tz: tzinfo | None = None) -> datetime:
        if tz is UTC:
            return _FIXED_UTC_NOW
        return _NAIVE_FALLBACK_NOW


class _EmptyScalars:
    def all(self) -> list[DataAccessLog]:
        return []


class _EmptyResult:
    def scalars(self) -> _EmptyScalars:
        return _EmptyScalars()


def _http_request(*, client_host: str | None = "198.51.100.7") -> Request:
    client = (client_host, 12345) if client_host is not None else None
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/",
            "headers": [(b"user-agent", b"mut-agent")],
            "client": client,
        }
    )


def test_audit_client_ip_returns_unknown_when_client_missing() -> None:
    assert _audit_client_ip(_http_request(client_host=None)) == "unknown"


@pytest.mark.asyncio
async def test_log_data_access_uses_utc_clock_timestamp(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(data_access, "datetime", _ClockStub)
    actor = await user_factory()

    dto = await log_data_access(
        db_session,
        actor_user_id=actor.id,
        subject_user_id=None,
        resource_type="profile",
        action="view",
        request=_http_request(),
        commit=False,
    )

    assert dto.created_at.replace(tzinfo=UTC) == _FIXED_UTC_NOW


@pytest.mark.asyncio
async def test_batch_log_data_access_uses_utc_clock_and_defaults_context_to_empty_dict(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(data_access, "datetime", _ClockStub)
    actor = await user_factory()
    resource_id = f"batch-{uuid.uuid4()}"

    await batch_log_data_access(
        db_session,
        entries=[
            {
                "actor_user_id": actor.id,
                "resource_type": "profile",
                "resource_id": resource_id,
                "action": "read",
            }
        ],
        request=_http_request(),
        commit=False,
    )

    stored = await db_session.scalar(
        select(DataAccessLog).where(DataAccessLog.resource_id == resource_id)
    )
    assert stored is not None
    assert stored.created_at.replace(tzinfo=UTC) == _FIXED_UTC_NOW
    assert stored.context == {}


@pytest.mark.asyncio
async def test_cleanup_access_logs_default_retention_prunes_at_180_days(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    actor = await user_factory()
    now = datetime.now(UTC)
    expired = DataAccessLog(
        actor_user_id=actor.id,
        resource_type="user",
        resource_id=f"expired-{uuid.uuid4()}",
        action="read",
        created_at=now - timedelta(days=180, hours=12),
    )
    retained = DataAccessLog(
        actor_user_id=actor.id,
        resource_type="user",
        resource_id=f"retained-{uuid.uuid4()}",
        action="read",
        created_at=now - timedelta(days=179, hours=12),
    )
    db_session.add_all([expired, retained])
    await db_session.flush()

    pruned = await cleanup_access_logs(db=db_session)

    assert pruned == 1
    remaining_ids = set(
        (
            await db_session.execute(
                select(DataAccessLog.resource_id).where(
                    DataAccessLog.actor_user_id == actor.id
                )
            )
        )
        .scalars()
        .all()
    )
    assert remaining_ids == {retained.resource_id}


@pytest.mark.asyncio
async def test_writers_keep_who_and_what_was_accessed(db_session, user_factory):
    actor, subject = await user_factory(), await user_factory()
    single = await log_data_access(
        db_session,
        actor_user_id=actor.id,
        subject_user_id=subject.id,
        resource_type="profile",
        resource_id="one",
        action="view",
        request=_request(),
        commit=False,
    )
    await batch_log_data_access(
        db_session,
        entries=[
            {
                "actor_user_id": actor.id,
                "subject_user_id": subject.id,
                "resource_type": "grade",
                "resource_id": "two",
                "action": "list",
                "context": {"page": 2},
            }
        ],
        request=_request(),
        commit=False,
    )

    batched = await db_session.scalar(
        select(DataAccessLog).where(
            DataAccessLog.actor_user_id == actor.id, DataAccessLog.action == "list"
        )
    )

    assert (single.resource_type, single.resource_id) == ("profile", "one")
    assert (
        batched.subject_user_id,
        batched.resource_type,
        batched.resource_id,
        batched.context,
    ) == (subject.id, "grade", "two", {"page": 2})
