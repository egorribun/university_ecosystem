"""Coverage for ``app.services.data_access`` — audit-log write/export helpers.

Mix of three proven patterns (Track C, session 6):
- pure-fn        : ``serialize_access_logs_csv`` / ``_normalize_time``
- AsyncMock-repo : ``log_data_access`` / ``batch_log_data_access`` commit-flag branches
- real-DB        : export + cleanup paths via ``db_session`` + ``user_factory``

FK gotcha (#27): ``data_access_logs.actor_user_id`` / ``subject_user_id`` FK is
enforced on the PostgreSQL integration tier (not SQLite). Every directly-seeded
row threads a real ``user_factory()`` id. Partition gotcha (#15):
``data_access_logs`` is RANGE-partitioned by ``created_at`` on PG, so seeded rows
use a *recent* timestamp.
"""

from __future__ import annotations

import csv
import io
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import select

from app.models.logs import DataAccessLog
from app.schemas.dtos.audit import DataAccessLogDTO
from app.services.data_access import (
    _normalize_time,
    batch_log_data_access,
    cleanup_access_logs,
    export_access_logs_stream,
    log_data_access,
)


def _request(host: str | None = "1.2.3.4", user_agent: str | None = "pytest-agent"):
    """Minimal ``fastapi.Request`` stand-in exposing ``.client.host`` + ``.headers.get``."""
    client = SimpleNamespace(host=host) if host is not None else None
    headers = {"user-agent": user_agent} if user_agent is not None else {}
    return SimpleNamespace(client=client, headers=headers)


def _dto(**overrides) -> DataAccessLogDTO:
    base = {
        "id": uuid.uuid4(),
        "actor_user_id": uuid.uuid4(),
        "subject_user_id": None,
        "resource_type": "user",
        "resource_id": "1",
        "action": "read",
        "context": {"k": "v"},
        "ip_address": "1.1.1.1",
        "user_agent": "UA",
        "created_at": datetime.now(UTC),
        "signature": "sig",
    }
    base.update(overrides)
    return DataAccessLogDTO(**base)


# --------------------------------------------------------------------------- #
# _normalize_time — pure                                                       #
# --------------------------------------------------------------------------- #


def test_normalize_time_none_naive_and_aware():
    assert _normalize_time(None) is None

    naive = datetime(2026, 1, 2, 3, 4, 5)
    normalized = _normalize_time(naive)
    assert normalized is not None and normalized.tzinfo == UTC

    aware = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)
    assert _normalize_time(aware) == aware


# --------------------------------------------------------------------------- #
# serialize_access_logs_csv — pure                                            #
# --------------------------------------------------------------------------- #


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


# --------------------------------------------------------------------------- #
# export_access_logs / _stream — filters + DTO + CSV-injection sanitize        #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_export_access_logs_stream_sanitizes_csv_injection(
    db_session, user_factory
):
    actor = await user_factory()
    db_session.add(
        DataAccessLog(
            actor_user_id=actor.id,
            resource_type="=danger",  # formula-injection prefix
            resource_id="+1",
            action="-read",
            context={"k": "v"},
            ip_address="1.1.1.1",
            user_agent="@evil",
            created_at=datetime.now(UTC),
        )
    )
    await db_session.flush()

    chunks = [chunk async for chunk in export_access_logs_stream(db_session)]
    full = "".join(chunks)
    assert full.startswith("created_at,actor_user_id")  # header row
    assert "\t=danger" in full  # resource_type neutralized
    assert "\t@evil" in full  # user_agent neutralized
    assert ",\t+1,\t-read," in full


@pytest.mark.asyncio
async def test_export_access_logs_stream_applies_all_filters(db_session, user_factory):
    actor = await user_factory()
    now = datetime.now(UTC)
    db_session.add(
        DataAccessLog(
            actor_user_id=actor.id,
            resource_type="user",
            action="read",
            created_at=now,
        )
    )
    await db_session.flush()

    # Exercise every filter branch (start/end/actor/subject). subject scopes to
    # the actor's id (no matching row) → the stream yields only the header.
    chunks = [
        chunk
        async for chunk in export_access_logs_stream(
            db_session,
            start_at=now - timedelta(hours=1),
            end_at=now + timedelta(hours=1),
            actor_user_id=actor.id,
            subject_user_id=actor.id,
        )
    ]
    assert "".join(chunks).startswith("created_at,actor_user_id")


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


async def _exported_resource_ids(db_session, **options) -> list[str]:
    chunks = [chunk async for chunk in export_access_logs_stream(db_session, **options)]
    return [row["resource_id"] for row in csv.DictReader(io.StringIO("".join(chunks)))]


@pytest.mark.asyncio
async def test_export_pages_through_tied_timestamps_up_to_the_row_cap(
    db_session, user_factory
):
    actor = await user_factory()
    newest = datetime(2026, 6, 1, 12, tzinfo=UTC)
    # (resource, identifier, hours before the newest): ties are ordered by id.
    seeded = [
        ("r1", 1, 0),
        ("r2", 5, 1),
        ("r3", 4, 1),
        ("r4", 2, 1),
        ("r5", 6, 2),
        ("r6", 3, 2),
    ]
    db_session.add_all(
        DataAccessLog(
            id=uuid.UUID(int=number),
            actor_user_id=actor.id,
            resource_type="user",
            resource_id=resource,
            action="read",
            created_at=newest - timedelta(hours=age),
        )
        for resource, number, age in seeded
    )
    await db_session.flush()

    exported = await _exported_resource_ids(
        db_session, actor_user_id=actor.id, batch_size=2, max_rows=5
    )

    assert exported == ["r1", "r2", "r3", "r4", "r5"]


@pytest.mark.asyncio
async def test_export_filters_leave_out_other_people_and_other_times(
    db_session, user_factory
):
    actor, other, subject = [await user_factory() for _ in range(3)]
    moment = datetime(2026, 6, 1, 12, tzinfo=UTC)
    db_session.add_all(
        DataAccessLog(
            actor_user_id=who,
            subject_user_id=about,
            resource_type="user",
            resource_id=resource,
            action="read",
            created_at=when,
        )
        for resource, who, about, when in (
            ("about subject", actor.id, subject.id, moment),
            ("about nobody", actor.id, None, moment - timedelta(minutes=1)),
            ("other actor", other.id, subject.id, moment - timedelta(minutes=2)),
            ("long before", actor.id, subject.id, moment - timedelta(hours=2)),
            ("long after", actor.id, subject.id, moment + timedelta(hours=2)),
        )
    )
    await db_session.flush()
    window = {
        "start_at": moment - timedelta(hours=1),
        "end_at": moment + timedelta(hours=1),
    }

    by_actor = await _exported_resource_ids(
        db_session, actor_user_id=actor.id, **window
    )
    by_subject = await _exported_resource_ids(
        db_session, subject_user_id=subject.id, **window
    )

    assert by_actor == ["about subject", "about nobody"]
    assert by_subject == ["about subject", "other actor"]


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
    assert await _exported_resource_ids(db_session, actor_user_id=actor.id) == [
        "retained"
    ]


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
