"""Domain event handler registration, embedding text and comment notification lookups."""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from sqlalchemy.sql import ClauseElement

from app import models
from app.api.ws import connection_manager, presence
from app.core import events
from app.core.config import settings
from app.core.events import (
    ChatDeleted,
    ChatParticipantCacheInvalidation,
    ChatParticipantRemoved,
    EventBus,
    EventCreated,
    MessageDeleted,
    MessageEdited,
    MessageSent,
    NewsCommentCreated,
    NewsCreated,
)
from app.models import Message, News, User
from app.repositories import chat_repository
from app.services import event_handlers, ws_hub_client
from app.services.chat import notification_service as chat_notification_service
from tests.helpers.log_events import captured_log_events


class _LookupSession:
    def __init__(self, records: dict[tuple[type[object], object], object]) -> None:
        self._records = records
        self.commit_calls = 0

    async def get(self, model: type[object], ident: object) -> object | None:
        return self._records.get((model, ident))

    async def commit(self) -> None:
        self.commit_calls += 1


class _SessionContext:
    def __init__(self, session: _LookupSession) -> None:
        self._session = session

    async def __aenter__(self) -> _LookupSession:
        return self._session

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: object,
    ) -> bool:
        return False


@pytest.mark.asyncio
async def test_comment_notification_loads_news_and_author_by_foreign_keys(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    comment_id = uuid4()
    news_id = uuid4()
    author_id = uuid4()
    comment = SimpleNamespace(id=comment_id, news_id=news_id, user_id=author_id)
    news = SimpleNamespace(id=news_id, title="Campus news")
    author = SimpleNamespace(id=author_id, full_name="Alice")
    session = _LookupSession(
        {
            (models.NewsComment, comment_id): comment,
            (models.News, news_id): news,
            (models.User, author_id): author,
        }
    )
    notified: list[tuple[tuple[object, ...], dict[str, object]]] = []

    async def _record_notify(*args: object, **kwargs: object) -> None:
        notified.append((args, kwargs))

    monkeypatch.setattr(
        event_handlers, "async_session", lambda: _SessionContext(session)
    )
    monkeypatch.setattr(event_handlers, "notify_about_comment", _record_notify)

    event = NewsCommentCreated(comment_id=comment_id, locale="en")
    await event_handlers.handle_news_comment_created_notification(event)

    assert notified == [((session, news, comment, author), {"locale": "en"})]
    assert session.commit_calls == 1


@pytest.mark.parametrize(
    ("description", "location", "expected_text"),
    [
        (None, "Hall A", "Campus Summit  Hall A"),
        ("Annual talk", None, "Campus Summit Annual talk "),
    ],
    ids=["no-description", "no-location"],
)
async def test_missing_event_fields_are_embedded_as_empty_text(
    monkeypatch: pytest.MonkeyPatch,
    description: str | None,
    location: str | None,
    expected_text: str,
) -> None:
    record = SimpleNamespace(
        title="Campus Summit",
        description=description,
        location=location,
        embedding=None,
    )
    db = AsyncMock()
    db.get.return_value = record
    session = MagicMock()
    session.__aenter__ = AsyncMock(return_value=db)
    session.__aexit__ = AsyncMock(return_value=False)
    service = MagicMock()
    service.get_embedding = AsyncMock(return_value=[0.25, 0.75])
    service.close = AsyncMock()
    monkeypatch.setattr(event_handlers, "async_session", lambda: session)
    monkeypatch.setattr(event_handlers, "VectorService", lambda **_kwargs: service)

    await event_handlers.generate_event_embedding(
        events.EventCreated(event_id_entity=uuid4())
    )

    service.get_embedding.assert_awaited_once_with(expected_text)


async def test_shared_cache_invalidation_is_not_reported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        presence,
        "invalidate_participant_caches_strict",
        AsyncMock(return_value="shared"),
    )
    log = MagicMock()
    monkeypatch.setattr(event_handlers, "logger", log)

    await event_handlers.handle_chat_participant_cache_invalidation(
        events.ChatParticipantCacheInvalidation(
            chat_id=uuid4(), participant_ids=[uuid4()], cache_key_version=1
        )
    )

    log.info.assert_not_called()


def test_every_event_type_is_subscribed_to_its_handlers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bus = events.EventBus()
    monkeypatch.setattr(event_handlers, "event_bus", bus)

    event_handlers.configure_event_handlers()

    handlers = event_handlers
    embed_event = [handlers.generate_event_embedding, handlers.index_event_for_search]
    embed_news = [handlers.generate_news_embedding, handlers.index_news_for_search]
    audit_only = [handlers.acknowledge_audit_only_event]
    assert bus._all_handlers == [handlers.log_all_events]
    assert dict(bus._handlers) == {
        "user.created": [handlers.handle_user_created],
        "auth.login": [handlers.handle_user_logged_in],
        "auth.mfa_enabled": [handlers.handle_mfa_enabled],
        "auth.mfa_email.requested": [handlers.handle_mfa_email_delivery_requested],
        "event.created": [
            handlers.handle_event_created,
            handlers.handle_event_created_notification,
            *embed_event,
        ],
        "event.updated": embed_event,
        "news.created": [handlers.handle_news_created_notification, *embed_news],
        "news.updated": embed_news,
        "news.comment_created": [handlers.handle_news_comment_created_notification],
        "event.registration": [handlers.handle_event_registration],
        "notification.sent": [handlers.handle_notification_sent],
        "chat.message_sent": [handlers.handle_message_sent],
        "chat.message_edited": [handlers.handle_message_edited],
        "chat.message_deleted": [handlers.handle_message_deleted],
        "SCHEDULE_UPDATED": [handlers.handle_schedule_changed],
        "SCHEDULE_DELETED": [handlers.handle_schedule_changed],
        "SCHEDULE_CREATED": audit_only,
        "GRADE_ASSIGNED": audit_only,
        "GRADE_MODIFIED": audit_only,
        "NOTIFICATION_DEAD_LETTER_RETRY": audit_only,
        "NOTIFICATION_DEAD_LETTER_PURGE": audit_only,
        "chat.deleted": [handlers.handle_chat_deleted],
        "chat.participant_removed": [handlers.handle_chat_participant_removed],
        "chat.participant_cache_invalidation": [
            handlers.handle_chat_participant_cache_invalidation
        ],
        "chat.attachment_cleanup_requested": [
            handlers.handle_attachment_cleanup_requested
        ],
        "notification.delivery_requested": [handlers.handle_notifications_requested],
    }


class _FakeSessionContext:
    def __init__(self, db: AsyncMock) -> None:
        self._db = db

    async def __aenter__(self) -> AsyncMock:
        return self._db

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: object,
    ) -> bool:
        return False


def _session_factory(db: AsyncMock) -> _FakeSessionContext:
    return _FakeSessionContext(db)


def _record_payload(record: logging.LogRecord) -> dict[str, object]:
    assert isinstance(record.msg, dict)
    return record.msg


def _compiled_sql_and_params(statement: ClauseElement) -> tuple[str, dict[str, object]]:
    compiled = statement.compile()
    return str(compiled), dict(compiled.params)


@pytest.mark.asyncio
@pytest.mark.parametrize("tenant_id", [None, "11111111-1111-4111-8111-111111111111"])
async def test_news_created_notification_missing_record_uses_event_tenant_scope(
    monkeypatch: pytest.MonkeyPatch,
    tenant_id: str | None,
) -> None:
    news_id = uuid4()
    event = NewsCreated(news_id=news_id, locale="en")
    event.metadata.tenant_id = tenant_id
    db = AsyncMock()
    db.get = AsyncMock(return_value=None)
    notify = AsyncMock()
    monkeypatch.setattr(event_handlers, "async_session", lambda: _session_factory(db))
    monkeypatch.setattr(event_handlers, "notify_about_news", notify)

    if tenant_id is None:
        with pytest.raises(RuntimeError) as caught:
            await event_handlers.handle_news_created_notification(event)
        assert (
            str(caught.value)
            == "Durable content source is unavailable without tenant scope"
        )
    else:
        result = await event_handlers.handle_news_created_notification(event)
        assert result is None

    db.get.assert_awaited_once_with(News, news_id)
    notify.assert_not_awaited()
    db.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("description", "location", "expected_text"),
    [
        (None, "Hall A", "Campus Summit  Hall A"),
        ("Annual talk", None, "Campus Summit Annual talk "),
        (None, None, "Campus Summit  "),
    ],
)
async def test_generate_event_embedding_uses_empty_string_for_missing_fields(
    monkeypatch: pytest.MonkeyPatch,
    description: str | None,
    location: str | None,
    expected_text: str,
) -> None:
    event_id = uuid4()
    db_event = SimpleNamespace(
        title="Campus Summit",
        description=description,
        location=location,
        embedding=None,
    )
    db = AsyncMock()
    db.get = AsyncMock(return_value=db_event)
    vector_service = MagicMock()
    vector_service.get_embedding = AsyncMock(return_value=[0.25, 0.75])
    vector_service.close = AsyncMock()
    monkeypatch.setattr(event_handlers, "async_session", lambda: _session_factory(db))
    monkeypatch.setattr(
        event_handlers, "VectorService", lambda **_kwargs: vector_service
    )

    await event_handlers.generate_event_embedding(
        EventCreated(event_id_entity=event_id)
    )

    vector_service.get_embedding.assert_awaited_once_with(expected_text)
    assert db_event.embedding == [0.25, 0.75]
    db.commit.assert_awaited_once()
    vector_service.close.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("enabled", "api_key", "returned_embedding"),
    [
        (True, "unit-test-mode", None),
        (False, None, []),
    ],
)
async def test_generate_event_embedding_skips_none_or_unusable_vector_independently(
    monkeypatch: pytest.MonkeyPatch,
    enabled: bool,
    api_key: str | None,
    returned_embedding: list[float] | None,
) -> None:
    monkeypatch.setattr(settings, "semantic_search_enabled", enabled)
    monkeypatch.setattr(settings, "embedding_api_key", api_key)
    db_event = SimpleNamespace(
        title="Campus Summit",
        description="Details",
        location="Room 1",
        embedding=None,
    )
    db = AsyncMock()
    db.get = AsyncMock(return_value=db_event)
    vector_service = MagicMock()
    vector_service.get_embedding = AsyncMock(return_value=returned_embedding)
    vector_service.close = AsyncMock()
    monkeypatch.setattr(event_handlers, "async_session", lambda: _session_factory(db))
    monkeypatch.setattr(
        event_handlers, "VectorService", lambda **_kwargs: vector_service
    )

    result = await event_handlers.generate_event_embedding(
        EventCreated(event_id_entity=uuid4())
    )

    assert result is None
    assert db_event.embedding is None
    db.commit.assert_not_awaited()
    vector_service.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_set_message_rls_identity_orders_by_user_id_deterministically() -> None:
    chat_id = uuid4()
    member_id = uuid4()
    statements: list[tuple[str, dict[str, object]]] = []
    db = AsyncMock()
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
    )

    async def execute(
        statement: ClauseElement, parameters: dict[str, object] | None = None
    ) -> object:
        sql, params = _compiled_sql_and_params(statement)
        statements.append((sql, params if parameters is None else parameters))
        if "chat_participants" in sql:
            return SimpleNamespace(scalar_one_or_none=lambda: member_id)
        return SimpleNamespace()

    db.execute = AsyncMock(side_effect=execute)

    selected = await event_handlers._set_message_rls_identity(db, chat_id)

    assert selected == member_id
    assert len(statements) == 2
    membership_sql, membership_params = statements[0]
    assert "ORDER BY chat_participants.user_id" in membership_sql
    assert chat_id in membership_params.values()
    assert "set_config('app.current_user_id', :uid, true)" in statements[1][0]
    assert statements[1][1] == {"uid": str(member_id)}


@pytest.mark.asyncio
async def test_handle_message_sent_logs_exact_error_when_identifiers_missing() -> None:
    with captured_log_events(event_handlers) as events:
        result = await event_handlers.handle_message_sent(
            MessageSent(message_id=None, chat_id=uuid4())
        )

    assert result is None
    assert len(events) == 1
    assert events[0]["event"] == ("Message sent event is missing its identifiers")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "scenario",
    [
        "message_missing",
        "chat_mismatch",
        "sender_missing",
        "chat_missing",
    ],
)
async def test_handle_message_sent_logs_exact_failure_event_and_reason(
    monkeypatch: pytest.MonkeyPatch,
    scenario: str,
) -> None:
    expected_reason = scenario
    message_id = uuid4()
    chat_id = uuid4()
    sender_id = uuid4()
    member_id = uuid4()
    db = AsyncMock()
    db.get_bind = MagicMock(
        return_value=SimpleNamespace(dialect=SimpleNamespace(name="sqlite"))
    )

    async def execute(statement: ClauseElement, _parameters: object = None) -> object:
        sql, _params = _compiled_sql_and_params(statement)
        if "chat_participants" in sql:
            return SimpleNamespace(scalar_one_or_none=lambda: member_id)
        return SimpleNamespace()

    message = SimpleNamespace(
        id=message_id,
        chat_id=uuid4() if scenario == "chat_mismatch" else chat_id,
        sender_id=sender_id,
        sender=None,
        reply_to_message_id=None,
        deleted_at=None,
    )
    sender = None if scenario == "sender_missing" else SimpleNamespace(id=sender_id)
    chat = (
        None
        if scenario == "chat_missing"
        else SimpleNamespace(participants=[], chat_type="dm", name=None)
    )

    async def get(model: object, identity: object, **_kwargs: object) -> object:
        if model is Message and identity == message_id:
            return None if scenario == "message_missing" else message
        if model is User and identity == sender_id:
            return sender
        raise AssertionError(f"Unexpected db.get call: {model!r}, {identity!r}")

    db.execute = AsyncMock(side_effect=execute)
    db.get = AsyncMock(side_effect=get)
    repo = MagicMock()
    repo.get_by_id = AsyncMock(return_value=chat)
    monkeypatch.setattr(event_handlers, "async_session", lambda: _session_factory(db))
    monkeypatch.setattr(chat_repository, "ChatRepository", lambda _db: repo)
    notify_cls = MagicMock()
    notify_cls.return_value.notify_new_message = AsyncMock()
    monkeypatch.setattr(
        chat_notification_service, "ChatNotificationService", notify_cls
    )

    with captured_log_events(event_handlers) as events:
        result = await event_handlers.handle_message_sent(
            MessageSent(message_id=message_id, chat_id=chat_id)
        )

    assert result is None
    assert len(events) == 1
    payload = events[0]
    assert payload.get("event") == "chat_message_notify_failed"
    assert payload.get("reason") == expected_reason
    notify_cls.return_value.notify_new_message.assert_not_awaited()
    db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_handle_message_edited_validates_ids_boundary_and_row_state(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    message_id = uuid4()
    chat_id = uuid4()
    member_id = uuid4()
    edited_at = datetime.now(UTC)

    with pytest.raises(ValueError) as missing_exc:
        await event_handlers.handle_message_edited(
            MessageEdited(message_id=None, chat_id=chat_id)
        )
    assert str(missing_exc.value) == "message edit event is missing its identifiers"

    seen_get_args: list[tuple[object, ...]] = []
    seen_chat_params: list[object] = []
    current_message: dict[str, object] = {}

    def _build_db() -> AsyncMock:
        db = AsyncMock()
        db.get_bind = MagicMock(
            return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
        )

        async def execute(
            statement: ClauseElement, parameters: dict[str, object] | None = None
        ) -> object:
            sql, params = _compiled_sql_and_params(statement)
            if "chat_participants" in sql:
                seen_chat_params.extend(
                    value for key, value in params.items() if "chat_id" in key
                )
                if chat_id not in params.values():
                    return SimpleNamespace(scalar_one_or_none=lambda: None)
                return SimpleNamespace(scalar_one_or_none=lambda: member_id)
            assert parameters == {"uid": str(member_id)}
            return SimpleNamespace()

        async def get(*args: object) -> object:
            seen_get_args.append(args)
            if args == (Message, message_id):
                return current_message.get("row")
            return None

        db.execute = AsyncMock(side_effect=execute)
        db.get = AsyncMock(side_effect=get)
        return db

    broadcast = AsyncMock()
    monkeypatch.setattr(connection_manager.manager, "broadcast_to_chat", broadcast)

    current_message["row"] = SimpleNamespace(
        id=message_id,
        chat_id=uuid4(),
        content="wrong chat",
        edited_at=edited_at,
        deleted_at=None,
    )
    monkeypatch.setattr(
        event_handlers, "async_session", lambda: _session_factory(_build_db())
    )
    with pytest.raises(ValueError) as mismatch_exc:
        await event_handlers.handle_message_edited(
            MessageEdited(message_id=message_id, chat_id=chat_id)
        )
    assert str(mismatch_exc.value) == "message edit event chat does not match the row"

    current_message["row"] = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        content="not edited",
        edited_at=None,
        deleted_at=None,
    )
    monkeypatch.setattr(
        event_handlers, "async_session", lambda: _session_factory(_build_db())
    )
    with pytest.raises(ValueError) as unedited_exc:
        await event_handlers.handle_message_edited(
            MessageEdited(message_id=message_id, chat_id=chat_id)
        )
    assert str(unedited_exc.value) == "message edit event points to an unedited row"

    current_message["row"] = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        content="updated body",
        edited_at=edited_at,
        deleted_at=None,
    )
    monkeypatch.setattr(
        event_handlers, "async_session", lambda: _session_factory(_build_db())
    )
    await event_handlers.handle_message_edited(
        MessageEdited(message_id=message_id, chat_id=chat_id)
    )

    assert seen_chat_params == [chat_id, chat_id, chat_id]
    assert seen_get_args == [
        (Message, message_id),
        (Message, message_id),
        (Message, message_id),
    ]
    broadcast.assert_awaited_once_with(
        chat_id,
        {
            "type": "message_edited",
            "message_id": str(message_id),
            "chat_id": str(chat_id),
            "content": "updated body",
            "edited_at": edited_at.isoformat(),
        },
        propagate_nats_failure=True,
    )


@pytest.mark.asyncio
async def test_handle_message_deleted_validates_ids_boundary_and_row_state(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    message_id = uuid4()
    chat_id = uuid4()
    member_id = uuid4()
    deleted_at = datetime.now(UTC)

    with pytest.raises(ValueError) as missing_exc:
        await event_handlers.handle_message_deleted(
            MessageDeleted(message_id=message_id, chat_id=None)
        )
    assert str(missing_exc.value) == "message delete event is missing its identifiers"

    seen_get_args: list[tuple[object, ...]] = []
    seen_chat_params: list[object] = []
    current_message: dict[str, object] = {}

    def _build_db() -> AsyncMock:
        db = AsyncMock()
        db.get_bind = MagicMock(
            return_value=SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))
        )

        async def execute(
            statement: ClauseElement, parameters: dict[str, object] | None = None
        ) -> object:
            sql, params = _compiled_sql_and_params(statement)
            if "chat_participants" in sql:
                seen_chat_params.extend(
                    value for key, value in params.items() if "chat_id" in key
                )
                if chat_id not in params.values():
                    return SimpleNamespace(scalar_one_or_none=lambda: None)
                return SimpleNamespace(scalar_one_or_none=lambda: member_id)
            assert parameters == {"uid": str(member_id)}
            return SimpleNamespace()

        async def get(*args: object) -> object:
            seen_get_args.append(args)
            if args == (Message, message_id):
                return current_message.get("row")
            return None

        db.execute = AsyncMock(side_effect=execute)
        db.get = AsyncMock(side_effect=get)
        return db

    broadcast = AsyncMock()
    monkeypatch.setattr(connection_manager.manager, "broadcast_to_chat", broadcast)

    current_message["row"] = SimpleNamespace(
        id=message_id,
        chat_id=uuid4(),
        deleted_at=deleted_at,
    )
    monkeypatch.setattr(
        event_handlers, "async_session", lambda: _session_factory(_build_db())
    )
    with pytest.raises(ValueError) as mismatch_exc:
        await event_handlers.handle_message_deleted(
            MessageDeleted(message_id=message_id, chat_id=chat_id)
        )
    assert str(mismatch_exc.value) == "message delete event chat does not match the row"

    current_message["row"] = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        deleted_at=None,
    )
    monkeypatch.setattr(
        event_handlers, "async_session", lambda: _session_factory(_build_db())
    )
    with pytest.raises(ValueError) as live_exc:
        await event_handlers.handle_message_deleted(
            MessageDeleted(message_id=message_id, chat_id=chat_id)
        )
    assert str(live_exc.value) == "message delete event points to a live row"

    current_message["row"] = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        deleted_at=deleted_at,
    )
    monkeypatch.setattr(
        event_handlers, "async_session", lambda: _session_factory(_build_db())
    )
    await event_handlers.handle_message_deleted(
        MessageDeleted(message_id=message_id, chat_id=chat_id)
    )

    assert seen_chat_params == [chat_id, chat_id, chat_id]
    assert seen_get_args == [
        (Message, message_id),
        (Message, message_id),
        (Message, message_id),
    ]
    broadcast.assert_awaited_once_with(
        chat_id,
        {
            "type": "message_deleted",
            "message_id": str(message_id),
            "chat_id": str(chat_id),
            "deleted_at": deleted_at.isoformat(),
        },
        propagate_nats_failure=True,
    )


@pytest.mark.asyncio
async def test_handle_chat_deleted_rejects_missing_ids_and_invalidates_hub(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(ValueError) as caught:
        await event_handlers.handle_chat_deleted(
            ChatDeleted(chat_id=uuid4(), participant_id=None)
        )
    assert str(caught.value) == "chat deletion event is missing its identifiers"

    chat_id = uuid4()
    participant_id = uuid4()
    invalidate = AsyncMock()
    monkeypatch.setattr(ws_hub_client, "invalidate_ws_hub_cache", invalidate)

    await event_handlers.handle_chat_deleted(
        ChatDeleted(chat_id=chat_id, participant_id=participant_id)
    )
    invalidate.assert_awaited_once()


@pytest.mark.asyncio
async def test_handle_chat_participant_removed_rejects_missing_ids_and_invalidates_hub(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(ValueError) as caught:
        await event_handlers.handle_chat_participant_removed(
            ChatParticipantRemoved(chat_id=None, user_id=uuid4())
        )
    assert (
        str(caught.value) == "chat participant removal event is missing its identifiers"
    )

    chat_id = uuid4()
    user_id = uuid4()
    invalidate = AsyncMock()
    monkeypatch.setattr(ws_hub_client, "invalidate_ws_hub_cache", invalidate)

    await event_handlers.handle_chat_participant_removed(
        ChatParticipantRemoved(chat_id=chat_id, user_id=user_id)
    )
    invalidate.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("scope", "expect_log"),
    [
        ("shared", False),
        ("SHARED", True),
        ("local", True),
    ],
)
async def test_handle_chat_participant_cache_invalidation_logs_only_non_shared_scope(
    monkeypatch: pytest.MonkeyPatch,
    scope: str,
    expect_log: bool,
) -> None:
    monkeypatch.setattr(
        presence,
        "invalidate_participant_caches_strict",
        AsyncMock(return_value=scope),
    )
    event = ChatParticipantCacheInvalidation(
        chat_id=uuid4(),
        participant_ids=[uuid4()],
        cache_key_version=1,
    )

    with captured_log_events(event_handlers) as events:
        await event_handlers.handle_chat_participant_cache_invalidation(event)

    if expect_log:
        assert len(events) == 1
        payload = events[0]
        assert payload.get("event") == "chat_cache_invalidation_local_scope"
        assert payload.get("scope") == scope
    else:
        assert events == []


def test_configure_event_handlers_registers_every_event_type(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    isolated_bus = EventBus()
    monkeypatch.setattr(event_handlers, "event_bus", isolated_bus)

    with captured_log_events(event_handlers) as events:
        event_handlers.configure_event_handlers()

    assert isolated_bus._all_handlers == [event_handlers.log_all_events]
    assert dict(isolated_bus._handlers) == {
        "user.created": [event_handlers.handle_user_created],
        "auth.login": [event_handlers.handle_user_logged_in],
        "auth.mfa_enabled": [event_handlers.handle_mfa_enabled],
        "auth.mfa_email.requested": [
            event_handlers.handle_mfa_email_delivery_requested
        ],
        "event.created": [
            event_handlers.handle_event_created,
            event_handlers.handle_event_created_notification,
            event_handlers.generate_event_embedding,
            event_handlers.index_event_for_search,
        ],
        "event.updated": [
            event_handlers.generate_event_embedding,
            event_handlers.index_event_for_search,
        ],
        "news.created": [
            event_handlers.handle_news_created_notification,
            event_handlers.generate_news_embedding,
            event_handlers.index_news_for_search,
        ],
        "news.updated": [
            event_handlers.generate_news_embedding,
            event_handlers.index_news_for_search,
        ],
        "news.comment_created": [
            event_handlers.handle_news_comment_created_notification
        ],
        "event.registration": [event_handlers.handle_event_registration],
        "notification.sent": [event_handlers.handle_notification_sent],
        "chat.message_sent": [event_handlers.handle_message_sent],
        "chat.message_edited": [event_handlers.handle_message_edited],
        "chat.message_deleted": [event_handlers.handle_message_deleted],
        "SCHEDULE_UPDATED": [event_handlers.handle_schedule_changed],
        "SCHEDULE_DELETED": [event_handlers.handle_schedule_changed],
        "SCHEDULE_CREATED": [event_handlers.acknowledge_audit_only_event],
        "GRADE_ASSIGNED": [event_handlers.acknowledge_audit_only_event],
        "GRADE_MODIFIED": [event_handlers.acknowledge_audit_only_event],
        "NOTIFICATION_DEAD_LETTER_RETRY": [event_handlers.acknowledge_audit_only_event],
        "NOTIFICATION_DEAD_LETTER_PURGE": [event_handlers.acknowledge_audit_only_event],
        "chat.deleted": [event_handlers.handle_chat_deleted],
        "chat.participant_removed": [event_handlers.handle_chat_participant_removed],
        "chat.participant_cache_invalidation": [
            event_handlers.handle_chat_participant_cache_invalidation
        ],
        "chat.attachment_cleanup_requested": [
            event_handlers.handle_attachment_cleanup_requested
        ],
        "notification.delivery_requested": [
            event_handlers.handle_notifications_requested
        ],
    }
    assert len(events) == 1
    assert events[0]["event"] == "Domain event handlers configured"
