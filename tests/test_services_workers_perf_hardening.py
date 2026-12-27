"""Regression and contract tests for backend services, repositories, workers, and performance."""

from __future__ import annotations

import datetime as dt
import logging
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import AsyncMock, MagicMock

import asyncpg
import pytest
from PIL import Image
from sqlalchemy.dialects import postgresql

# ---------------------------------------------------------------------------
#  & ChatRepository atomic group mark_messages_read
#                           & PostgreSQL LATERAL last_msg optimization
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_016_group_mark_messages_read_uses_atomic_monotonic_upsert() -> None:
    from app.repositories.chat_repository import ChatRepository

    executed: list[Any] = []

    async def _fake_execute(stmt: Any, *args: Any, **kwargs: Any) -> Any:
        executed.append(stmt)
        res = MagicMock()
        if len(executed) == 1:
            res.scalar_one_or_none.return_value = None
        elif len(executed) == 2:
            res.scalar_one.return_value = 3
        return res

    db = MagicMock()
    db.execute = AsyncMock(side_effect=_fake_execute)
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    )

    repo = ChatRepository(db)
    repo._set_message_rls_user = AsyncMock()
    chat_id = uuid.uuid4()
    user_id = uuid.uuid4()

    read_at, affected = await repo.mark_messages_read(
        chat_id, user_id, chat_type="group"
    )
    assert affected == 3
    assert isinstance(read_at, dt.datetime)

    upsert_sql = str(executed[-1].compile(dialect=postgresql.dialect())).upper()
    assert "ON CONFLICT" in upsert_sql
    assert "DO UPDATE" in upsert_sql
    assert "CASE" in upsert_sql


@pytest.mark.asyncio
async def test_perf_014_chats_for_user_uses_lateral_on_postgresql() -> None:
    from app.repositories.chat_repository import ChatRepository

    captured: list[Any] = []

    async def _fake_execute(stmt: Any, *args: Any, **kwargs: Any) -> Any:
        captured.append(stmt)
        res = MagicMock()
        res.all.return_value = []
        return res

    db = MagicMock()
    db.execute = AsyncMock(side_effect=_fake_execute)
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    )

    repo = ChatRepository(db)
    rows, has_more, next_cursor = await repo._get_chats_for_user_impl(
        uuid.uuid4(), cursor=None, limit=20
    )
    assert rows == []
    assert has_more is False
    assert next_cursor is None

    compiled_sql = str(captured[0].compile(dialect=postgresql.dialect())).upper()
    assert "LATERAL" in compiled_sql
    assert "ROW_NUMBER" not in compiled_sql


# ---------------------------------------------------------------------------
#  NewsService.get_news frozen NewsDTO & toggle_like inside uow
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_018_news_service_get_news_handles_frozen_dto_and_toggle_like_uow() -> (
    None
):
    from app.schemas.dtos.news import NewsDTO
    from app.services.news_service import NewsService

    news_id = uuid.uuid4()
    user_id = uuid.uuid4()
    dto = NewsDTO(
        id=news_id,
        title="Campus News",
        content="Body",
        author_id=user_id,
        title_en=None,
        content_en=None,
        image_url=None,
        created_at=dt.datetime.now(dt.UTC),
    )

    events_order: list[str] = []

    class _RecordingUoW:
        def __init__(self, news_repo: Any) -> None:
            self.news = news_repo

        async def __aenter__(self) -> _RecordingUoW:
            events_order.append("uow_enter")
            return self

        async def __aexit__(self, *_exc: Any) -> None:
            events_order.append("uow_exit")

        async def commit(self) -> None:
            events_order.append("uow_commit")

    repo = MagicMock()
    repo.get = AsyncMock(return_value=dto)
    repo.get_with_interactions = AsyncMock(return_value=(7, True))

    async def _toggle_like(nid: uuid.UUID, uid: uuid.UUID) -> bool:
        events_order.append("repo_toggle_like")
        return True

    repo.toggle_like = AsyncMock(side_effect=_toggle_like)
    uow = _RecordingUoW(repo)

    service = NewsService(uow=cast(Any, uow), vector_service=MagicMock())
    enriched = await service.get_news(news_id, user_id)
    assert enriched is not None
    assert enriched.likes_count == 7
    assert enriched.is_liked is True

    liked = await service.toggle_like(news_id, user_id)
    assert liked is True
    assert events_order == ["uow_enter", "repo_toggle_like", "uow_commit", "uow_exit"]


# ---------------------------------------------------------------------------
#  OutboxWorker._listen_loop catches PostgresError & InterfaceError
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_019_outbox_listen_loop_retries_transient_connect_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.workers import outbox as outbox_mod

    worker = outbox_mod.OutboxWorker()
    worker._is_running = True

    attempts = 0

    async def _fake_connect(_dsn: str) -> Any:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise asyncpg.CannotConnectNowError("starting up")
        if attempts == 2:
            raise asyncpg.ConnectionDoesNotExistError("connection dropped")
        worker._is_running = False
        raise TimeoutError("transient timeout")

    sleeps: list[float] = []

    async def _fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(outbox_mod.asyncpg, "connect", _fake_connect)
    monkeypatch.setattr(outbox_mod.asyncio, "sleep", _fake_sleep)

    await worker._listen_loop()
    assert attempts == 3
    assert len(sleeps) == 3


# ---------------------------------------------------------------------------
#  StoryRepository.count_active preserves active non-expired contract
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_020_story_count_active_filters_active_and_non_expired() -> None:
    from app.repositories.story_repository import StoryRepository

    captured: list[Any] = []

    async def _fake_execute(stmt: Any) -> Any:
        captured.append(stmt)
        res = MagicMock()
        res.scalar.return_value = 2
        return res

    db = MagicMock()
    db.execute = AsyncMock(side_effect=_fake_execute)
    repo = StoryRepository(db)

    total = await repo.count_active()
    assert total == 2
    sql = str(captured[0].compile(dialect=postgresql.dialect())).lower()
    assert "expires_at >" in sql


# ---------------------------------------------------------------------------
#  RedisSessionService.update_last_seen & handle_mfa_ttl invalidation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_023_update_last_seen_does_not_create_orphan_or_extend_ttl(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.auth import redis_session as rs_mod

    eval_calls: list[tuple[Any, ...]] = []
    fake_client = MagicMock()
    fake_client.eval = AsyncMock(side_effect=lambda *args: eval_calls.append(args) or 0)
    fake_client.hset = AsyncMock()
    fake_client.expire = AsyncMock()

    monkeypatch.setattr(
        rs_mod, "_get_shared_client", AsyncMock(return_value=fake_client)
    )
    svc = rs_mod.RedisSessionService(redis_url="redis://localhost:6379/0")
    await svc.update_last_seen("missing-jti")

    assert len(eval_calls) == 1
    script = str(eval_calls[0][0])
    assert "EXISTS" in script
    assert "HSET" in script
    assert "EXPIRE" not in script
    fake_client.hset.assert_not_awaited()
    fake_client.expire.assert_not_awaited()


@pytest.mark.asyncio
async def test_svc_023_handle_mfa_ttl_returns_cleared_flag_for_cache_invalidation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.auth import security_service as sec_mod

    monkeypatch.setattr(sec_mod.settings, "mfa_step_up_ttl_seconds", 60)
    db = MagicMock()
    db.commit = AsyncMock()

    svc = sec_mod.AuthSecurityService(db=db, locale="en")
    expired_session = SimpleNamespace(
        mfa_verified_at=dt.datetime.now(dt.UTC) - dt.timedelta(seconds=120)
    )
    cleared = await svc.handle_mfa_ttl(cast(Any, expired_session))
    assert cleared is True
    assert expired_session.mfa_verified_at is None
    db.commit.assert_awaited_once()

    fresh_session = SimpleNamespace(
        mfa_verified_at=dt.datetime.now(dt.UTC) - dt.timedelta(seconds=10)
    )
    assert await svc.handle_mfa_ttl(cast(Any, fresh_session)) is False


# ---------------------------------------------------------------------------
#  & webpush no unused sync engine / duplicate log;
#                           fraud_detection_service Redis timeouts
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_024_perf_034_webpush_skips_sync_engine_and_duplicate_logging(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services import webpush

    assert not hasattr(webpush, "_PUSH_DELIVERY_SEMAPHORE")

    ensure_sync_mock = AsyncMock(
        side_effect=AssertionError("sync engine must not be initialized")
    )
    apply_mock = AsyncMock()
    monkeypatch.setattr(webpush, "_ensure_async_sessionmaker", ensure_sync_mock)
    monkeypatch.setattr(webpush, "_apply_push_result_side_effects", apply_mock)

    result = webpush.WebPushResult(
        subscription_id=uuid.uuid4(),
        endpoint="https://push.example.com/sub/1",
        user_id=uuid.uuid4(),
        status="sent",
        _binding_version=1,
    )
    await webpush.process_push_results([result])
    ensure_sync_mock.assert_not_awaited()
    apply_mock.assert_awaited_once()

    from unittest.mock import patch

    root_mock = MagicMock()
    mod_mock = MagicMock()
    monkeypatch.setattr(webpush, "logger", mod_mock)
    with patch.object(logging, "getLogger", return_value=root_mock):
        webpush._log_event("delivered", endpoint="https://push.example.com/sub/1")
    mod_mock.log.assert_called_once()
    root_mock.log.assert_not_called()


@pytest.mark.asyncio
async def test_perf_034_fraud_detection_redis_has_socket_timeouts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.di import infrastructure as infra_mod

    captured_kwargs: dict[str, Any] = {}
    fake_client = MagicMock()
    fake_client.aclose = AsyncMock()

    def _fake_from_url(_url: str, **kwargs: Any) -> Any:
        captured_kwargs.update(kwargs)
        return fake_client

    monkeypatch.setattr(infra_mod.aioredis, "from_url", _fake_from_url)
    provider = infra_mod.InfrastructureProvider()
    gen = provider.fraud_detection_service()
    svc = await anext(gen)
    assert svc is not None
    assert captured_kwargs.get("socket_timeout") == 2.0
    assert captured_kwargs.get("socket_connect_timeout") == 2.0
    with pytest.raises(StopAsyncIteration):
        await anext(gen)
    fake_client.aclose.assert_awaited_once()


# ---------------------------------------------------------------------------
#  export_access_logs_stream uses keyset pagination (no db.stream)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_025_export_access_logs_stream_uses_keyset_pagination() -> None:
    from app.services.data_access import export_access_logs_stream

    t1 = dt.datetime.now(dt.UTC)
    row1 = SimpleNamespace(
        id=uuid.uuid4(),
        created_at=t1,
        actor_user_id=uuid.uuid4(),
        subject_user_id=uuid.uuid4(),
        resource_type="user",
        resource_id="1",
        action="read",
        ip_address="127.0.0.1",
        user_agent="pytest",
        context={"ok": True},
        signature="sig",
    )

    executed: list[Any] = []

    async def _fake_execute(stmt: Any) -> Any:
        executed.append(stmt)
        res = MagicMock()
        res.scalars.return_value.all.return_value = [row1] if len(executed) == 1 else []
        return res

    db = MagicMock()
    db.execute = AsyncMock(side_effect=_fake_execute)
    db.stream = AsyncMock(side_effect=AssertionError("db.stream must not be called"))

    chunks = [chunk async for chunk in export_access_logs_stream(db)]
    assert len(chunks) == 2
    db.stream.assert_not_awaited()
    assert len(executed) == 1
    sql = str(executed[0].compile(dialect=postgresql.dialect())).lower()
    assert "order by" in sql
    assert "data_access_logs.id desc" in sql


# ---------------------------------------------------------------------------
#  _lock_dead_lettered_jobs orders by id before FOR UPDATE
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_026_lock_dead_lettered_jobs_orders_before_for_update() -> None:
    from app.services.notification_queue import _lock_dead_lettered_jobs

    jid = uuid.uuid4()
    captured: list[Any] = []

    async def _fake_execute(stmt: Any) -> Any:
        captured.append(stmt)
        res = MagicMock()
        res.scalars.return_value.all.return_value = [SimpleNamespace(id=jid)]
        return res

    db = MagicMock()
    db.execute = AsyncMock(side_effect=_fake_execute)

    jobs = await _lock_dead_lettered_jobs(db, [jid])
    assert len(jobs) == 1
    sql = str(captured[0].compile(dialect=postgresql.dialect())).upper()
    assert "ORDER BY" in sql
    assert "FOR UPDATE" in sql
    assert sql.index("ORDER BY") < sql.index("FOR UPDATE")


# ---------------------------------------------------------------------------
#  push_topics.upsert_user_topics uses atomic ON CONFLICT upsert
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_027_upsert_user_topics_uses_atomic_on_conflict_upsert() -> None:
    from app.services.push_topics import upsert_user_topics

    captured: list[Any] = []

    async def _fake_execute(stmt: Any) -> Any:
        captured.append(stmt)
        return MagicMock()

    db = MagicMock()
    db.execute = AsyncMock(side_effect=_fake_execute)
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    )

    topics = await upsert_user_topics(
        db, user_id=uuid.uuid4(), topics=["news", "system"]
    )
    assert "news.published" in topics
    assert len(captured) == 1
    sql = str(captured[0].compile(dialect=postgresql.dialect())).upper()
    assert "ON CONFLICT" in sql
    assert "DO UPDATE" in sql


# ---------------------------------------------------------------------------
#  / event_handlers log UUIDs with %s, not %d
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_028_event_handlers_format_uuids_with_percent_s(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.events import (
        EventRegistration,
        MfaEnabled,
        NotificationSent,
        UserCreated,
        UserLoggedIn,
    )
    from app.services import event_handlers

    recorded: list[tuple[str, tuple[Any, ...]]] = []

    def _capture(msg: str, *args: Any, **_kw: Any) -> None:
        rendered = msg % args if args else msg
        recorded.append((rendered, args))

    monkeypatch.setattr(event_handlers.logger, "info", _capture)
    monkeypatch.setattr(event_handlers.logger, "debug", _capture)

    uid = uuid.uuid4()
    eid = uuid.uuid4()
    nid = uuid.uuid4()
    await event_handlers.handle_user_created(UserCreated(user_id=uid))
    await event_handlers.handle_user_logged_in(
        UserLoggedIn(user_id=uid, ip_address="1.2.3.4")
    )
    await event_handlers.handle_mfa_enabled(MfaEnabled(user_id=uid, method="totp"))
    await event_handlers.handle_event_registration(
        EventRegistration(event_id_entity=eid, user_id=uid)
    )
    await event_handlers.handle_notification_sent(
        NotificationSent(notification_id=nid, user_id=uid, notification_type="system")
    )
    assert len(recorded) == 5
    for rendered, _ in recorded:
        assert str(uid) in rendered


# ---------------------------------------------------------------------------
#  DecompressionBombError -> ImagePixelLimitError & safe max_pixels
# ---------------------------------------------------------------------------


def test_svc_029_strip_image_metadata_maps_decompression_bomb_to_pixel_limit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.utils import images as img_utils

    def _raise_bomb(*_args: Any, **_kwargs: Any) -> Any:
        raise Image.DecompressionBombError("too many pixels")

    monkeypatch.setattr(img_utils.Image, "open", _raise_bomb)
    with pytest.raises(img_utils.ImagePixelLimitError):
        img_utils.strip_image_metadata(
            b"fake-bytes", content_type="image/png", max_pixels=100
        )


@pytest.mark.asyncio
async def test_svc_029_save_image_passes_none_when_image_max_pixels_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.utils import files as files_utils

    seen_max_pixels: list[Any] = []

    def _fake_optimize(
        data: bytes,
        *,
        max_width: int = 0,
        max_height: int = 0,
        max_pixels: int | None = None,
        content_type: str | None = None,
    ) -> tuple[bytes, str]:
        seen_max_pixels.append(max_pixels)
        return data, "image/webp"

    stub_settings = SimpleNamespace(
        image_max_width=1024,
        image_max_height=1024,
        image_max_size_bytes=10 * 1024 * 1024,
        image_allowed_mime_types=["image/png", "image/webp"],
        event_file_scanner_enabled=False,
        static_dir_path=MagicMock(),
    )
    monkeypatch.setattr(files_utils, "settings", stub_settings)
    monkeypatch.setattr(files_utils, "optimize_image", _fake_optimize)
    monkeypatch.setattr(files_utils, "_detect_image_mime", lambda _data: "image/png")
    monkeypatch.setattr(files_utils, "_looks_like_polyglot", lambda _d, _m: False)
    backend = MagicMock()
    backend.save_file = AsyncMock(return_value="/static/img/test.webp")
    monkeypatch.setattr(files_utils, "_get_storage_backend", lambda: backend)

    upload = SimpleNamespace(
        filename="photo.png",
        content_type="image/png",
        read=AsyncMock(return_value=b"\x89PNG\r\n\x1a\nfake"),
        seek=AsyncMock(),
    )
    await files_utils.save_image(cast(Any, upload), subdir="img", prefix="t")
    assert seen_max_pixels == [0]


# ---------------------------------------------------------------------------
#  Legacy idempotency hit strips soft-deleted attachments
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_031_legacy_idempotency_hit_strips_deleted_attachments(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.schemas.dtos.chat import AttachmentDTO, MessageDTO
    from app.services.chat import command_service as cmd_mod

    chat_id = uuid.uuid4()
    user_id = uuid.uuid4()
    msg_id = uuid.uuid4()
    now = dt.datetime.now(dt.UTC)
    deleted_msg = MessageDTO(
        id=msg_id,
        chat_id=chat_id,
        sender_id=user_id,
        content="",
        created_at=now,
        read_status=False,
        deleted_at=now,
        attachments=[
            AttachmentDTO(
                id=uuid.uuid4(),
                message_id=msg_id,
                url="/media/secret.png",
                file_type="image",
                filename="secret.png",
                size=100,
                created_at=now,
            )
        ],
    )

    import json

    from app.deps import cache as cache_deps

    fake_redis = MagicMock()
    fake_redis.get = AsyncMock(
        return_value=json.dumps({"message_id": str(msg_id)}).encode("utf-8")
    )
    monkeypatch.setattr(
        cache_deps, "get_cache_client", AsyncMock(return_value=fake_redis)
    )
    monkeypatch.setattr(cmd_mod.ws_manager, "is_online", lambda _uid: False)

    repo = MagicMock()
    repo.get_by_id = AsyncMock(
        return_value=SimpleNamespace(
            id=chat_id, participants=[SimpleNamespace(id=user_id)]
        )
    )
    repo.check_participant = AsyncMock(return_value=True)
    repo.get_send_receipt = AsyncMock(return_value=None)
    repo.get_message_by_id = AsyncMock(return_value=deleted_msg)

    uow = MagicMock()
    uow.chats = repo
    uow.session = MagicMock()
    svc = cmd_mod.ChatMessageDispatcher(
        uow=uow,
        attachment_service=MagicMock(),
        notification_service=MagicMock(),
    )
    user = SimpleNamespace(id=user_id)
    resp = await svc.send_message(
        chat_id=chat_id,
        user=cast(Any, user),
        content="hi",
        files=None,
        locale="en",
        idempotency_key="legacy-key-1",
    )
    assert resp.id == msg_id
    assert resp.attachments == []


# ---------------------------------------------------------------------------
#  NatsService default=str & cdc_outbox excludes metadata
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_033_nats_publish_serializes_uuid_and_cdc_excludes_metadata() -> None:
    from app.services.nats_messaging import NatsService
    from app.workers import cdc_outbox

    svc = NatsService()
    fake_client = MagicMock()
    fake_client.is_connected = True
    fake_client.publish = AsyncMock()
    svc._client = fake_client

    uid = uuid.uuid4()
    await svc.publish("test.subject", {"id": uid, "ts": dt.datetime.now(dt.UTC)})
    fake_client.publish.assert_awaited_once()
    payload_bytes = fake_client.publish.await_args.args[1]
    assert str(uid).encode("utf-8") in payload_bytes

    broker = MagicMock()
    broker.publish = AsyncMock()
    broker.is_connected = True
    broker._js = MagicMock()
    broker._js.publish = AsyncMock()
    worker = cdc_outbox.CdcOutboxWorker(nats_broker=broker)
    rec = cdc_outbox.CDCInsertRecord(
        lsn=1,
        relation_id=1,
        relation_name="stored_events",
        data={
            "id": str(uuid.uuid4()),
            "event_type": "user.created",
            "payload": {
                "user_id": str(uid),
                "metadata": {"corrupt": True},
                "event_id": "forged",
                "occurred_at": "forged",
            },
            "metadata_": {"event_id": "real-evt-id", "correlation_id": "corr-1"},
        },
    )
    result = await worker.dispatch_insert_record(rec)
    assert result is not None
    assert not isinstance(result.metadata, dict)


# ---------------------------------------------------------------------------
#  email.py escapes href & sanitization.truncate short max_length
# ---------------------------------------------------------------------------


def test_svc_034_email_href_escaped_and_truncate_short_bounds() -> None:
    from app.utils.email import build_reset_email_content
    from app.utils.sanitization import truncate

    _subj, _plain, html = build_reset_email_content(
        'https://example.com/reset?a=1&b="><script>',
        locale="en",
    )
    assert '"><script>' not in html
    assert "&quot;&gt;&lt;script&gt;" in html

    assert truncate("abcdef", 2) == ".."
    assert truncate("abcdef", 3) == "..."
    assert truncate("abcdef", 0) == ""
    assert len(truncate("abcdef", 2)) <= 2


# ---------------------------------------------------------------------------
#  audit_service json default=str, mfa_coordinator constant, dead symbols
# ---------------------------------------------------------------------------


def test_svc_035_audit_context_uuid_and_dead_symbols_cleanup() -> None:
    from app.repositories.user_repository import UserRepository
    from app.services import session_service, stats_cache
    from app.services.audit_service import SecureAuditService
    from app.services.auth import mfa_coordinator

    svc = SecureAuditService(signing_keys=[b"test-audit-key-32-bytes-minimum!"])
    row = svc._prepare_signed_log(
        {
            "resource_type": "user",
            "action": "read",
            "context": {"ref": uuid.uuid4(), "at": dt.datetime.now(dt.UTC)},
        },
        sqlite=True,
    )
    assert isinstance(row.context, dict)
    assert isinstance(row.context["ref"], str)

    assert not hasattr(session_service, "_session_limit_lock")
    assert not hasattr(UserRepository, "_MFA_CHALLENGES_MAX_LIMIT")
    assert not hasattr(stats_cache, "F")
    assert hasattr(mfa_coordinator, "OTP_MAX_FAILED_ATTEMPTS")


# ---------------------------------------------------------------------------
#  DLQ quarantine_expired_auth_payloads uses batched UPDATE
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_perf_009_dlq_quarantine_expired_uses_batched_update(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.workers import dead_letter_queue as dlq_mod

    now = dt.datetime.now(dt.UTC)
    rows = [
        SimpleNamespace(job_hash=f"h{i}", payload=f'{{"expired": {i}}}')
        for i in range(5)
    ]

    exec_calls: list[Any] = []

    async def _fake_execute(stmt: Any) -> Any:
        exec_calls.append(stmt)
        res = MagicMock()
        if len(exec_calls) == 1:
            res.all.return_value = rows
        else:
            res.rowcount = len(rows)
        return res

    session = MagicMock()
    session.execute = AsyncMock(side_effect=_fake_execute)
    monkeypatch.setattr(
        dlq_mod,
        "_expired_or_unreadable_auth_payload",
        lambda _now, _secret: (lambda _payload: True),
    )

    dlq = dlq_mod.DeadLetterQueue(session)
    dlq._compare_and_quarantine = AsyncMock(
        side_effect=AssertionError("should batch instead of N+1 when CAS succeeds")
    )
    count = await dlq.quarantine_expired_auth_payloads(now=now, limit=100)
    assert count == 5
    assert len(exec_calls) == 2


# ---------------------------------------------------------------------------
#  verify_chain_integrity batches queries & reconstruct_state avoids 2x scan
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_perf_016_audit_reconstruct_state_does_not_rescan_db() -> None:
    from app.models.domain_events import AuditChainHead
    from app.services.audit_service import SecureAuditService

    svc = SecureAuditService(signing_keys=[b"test-audit-key-32-bytes-minimum!"])
    now = dt.datetime.now(dt.UTC)
    agg_id = str(uuid.uuid4())
    ev = SimpleNamespace(
        id=uuid.uuid4(),
        aggregate_type="schedule",
        aggregate_id=agg_id,
        event_type="SCHEDULE_CREATED",
        payload={"subject": "Math"},
        metadata_={"audit_chain": True},
        version=1,
        sequence_number=1,
        prev_hash="0" * 64,
        hash="",
        created_at=now,
    )
    canonical = svc._canonicalize_stored_event(cast(Any, ev))
    ev.hash = svc.compute_event_hash(ev.prev_hash, canonical, now.isoformat())

    res = MagicMock()
    res.scalars.return_value.all.return_value = [ev]
    db = MagicMock()
    db.execute = AsyncMock(return_value=res)

    state, count, is_valid = await svc.reconstruct_state(
        db,
        aggregate_type="schedule",
        aggregate_id=agg_id,
        target_timestamp=now + dt.timedelta(seconds=1),
        verify_chain=True,
    )
    assert count == 1
    assert is_valid is True
    assert state is not None
    # The records are read once; the second query is the chain's head mark.
    assert db.execute.await_count == 2
    second = db.execute.await_args_list[1].args[0]
    assert second.column_descriptions[0]["entity"] is AuditChainHead


# ---------------------------------------------------------------------------
#  NewsRepository.get_analytics_data avoids cartesian join &
#            GraphQL skips COUNT(*) unless selected + bounds schedule
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_perf_032_news_analytics_uses_preaggregated_subqueries() -> None:
    from app.repositories.news_repository import NewsRepository

    captured: list[Any] = []

    async def _fake_execute(stmt: Any) -> Any:
        captured.append(stmt)
        res = MagicMock()
        res.fetchall.return_value = []
        res.keys.return_value = [
            "id",
            "title",
            "created_at",
            "likes_count",
            "comments_count",
            "date",
        ]
        return res

    db = MagicMock()
    db.execute = AsyncMock(side_effect=_fake_execute)
    repo = NewsRepository(db)
    await repo.get_analytics_data()

    sql = str(captured[0].compile(dialect=postgresql.dialect())).upper()
    assert "COUNT(DISTINCT" not in sql
    assert sql.count("GROUP BY") >= 2


@pytest.mark.asyncio
async def test_perf_032_graphql_skips_count_when_not_selected_and_bounds_schedule() -> (
    None
):
    from app.graphql.queries import Query

    q = Query()
    executed: list[Any] = []

    async def _fake_execute(stmt: Any) -> Any:
        executed.append(stmt)
        res = MagicMock()
        res.scalars.return_value.all.return_value = []
        res.scalar.return_value = 0
        return res

    session = MagicMock()
    session.execute = AsyncMock(side_effect=_fake_execute)
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)

    selected_page_info = SimpleNamespace(
        name="pageInfo",
        selections=[SimpleNamespace(name="hasNextPage", selections=[])],
    )
    selected_root = SimpleNamespace(
        name="news",
        selections=[
            SimpleNamespace(name="items", selections=[]),
            selected_page_info,
        ],
    )
    info = SimpleNamespace(
        context=SimpleNamespace(
            session=session,
            checker=checker,
            current_user=SimpleNamespace(id=uuid.uuid4()),
        ),
        selected_fields=[selected_root],
    )
    conn = await q.news(cast(Any, info), limit=0)
    assert conn.items == []
    assert len(executed) == 1
    assert "COUNT(" not in str(executed[0]).upper()

    executed.clear()
    entries = await q.schedule(cast(Any, info), group_id=cast(Any, str(uuid.uuid4())))
    assert entries == []
    assert len(executed) == 1
    sched_sql = str(executed[0].compile(dialect=postgresql.dialect())).upper()
    assert "ORDER BY" in sched_sql
    assert "LIMIT" in sched_sql


# ---------------------------------------------------------------------------
# Additional branch coverage for SQLite dialect upserts, multi-batch keyset
# pagination, DLQ CAS fallback, Redis fallback client, and GraphQL events
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_svc_016_and_027_sqlite_dialect_branches() -> None:
    from sqlalchemy.dialects import sqlite

    from app.repositories.chat_repository import ChatRepository
    from app.services.push_topics import upsert_user_topics

    executed: list[Any] = []

    async def _fake_execute(stmt: Any, *args: Any, **kwargs: Any) -> Any:
        executed.append(stmt)
        res = MagicMock()
        res.scalar_one_or_none.return_value = None
        res.scalar_one.return_value = 0
        res.all.return_value = []
        return res

    db = MagicMock()
    db.execute = AsyncMock(side_effect=_fake_execute)
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    )

    repo = ChatRepository(db)
    repo._set_message_rls_user = AsyncMock()
    await repo.mark_messages_read(uuid.uuid4(), uuid.uuid4(), chat_type="group")
    sql_receipt = str(executed[-1].compile(dialect=sqlite.dialect())).upper()
    assert "ON CONFLICT" in sql_receipt

    executed.clear()
    await repo._get_chats_for_user_impl(uuid.uuid4(), cursor=None, limit=10)
    sql_chats = str(executed[0].compile(dialect=sqlite.dialect())).upper()
    assert "ROW_NUMBER" in sql_chats

    executed.clear()
    await upsert_user_topics(db, user_id=uuid.uuid4(), topics=["system"])
    sql_topics = str(executed[0].compile(dialect=sqlite.dialect())).upper()
    assert "ON CONFLICT" in sql_topics


@pytest.mark.asyncio
async def test_perf_009_dlq_quarantine_contention_falls_back_to_single_row_cas(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.workers import dead_letter_queue as dlq_mod

    now = dt.datetime.now(dt.UTC)
    rows = [
        SimpleNamespace(job_hash="h1", payload='{"expired": 1}'),
        SimpleNamespace(job_hash="h2", payload='{"expired": 2}'),
    ]

    exec_calls: list[Any] = []

    async def _fake_execute(stmt: Any) -> Any:
        exec_calls.append(stmt)
        res = MagicMock()
        if len(exec_calls) == 1:
            res.all.return_value = rows
        else:
            res.rowcount = 1  # partial CAS -> trigger single-row fallback
        return res

    session = MagicMock()
    session.execute = AsyncMock(side_effect=_fake_execute)
    monkeypatch.setattr(
        dlq_mod,
        "_expired_or_unreadable_auth_payload",
        lambda _now, _secret: (lambda _payload: True),
    )

    dlq = dlq_mod.DeadLetterQueue(session)
    cas_mock = AsyncMock(side_effect=[False, True])
    dlq._compare_and_quarantine = cas_mock

    count = await dlq.quarantine_expired_auth_payloads(now=now, limit=50)
    assert count == 2
    assert cas_mock.await_count == 2


@pytest.mark.asyncio
async def test_perf_016_verify_chain_integrity_multi_batch_keyset_pagination() -> None:
    from app.services.audit_service import SecureAuditService

    svc = SecureAuditService(signing_keys=[b"test-audit-key-32-bytes-minimum!"])
    now = dt.datetime.now(dt.UTC)
    agg_id = str(uuid.uuid4())

    events = []
    prev = "0" * 64
    for seq in (1, 2, 3):
        ev = SimpleNamespace(
            id=uuid.uuid4(),
            aggregate_type="schedule",
            aggregate_id=agg_id,
            event_type="SCHEDULE_UPDATED",
            payload={"seq": seq},
            metadata_={"audit_chain": True},
            version=1,
            sequence_number=seq,
            prev_hash=prev,
            hash="",
            created_at=now + dt.timedelta(seconds=seq),
        )
        canonical = svc._canonicalize_stored_event(cast(Any, ev))
        ev.hash = svc.compute_event_hash(
            ev.prev_hash, canonical, ev.created_at.isoformat()
        )
        prev = ev.hash
        events.append(ev)

    # Return 2 events on page 1, 1 event on page 2 (triggers keyset cursor!)
    p1 = MagicMock()
    p1.scalars.return_value.all.return_value = events[:2]
    p2 = MagicMock()
    p2.scalars.return_value.all.return_value = events[2:]
    marks = MagicMock()
    marks.all.return_value = []
    db = MagicMock()
    db.execute = AsyncMock(side_effect=[p1, p2, marks])

    ok, failed_id, err = await svc.verify_chain_integrity(
        db, aggregate_type="schedule", aggregate_id=agg_id, batch_size=2
    )
    assert (ok, failed_id, err) == (True, None, None)
    # Two pages of records, one of head marks.
    assert db.execute.await_count == 3


@pytest.mark.asyncio
async def test_svc_023_redis_session_fallback_without_eval_and_nats_decimal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from decimal import Decimal

    from app.services.auth import redis_session as rs_mod
    from app.services.nats_messaging import NatsService

    # Client without eval falls back to exists + hset (no expire)
    fallback_client = SimpleNamespace(
        exists=AsyncMock(return_value=1),
        hset=AsyncMock(),
    )
    monkeypatch.setattr(
        rs_mod, "_get_shared_client", AsyncMock(return_value=fallback_client)
    )
    svc = rs_mod.RedisSessionService(redis_url="redis://localhost:6379/0")
    await svc.update_last_seen("jti-1")
    fallback_client.exists.assert_awaited_once()
    fallback_client.hset.assert_awaited_once()

    # NatsService serializes Decimal and rejects unsupported object()
    nats_svc = NatsService()
    fake_client = MagicMock()
    fake_client.is_connected = True
    fake_client.publish = AsyncMock()
    nats_svc._client = fake_client
    await nats_svc.publish("test.dec", {"amount": Decimal("12.34")})
    assert b"12.34" in fake_client.publish.await_args.args[1]
    with pytest.raises(TypeError):
        await nats_svc.publish("test.bad", {"bad": object()})


@pytest.mark.asyncio
async def test_perf_032_graphql_events_count_gating_and_selected_total_count() -> None:
    from app.graphql.queries import Query

    q = Query()
    executed: list[Any] = []

    async def _fake_execute(stmt: Any) -> Any:
        executed.append(stmt)
        res = MagicMock()
        res.scalars.return_value.all.return_value = []
        res.scalar.return_value = 42
        return res

    session = MagicMock()
    session.execute = AsyncMock(side_effect=_fake_execute)

    # 1. totalCount selected -> COUNT(*) runs
    selected_with_count = [
        SimpleNamespace(
            name="events",
            selections=[
                SimpleNamespace(
                    name="pageInfo",
                    selections=[SimpleNamespace(name="totalCount", selections=[])],
                )
            ],
        )
    ]
    info_count = SimpleNamespace(
        context=SimpleNamespace(session=session),
        selected_fields=selected_with_count,
    )
    conn = await q.events(cast(Any, info_count), limit=10)
    assert conn.page_info.total_count == 42
    assert len(executed) == 2

    # 2. selected_fields omitted -> COUNT(*) runs for backwards-compat
    executed.clear()
    info_no_meta = SimpleNamespace(context=SimpleNamespace(session=session))
    conn2 = await q.events(cast(Any, info_no_meta), limit=10)
    assert conn2.page_info.total_count == 42
    assert len(executed) == 2


@pytest.mark.asyncio
async def test_services_diff_coverage_edge_paths(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from PIL import Image

    from app.services.audit_service import SecureAuditService
    from app.services.data_access import export_access_logs_stream
    from app.services.news_service import NewsService
    from app.services.notifications.dedupe import lock_notification_dedupe
    from app.services.storage import StaticFSStorage
    from app.utils import images as img_mod

    # 1. NewsService.get_news returns None when missing
    news_repo = MagicMock()
    news_repo.get_with_interactions = AsyncMock(return_value=(0, False))
    news_repo.get = AsyncMock(return_value=None)
    svc = NewsService(
        uow=cast(Any, SimpleNamespace(news=news_repo)), vector_service=MagicMock()
    )
    assert await svc.get_news(uuid.uuid4()) is None

    # 2. lock_notification_dedupe safely closes coroutine returned by sync get_bind
    async def _dummy_bind() -> None:
        return None

    coro_db = MagicMock()
    coro_db.get_bind = lambda: _dummy_bind()
    await lock_notification_dedupe(cast(Any, coro_db), "k")

    # 3. export_access_logs_stream multi-page keyset cursor
    now = dt.datetime.now(dt.UTC)
    row1 = SimpleNamespace(
        id=uuid.uuid4(),
        actor_user_id=uuid.uuid4(),
        subject_user_id=uuid.uuid4(),
        resource_type="user",
        resource_id="1",
        action="read",
        ip_address="127.0.0.1",
        user_agent="=formula-ua",
        context={},
        created_at=now,
    )
    page1 = MagicMock()
    page1.scalars.return_value.all.return_value = [row1]
    page2 = MagicMock()
    page2.scalars.return_value.all.return_value = []
    db_da = MagicMock()
    db_da.execute = AsyncMock(side_effect=[page1, page2])
    chunks = [
        c
        async for c in export_access_logs_stream(
            cast(Any, db_da),
            subject_user_id=row1.subject_user_id,
            batch_size=1,
            max_rows=5,
        )
    ]
    assert len(chunks) == 2
    assert "'=formula-ua" in chunks[1]

    # 4. AuditService.verify_chain_integrity with sequence_number=None cursor page
    ev_none_seq = SimpleNamespace(
        id=uuid.uuid4(),
        aggregate_type="User",
        aggregate_id="u1",
        event_type="user.created",
        sequence_number=None,
        created_at=now,
        payload={},
        metadata_={"signature": "bad"},
    )
    p1 = MagicMock()
    p1.scalars.return_value.all.return_value = [ev_none_seq]
    p2 = MagicMock()
    p2.scalars.return_value.all.return_value = []
    no_marks = MagicMock()
    no_marks.all.return_value = []
    db_aud = MagicMock()
    db_aud.execute = AsyncMock(side_effect=[p1, p2, no_marks])
    aud_svc = SecureAuditService()
    monkeypatch.setattr(
        aud_svc, "_verify_events_batch", lambda *a, **kw: (True, None, None)
    )
    ok, _failed_id, _err = await aud_svc.verify_chain_integrity(
        cast(Any, db_aud), batch_size=1
    )
    assert ok is True

    # 5. strip_image_metadata converts DecompressionBombError to ImagePixelLimitError
    monkeypatch.setattr(
        Image,
        "open",
        MagicMock(side_effect=Image.DecompressionBombError("too big")),
    )
    with pytest.raises(img_mod.ImagePixelLimitError):
        img_mod.strip_image_metadata(b"fake", content_type="image/png", max_pixels=100)
    monkeypatch.setattr(Image, "open", MagicMock(side_effect=OSError("corrupt")))
    with pytest.raises(ValueError, match="Invalid image data"):
        img_mod.strip_image_metadata(b"fake", content_type="image/png", max_pixels=100)

    # 6. StaticFSStorage cleanup removes partial target on write error
    storage = StaticFSStorage(base_dir=tmp_path)
    orig_open = Path.open

    class _FailingWriteCM:
        def __init__(self, real_fh: Any) -> None:
            self._fh = real_fh

        def __enter__(self) -> Any:
            return self

        def write(self, _data: bytes) -> int:
            raise OSError("disk full")

        def __exit__(self, *_args: Any) -> None:
            self._fh.close()

    def _boom_open(self_p: Path, mode: str = "r", *args: Any, **kwargs: Any) -> Any:
        if mode == "xb":
            return _FailingWriteCM(orig_open(self_p, mode, *args, **kwargs))
        return orig_open(self_p, mode, *args, **kwargs)

    monkeypatch.setattr(Path, "open", _boom_open)
    with pytest.raises(OSError, match="disk full"):
        await storage.save_file_cancellable("sub/partial.bin", b"abc")
    assert not (tmp_path / "sub" / "partial.bin").exists()
