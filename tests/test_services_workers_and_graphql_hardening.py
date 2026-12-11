"""TDD regression tests for Wave 1b Batch 5: Services, Workers & GraphQL fixes.

Covers:
- BE-SVC-004: handle_chat_deleted validates IDs, sets evict_room=True & raise_on_failure=True
- BE-SVC-005: handle_message_sent eager-loads Message.attachments for live WS frames
- BE-SVC-006: QuarantineService bounds pending lease TTL and sweeps expired pending rows
- BE-SVC-008: sanitize_url blocks xn-- non-ASCII IDN bypass & multicast/unspecified IPs
- BE-SVC-009: FraudDetectionService, image_proxy, cache_warmup catch RedisError (+ SQLAlchemyError / str keys)
- BE-SVC-010: S3Storage delete_file/exists/read_file handle botocore errors & NotFound
- BE-SVC-011: EventService.get_events catches AttendanceTokenError gracefully
- BE-SVC-012: ChatMaintenanceService.add_participant enforces chat_group_max_members
- BE-SVC-013: ScheduleService time-order validation, UTC normalization, locked delete & actor_id
- BE-SVC-014: schedule_reminders acquires lock_notification_dedupe & outbox-only push (+ NotificationService)
- BE-SVC-015: DeadLetterQueue quarantined auth rows transition to FAILED without tripping circuit breaker
- ARCH-015: GraphQL gateway HMAC verification fails closed in staging/non-dev environments
- BE-SVC-021: GraphQLTokenValidator enforces active_session.user_id == user.id and catches SQLAlchemyError
"""

from __future__ import annotations

import datetime as dt
import inspect
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from botocore.exceptions import ClientError, EndpointConnectionError, HTTPClientError
from fastapi import HTTPException, Request, status
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError
from sqlalchemy import update
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import schedule as schedule_api
from app.core.events import ChatDeleted, MessageSent
from app.graphql import schema as graphql_schema
from app.models.dead_letter import DeadLetterJob, JobStatus
from app.models.enums import UserRole
from app.models.quarantine import QuarantineReservation, QuarantineStorageScope
from app.repositories.chat_repository import LockedChatMembership
from app.schemas.schedule import ScheduleUpdate
from app.services import (
    attendance_tokens,
    cache_warmup,
    event_handlers,
    image_proxy,
)
from app.services.auth.graphql_token_validator import GraphQLTokenValidator
from app.services.chat.command_service import ChatMaintenanceService
from app.services.event_service import EventService
from app.services.fraud_detection_service import FraudDetectionService
from app.services.notification_service import NotificationService
from app.services.notifications import schedule_reminders
from app.services.quarantine import QuarantineService, QuarantineStoreUnavailable
from app.services.schedule_optimizer import ScheduleOptimizerService
from app.services.schedule_service import ScheduleService
from app.services.storage import S3Storage, StaticFSStorage
from app.utils.sanitization import sanitize_url
from app.workers.dead_letter_queue import _QUARANTINED_AUTH_PAYLOAD, DeadLetterQueue


@pytest.mark.asyncio
async def test_be_svc_004_handle_chat_deleted_validates_and_evicts_durably() -> None:
    with pytest.raises(ValueError, match="identifiers"):
        await event_handlers.handle_chat_deleted(
            ChatDeleted(chat_id=None, participant_id=uuid.uuid4())
        )
    with pytest.raises(ValueError, match="identifiers"):
        await event_handlers.handle_chat_deleted(
            ChatDeleted(chat_id=uuid.uuid4(), participant_id=None)
        )

    event = ChatDeleted(chat_id=uuid.uuid4(), participant_id=uuid.uuid4())
    mock_invalidate = AsyncMock(side_effect=RuntimeError("ws-hub unreachable"))
    with patch(
        "app.services.ws_hub_client.invalidate_ws_hub_cache",
        mock_invalidate,
    ):
        with pytest.raises(RuntimeError, match="ws-hub unreachable"):
            await event_handlers.handle_chat_deleted(event)

    mock_invalidate.assert_awaited_once_with(
        str(event.participant_id),
        str(event.chat_id),
        evict_room=True,
        event_id=event.event_id,
        raise_on_failure=True,
    )


@pytest.mark.asyncio
async def test_be_svc_005_handle_message_sent_eager_loads_attachments(
    monkeypatch,
) -> None:
    chat_id = uuid.uuid4()
    message_id = uuid.uuid4()
    sender_id = uuid.uuid4()
    observed_get_kwargs: dict[str, object] = {}

    db = AsyncMock()

    async def fake_execute(statement, parameters=None):
        if "chat_participants" in str(statement):
            return SimpleNamespace(scalar_one_or_none=lambda: sender_id)
        return SimpleNamespace()

    db.execute.side_effect = fake_execute
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    )

    async def fake_get(model, ident, **kwargs):
        if model.__name__ == "Message":
            observed_get_kwargs.update(kwargs)
            return None
        return None

    db.get.side_effect = fake_get
    session_ctx = MagicMock()
    session_ctx.__aenter__ = AsyncMock(return_value=db)
    session_ctx.__aexit__ = AsyncMock(return_value=False)
    monkeypatch.setattr(event_handlers, "async_session", lambda: session_ctx)

    await event_handlers.handle_message_sent(
        MessageSent(chat_id=chat_id, message_id=message_id, sender_id=sender_id)
    )

    options = observed_get_kwargs.get("options")
    assert options is not None and len(options) == 1


@pytest.mark.asyncio
async def test_be_svc_006_quarantine_sweeps_expired_pending_and_reclaims_quota(
    tmp_path: Path,
) -> None:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(QuarantineStorageScope.__table__.create)
        await conn.run_sync(QuarantineReservation.__table__.create)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    try:

        class FailingSaveStorage(StaticFSStorage):
            fail_next = True

            async def save_file(self, relative_path: str, data: bytes, **kwargs):
                if self.fail_next:
                    self.fail_next = False
                    await super().save_file(relative_path, data, **kwargs)
                    raise OSError("disk flush failure")
                return await super().save_file(relative_path, data, **kwargs)

        backend = FailingSaveStorage(tmp_path)
        service = QuarantineService(
            backend,
            session_factory=factory,
            quota_bytes=4,
            retention_days=7,
            explicit_scope_id="be-svc-006-test",
        )
        with pytest.raises(QuarantineStoreUnavailable):
            await service.store("quarantine/orphan.bin", b"1234")

        async with factory() as session:
            from sqlalchemy import select

            row = await session.scalar(select(QuarantineReservation))
            assert row is not None
            assert row.status == "pending"
            assert row.expires_at is not None

            # Simulate pending lease expiry
            await session.execute(
                update(QuarantineReservation).values(
                    expires_at=datetime.now(UTC) - timedelta(seconds=1)
                )
            )
            await session.commit()

        assert await service.sweep_once() == 1
        assert not (tmp_path / "quarantine" / "orphan.bin").exists()

        # Quota is reclaimed so a new upload of the same size succeeds
        await service.store("quarantine/fresh.bin", b"5678")
        assert (tmp_path / "quarantine" / "fresh.bin").read_bytes() == b"5678"
    finally:
        await engine.dispose()


def test_be_svc_008_sanitize_url_blocks_xn_unicode_bypass_and_multicast_ips() -> None:
    assert sanitize_url("https://xn--evil\u0430.com/path") is None
    assert (
        sanitize_url("https://xn--bcher-kva.example/path")
        == "https://xn--bcher-kva.example/path"
    )
    assert sanitize_url("https://224.0.0.1/multicast") is None
    assert sanitize_url("https://[ff02::1]/multicast") is None
    assert sanitize_url("https://[::]/unspecified") is None
    assert sanitize_url("https://0.0.0.0/unspecified") is None


@pytest.mark.asyncio
async def test_be_svc_009_redis_error_handling_and_str_decoding(monkeypatch) -> None:
    redis_mock = AsyncMock()
    redis_mock.xadd.side_effect = RedisConnectionError("redis down")
    redis_mock.xrevrange.side_effect = RedisTimeoutError("redis timeout")
    redis_mock.zcount.side_effect = RedisConnectionError("redis down")
    fraud = FraudDetectionService(redis_mock)

    await fraud.record_event({"severity": "high", "user_id": "u1"})
    assert await fraud.get_recent_events(user_id="u1") == []
    assert await fraud.count_recent_high_severity("u1") == 0

    # decode_responses=True string dicts are decoded safely
    redis_mock.xrevrange.side_effect = None
    redis_mock.xrevrange.return_value = [
        ("1-0", {"user_id": "u1", "severity": "high"}),
        (b"2-0", {b"user_id": b"u1", b"severity": b"low"}),
    ]
    events = await fraud.get_recent_events(user_id="u1")
    assert len(events) == 2
    assert events[0] == {"user_id": "u1", "severity": "high"}

    # image_proxy catches RedisConnectionError on cache read, stale delete, corrupt delete, and cache write
    img_redis = AsyncMock()
    img_redis.get.side_effect = RedisConnectionError("cache read down")
    img_redis.set.side_effect = RedisConnectionError("cache write down")
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client", AsyncMock(return_value=img_redis)
    )
    backend = MagicMock()
    backend.read_file = AsyncMock(side_effect=FileNotFoundError("missing"))
    with pytest.raises(ValueError, match="Could not load image"):
        await image_proxy.get_transformed_image(backend, "avatars/x.png")

    # Stale cache entry eviction catches RedisConnectionError
    img_redis.get.side_effect = None
    img_redis.get.return_value = b"cached"
    img_redis.delete.side_effect = RedisConnectionError("evict down")
    backend.exists = AsyncMock(return_value=False)
    with pytest.raises(ValueError, match="Could not load image"):
        await image_proxy.get_transformed_image(backend, "avatars/deleted.png")

    # Corrupt cache entry eviction catches RedisConnectionError
    backend.exists = AsyncMock(return_value=True)
    img_redis.get.return_value = b"not-valid-json"
    with pytest.raises(ValueError, match="Could not load image"):
        await image_proxy.get_transformed_image(backend, "avatars/corrupt.png")

    # Cache write catches RedisConnectionError when transforming a valid image
    from io import BytesIO

    from PIL import Image

    buf = BytesIO()
    Image.new("RGB", (4, 4), color="red").save(buf, format="PNG")
    img_redis.get.return_value = None
    backend.read_file = AsyncMock(return_value=buf.getvalue())
    transformed, mime = await image_proxy.get_transformed_image(
        backend, "avatars/valid.png", width=2
    )
    assert transformed and mime.startswith("image/")

    # cache_warmup catches RedisError and SQLAlchemyError cleanly
    monkeypatch.setattr(cache_warmup.settings, "cache_warmup_enabled", True)
    monkeypatch.setattr(
        cache_warmup, "get_cache", lambda: SimpleNamespace(enabled=True)
    )
    mock_db = AsyncMock()
    ctx = MagicMock()
    ctx.__aenter__ = AsyncMock(return_value=mock_db)
    ctx.__aexit__ = AsyncMock(return_value=False)
    monkeypatch.setattr(cache_warmup, "async_session", lambda: ctx)

    monkeypatch.setattr(
        cache_warmup,
        "_warm_stats",
        AsyncMock(side_effect=RedisConnectionError("redis down")),
    )
    await cache_warmup.warm_cache()

    monkeypatch.setattr(
        cache_warmup,
        "_warm_stats",
        AsyncMock(side_effect=OperationalError("SELECT 1", {}, Exception("db down"))),
    )
    await cache_warmup.warm_cache()


@pytest.mark.asyncio
async def test_be_svc_010_s3_storage_handles_botocore_errors_and_not_found() -> None:
    client = AsyncMock()
    storage = S3Storage(bucket="test-bucket", client=client)

    # delete_file swallows EndpointConnectionError, HTTPClientError, ClientError
    for exc in (
        EndpointConnectionError(endpoint_url="http://s3.local"),
        HTTPClientError(error="reset"),
        ClientError({"Error": {"Code": "InternalError"}}, "DeleteObject"),
    ):
        client.delete_object.side_effect = exc
        await storage.delete_file("avatars/a.png")

    # exists returns False on NotFound and re-raises non-404 ClientError
    client.head_object.side_effect = ClientError(
        {"Error": {"Code": "NotFound"}}, "HeadObject"
    )
    assert await storage.exists("avatars/missing.png") is False
    client.head_object.side_effect = ClientError(
        {"Error": {"Code": "AccessDenied"}}, "HeadObject"
    )
    with pytest.raises(ClientError):
        await storage.exists("avatars/forbidden.png")

    # read_file converts NotFound, EndpointConnectionError, HTTPClientError, TimeoutError to FileNotFoundError
    for exc in (
        ClientError({"Error": {"Code": "NotFound"}}, "GetObject"),
        EndpointConnectionError(endpoint_url="http://s3.local"),
        HTTPClientError(error="reset"),
        TimeoutError("timed out"),
    ):
        client.get_object.side_effect = exc
        with pytest.raises(FileNotFoundError):
            await storage.read_file("avatars/missing.png")


@pytest.mark.asyncio
async def test_be_svc_011_event_service_catches_attendance_token_error(
    monkeypatch,
) -> None:
    event_dto = SimpleNamespace(
        id=uuid.uuid4(),
        title="Title",
        title_en="Title",
        description="Desc",
        description_en="Desc",
        location="Room",
        location_en="Room",
        event_type="meetup",
        event_type_en="meetup",
        starts_at=datetime.now(UTC) + timedelta(hours=1),
        ends_at=datetime.now(UTC) + timedelta(hours=2),
        created_by=uuid.uuid4(),
        created_at=datetime.now(UTC),
        is_active=True,
        speaker="Speaker",
        image_url=None,
        about="About",
        about_en="About",
        files=[],
    )
    search_item = SimpleNamespace(
        event=event_dto,
        participant_count=1,
        user_attendance=SimpleNamespace(id=uuid.uuid4(), qr_secret=None),
    )
    uow = MagicMock()
    uow.events = MagicMock()
    uow.events.search_events = AsyncMock(return_value=[search_item])
    uow.events.count_search_events = AsyncMock(return_value=1)
    svc = EventService(uow=uow, vector_service=MagicMock())
    monkeypatch.setattr(
        attendance_tokens,
        "issue_token",
        MagicMock(side_effect=attendance_tokens.AttendanceTokenError("no secret")),
    )

    page = await svc.get_events(user_id=uuid.uuid4(), locale="en", limit=10)
    assert len(page.items) == 1
    assert page.items[0].my_qr_token is None


@pytest.mark.asyncio
async def test_be_svc_012_add_participant_enforces_group_max_members(
    monkeypatch,
) -> None:
    from app.core.config import settings

    monkeypatch.setattr(settings, "chat_group_max_members", 2)
    chat_id = uuid.uuid4()
    u1, u2, u3 = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    uow = MagicMock()
    uow.chats = MagicMock()
    uow.chats.get_user = AsyncMock(return_value=SimpleNamespace(id=u3))
    uow.chats.add_participant = AsyncMock(return_value=True)
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()

    svc = ChatMaintenanceService(uow, MagicMock())
    svc._lock_group_membership = AsyncMock(
        return_value=LockedChatMembership(
            chat_type="group", participant_ids=(u1, u2), created_by=u1
        )
    )

    # Adding a new member when already at cap raises validation error
    with pytest.raises(HTTPException) as exc:
        await svc.add_participant(chat_id, SimpleNamespace(id=u1), u3, "en")
    assert exc.value.status_code in (400, 422)
    uow.chats.add_participant.assert_not_awaited()

    # Re-adding an existing member remains idempotent
    uow.chats.add_participant.return_value = False
    await svc.add_participant(chat_id, SimpleNamespace(id=u1), u2, "en")
    uow.chats.add_participant.assert_awaited_once_with(chat_id, u2)


@pytest.mark.asyncio
async def test_be_svc_013_schedule_service_time_order_utc_and_locked_delete() -> None:
    from app.services.schedule_service import InvalidScheduleTimeRangeError

    sched_id = uuid.uuid4()
    group_id = uuid.uuid4()
    existing = SimpleNamespace(
        id=sched_id,
        group_id=group_id,
        subject="Math",
        teacher="Prof",
        room="101",
        weekday="monday",
        start_time=datetime(2026, 9, 1, 10, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 12, 0, tzinfo=UTC),
        parity="both",
        lesson_type="lecture",
    )
    uow = MagicMock()
    uow.schedules = AsyncMock()
    uow.schedules.lock_schedule_mutations = AsyncMock()
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=existing)
    uow.schedules.get_conflict_candidates = AsyncMock(return_value=[existing])
    uow.groups = AsyncMock()
    uow.groups.get = AsyncMock(return_value=SimpleNamespace(id=group_id))
    uow.session = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    uow.commit = AsyncMock()

    svc = ScheduleService(uow, ScheduleOptimizerService())

    # Partial update making end_time <= start_time (with naive datetime) raises InvalidScheduleTimeRangeError
    with pytest.raises(InvalidScheduleTimeRangeError):
        await svc.update_schedule(
            sched_id,
            ScheduleUpdate(end_time=datetime(2026, 9, 1, 9, 30)),
        )

    # API endpoint maps InvalidScheduleTimeRangeError to HTTP 422
    handler = inspect.unwrap(
        getattr(
            schedule_api.update_schedule,
            "__dishka_orig_func__",
            schedule_api.update_schedule,
        )
    )
    bus = SimpleNamespace(
        execute=AsyncMock(side_effect=InvalidScheduleTimeRangeError())
    )
    req = Request(
        {
            "type": "http",
            "method": "PATCH",
            "path": f"/schedule/{sched_id}",
            "headers": [(b"accept-language", b"en")],
            "query_string": b"",
            "client": ("127.0.0.1", 1234),
        }
    )
    with pytest.raises(HTTPException) as exc:
        await handler(
            sched_id,
            ScheduleUpdate(subject="Math"),
            req,
            bus,
            SimpleNamespace(id=uuid.uuid4(), role=UserRole.ADMIN),
            SimpleNamespace(check_admin=AsyncMock(return_value=True)),
        )
    assert exc.value.status_code == status.HTTP_422_UNPROCESSABLE_CONTENT

    # Naive start_time update normalizes to UTC before passing to repo.update
    naive_start = datetime(2026, 9, 1, 8, 30)
    updated_obj = SimpleNamespace(
        **{**vars(existing), "start_time": naive_start.replace(tzinfo=UTC)}
    )
    uow.schedules.update = AsyncMock(return_value=updated_obj)
    actor = uuid.uuid4()
    audit_upd = AsyncMock()
    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = audit_upd
        res = await svc.update_schedule(
            sched_id, ScheduleUpdate(start_time=naive_start), actor_id=actor
        )
    assert res is updated_obj
    passed_update = uow.schedules.update.await_args.args[1]
    assert passed_update.start_time == naive_start.replace(tzinfo=UTC)
    assert audit_upd.await_args.kwargs["actor_id"] == actor

    # delete_schedule acquires lock_schedule_mutations, reads via get_for_update_fresh,
    # and does not emit SCHEDULE_DELETED if repo.delete returns False
    uow.schedules.lock_schedule_mutations.reset_mock()
    uow.schedules.get_for_update_fresh.reset_mock()
    uow.schedules.delete = AsyncMock(return_value=False)
    audit = AsyncMock()
    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = audit
        deleted = await svc.delete_schedule(sched_id, actor_id=actor)
    assert deleted is False
    uow.schedules.lock_schedule_mutations.assert_awaited_once()
    uow.schedules.get_for_update_fresh.assert_awaited_once_with(sched_id)
    audit.assert_not_awaited()

    # delete_schedule emits SCHEDULE_DELETED with actor_id when repo.delete returns True
    uow.schedules.delete = AsyncMock(return_value=True)
    with patch("app.services.audit_service.get_secure_audit_service") as factory:
        factory.return_value.record_domain_event = audit
        deleted_ok = await svc.delete_schedule(sched_id, actor_id=actor)
    assert deleted_ok is True
    audit.assert_awaited_once()
    assert audit.await_args.kwargs["actor_id"] == actor

    # delete_schedule returns False immediately when row is absent
    uow.schedules.get_for_update_fresh = AsyncMock(return_value=None)
    assert await svc.delete_schedule(sched_id, actor_id=actor) is False


@pytest.mark.asyncio
async def test_be_svc_014_schedule_reminders_locks_dedupe_and_uses_outbox_only(
    monkeypatch,
) -> None:
    from zoneinfo import ZoneInfo

    zone = ZoneInfo(schedule_reminders.settings.campus_timezone)
    start_local = (dt.datetime.now(UTC) + dt.timedelta(minutes=2)).astimezone(zone)
    ref_date = dt.date(1970, 1, 5) + dt.timedelta(days=start_local.weekday())
    ref_start = dt.datetime.combine(ref_date, start_local.time()).replace(tzinfo=UTC)
    lesson = SimpleNamespace(
        id="s-1",
        group_id="g-1",
        weekday=start_local.strftime("%A").lower(),
        parity="odd" if start_local.isocalendar().week % 2 else "even",
        start_time=ref_start,
        lesson_type="seminar",
        subject="Math",
        group=SimpleNamespace(name="G1"),
        teacher="T",
        room="101",
    )

    monkeypatch.setattr(
        schedule_reminders,
        "build_schedule_reminder_message",
        lambda _s, *, occurrence_at: (
            "title",
            "body",
            "tag",
            {"lessonId": "s-1"},
            {"en": "title"},
            {"en": "body"},
            "key-b",
        ),
    )

    locked_keys: list[str] = []

    async def fake_lock(db, key: str) -> None:
        locked_keys.append(key)

    monkeypatch.setattr(schedule_reminders, "lock_notification_dedupe", fake_lock)
    create_mock = AsyncMock(return_value=1)
    monkeypatch.setattr(
        schedule_reminders, "create_notifications_for_users", create_mock
    )

    class _Res:
        def __init__(self, rows=(), schedules=()):
            self._rows = rows
            self._schedules = schedules

        def scalars(self):
            return SimpleNamespace(all=lambda: list(self._schedules))

        def __iter__(self):
            return iter(self._rows)

    results = [_Res(schedules=[lesson]), _Res(rows=[("u1", "g-1")]), _Res(rows=[])]

    class _FakeDB:
        async def execute(self, _q):
            return results.pop(0)

    count = await schedule_reminders.generate_schedule_reminders(_FakeDB())
    assert count == 1
    assert locked_keys == ["key-b"]
    assert create_mock.await_args.kwargs.get("push_via_outbox_only") is True

    # NotificationService also uses push_via_outbox_only=True
    sec_create = AsyncMock(return_value=1)
    with patch(
        "app.services.notification_service.create_notifications_for_users", sec_create
    ):
        await NotificationService(AsyncMock()).send_security_notification(
            [uuid.uuid4()], "Alert", "Body"
        )
    assert sec_create.await_args.kwargs.get("push_via_outbox_only") is True

    # lock_notification_dedupe handles postgres, sqlite, and minimal doubles
    from app.services.notifications.dedupe import lock_notification_dedupe

    pg_db = AsyncMock()
    pg_db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    )
    await lock_notification_dedupe(pg_db, "k1")
    pg_db.execute.assert_awaited_once()

    sqlite_db = AsyncMock()
    sqlite_db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    )
    await lock_notification_dedupe(sqlite_db, "k1")
    sqlite_db.execute.assert_not_awaited()

    minimal_db = SimpleNamespace(execute=AsyncMock())
    await lock_notification_dedupe(minimal_db, "k1")
    minimal_db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_be_svc_015_dlq_quarantined_auth_job_marked_failed_without_tripping_cb() -> (
    None
):
    from sqlalchemy import Update

    job = DeadLetterJob(
        id=99,
        job_type="app.tasks.email.send_auth_email",
        job_hash="a" * 64,
        payload=_QUARANTINED_AUTH_PAYLOAD,
        error_message="old error",
        status=JobStatus.PENDING.value,
        retry_count=0,
        max_retries=5,
        next_retry_at=datetime.now(UTC) - timedelta(minutes=1),
    )

    session = AsyncMock()
    select_result = MagicMock()
    select_result.scalars.return_value.all.return_value = [job]
    update_result = MagicMock(rowcount=1)
    executed: list[object] = []

    async def fake_execute(stmt, *_args, **_kwargs):
        executed.append(stmt)
        if isinstance(stmt, Update):
            return update_result
        return select_result

    session.execute.side_effect = fake_execute
    session.flush = AsyncMock()

    cb = MagicMock()
    admission = SimpleNamespace(allowed=True)
    cb.admit_request.return_value = admission

    dlq = DeadLetterQueue(session)
    dlq.get_jobs_ready_for_retry = AsyncMock(side_effect=[[job], []])
    dlq.mark_job_retrying = AsyncMock()
    dlq.quarantine_auth_payload = AsyncMock(return_value=True)

    success_count, failed_count = await dlq.auto_replay_jobs(
        handler=AsyncMock(), circuit_breaker=cb
    )
    assert success_count == 0
    assert failed_count == 1
    assert job.status == JobStatus.FAILED.value
    assert job.next_retry_at is None
    assert job.payload == _QUARANTINED_AUTH_PAYLOAD
    assert job.error_message == _QUARANTINED_AUTH_PAYLOAD
    cb.record_failure.assert_not_called()
    cb.abandon_request.assert_called_once_with(admission)

    # _compare_and_quarantine sets status=FAILED and next_retry_at=None in UPDATE values
    dlq._read_auth_row = AsyncMock(
        return_value=SimpleNamespace(
            job_type="app.tasks.email.send_auth_email",
            job_hash="b" * 64,
            payload="{malformed",
        )
    )
    executed.clear()
    assert await dlq._compare_and_quarantine("b" * 64, lambda _p: True) is True
    (upd_stmt,) = [s for s in executed if isinstance(s, Update)]
    params = upd_stmt.compile().params
    assert params["status"] == JobStatus.FAILED.value
    assert params["next_retry_at"] is None


def test_arch_015_graphql_gateway_hmac_fails_closed_in_staging(monkeypatch) -> None:
    monkeypatch.setattr(
        graphql_schema,
        "settings",
        SimpleNamespace(environment="staging", internal_hmac_secret=""),
    )
    req = SimpleNamespace(headers={}, query_params={})
    with pytest.raises(HTTPException) as exc:
        graphql_schema._verify_gateway_identity_signature(req, "u1", "s1", "")
    assert exc.value.status_code == status.HTTP_401_UNAUTHORIZED


@pytest.mark.asyncio
async def test_be_svc_021_graphql_token_validator_checks_owner_and_catches_sqlalchemy() -> (
    None
):
    session = AsyncMock()
    validator = GraphQLTokenValidator(MagicMock(), session)

    # Rejects when active_session.user_id != user.id
    user_a = SimpleNamespace(id=uuid.uuid4(), is_active=True, mfa_epoch=0)
    session_b = SimpleNamespace(
        user_id=uuid.uuid4(),
        expires_at=datetime.now(UTC) + timedelta(minutes=5),
        mfa_epoch=0,
        fingerprint_hash=None,
    )
    validator._redis_jti_check = AsyncMock(return_value=True)
    validator._load_db_session = AsyncMock(return_value=session_b)
    validator._load_user = AsyncMock(return_value=user_a)
    assert await validator.validate(str(user_a.id), "jti-of-user-b") is None

    # Catches SQLAlchemyError in _load_db_session and returns None (fail-closed)
    session.execute.side_effect = OperationalError("SELECT 1", {}, Exception("db down"))
    v2 = GraphQLTokenValidator(MagicMock(), session)
    assert await v2._load_db_session("jti-db-err") is None
