"""Domain event handler registration, embedding text and comment notification lookups."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID, uuid4

import pytest
from sqlalchemy import create_engine
from sqlalchemy.event import listens_for
from sqlalchemy.sql import ClauseElement

from app import models
from app.api.ws import connection_manager, presence
from app.core import events
from app.core.config import settings
from app.core.events import (
    AttachmentCleanupRequested,
    ChatDeleted,
    ChatParticipantCacheInvalidation,
    ChatParticipantRemoved,
    EventCreated,
    MessageDeleted,
    MessageEdited,
    MessageSent,
    NewsCommentCreated,
    NewsCreated,
    NotificationsRequested,
)
from app.core.log_reference import log_reference
from app.models import Chat, Message, News, User
from app.models.chat import chat_participants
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

    with captured_log_events(event_handlers) as captured:
        event_handlers.configure_event_handlers()

    assert [(item["event"], item["log_level"]) for item in captured] == [
        ("Domain event handlers configured", "info")
    ]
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
async def test_set_message_rls_identity_picks_the_lowest_member_of_the_chat() -> None:
    engine = create_engine("sqlite://")
    identities: list[tuple[str, str, int]] = []

    @listens_for(engine, "connect")
    def _provide_set_config(dbapi_connection, _record) -> None:
        dbapi_connection.create_function(
            "set_config", 3, lambda *args: identities.append(args)
        )

    chat_id = uuid4()
    lower, higher = sorted([uuid4(), uuid4()])
    with engine.connect() as connection:
        connection.exec_driver_sql(
            "CREATE TABLE chat_participants (chat_id, user_id, joined_at)"
        )
        connection.execute(
            chat_participants.insert(),
            [
                {"chat_id": chat_id, "user_id": higher},
                {"chat_id": chat_id, "user_id": lower},
                {"chat_id": uuid4(), "user_id": UUID(int=1)},
            ],
        )

        async def execute(statement, parameters=None):
            return connection.execute(statement, parameters or {})

        db = SimpleNamespace(
            execute=execute,
            get_bind=lambda: SimpleNamespace(
                dialect=SimpleNamespace(name="postgresql")
            ),
        )
        selected = await event_handlers._set_message_rls_identity(db, chat_id)
    engine.dispose()

    assert selected == lower
    assert identities == [("app.current_user_id", str(lower), 1)]


@pytest.mark.asyncio
async def test_handle_message_sent_logs_exact_error_when_identifiers_missing() -> None:
    with captured_log_events(event_handlers) as events:
        result = await event_handlers.handle_message_sent(
            MessageSent(message_id=None, chat_id=uuid4())
        )

    assert result is None
    assert len(events) == 1
    assert events[0]["event"] == "Message sent event is missing its identifiers"
    assert events[0]["log_level"] == "error"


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
    assert payload.get("log_level") == "error"
    assert payload.get("reason") == expected_reason
    assert payload.get("message_ref") == log_reference("chat-message", message_id)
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
                if chat_id not in params.values():
                    return SimpleNamespace(scalar_one_or_none=lambda: None)
                return SimpleNamespace(scalar_one_or_none=lambda: member_id)
            assert parameters == {"uid": str(member_id)}
            return SimpleNamespace()

        async def get(*args: object) -> object:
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
    edited = MessageEdited(message_id=message_id, chat_id=chat_id)
    await event_handlers.handle_message_edited(edited)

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
        event_id=edited.event_id,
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
                if chat_id not in params.values():
                    return SimpleNamespace(scalar_one_or_none=lambda: None)
                return SimpleNamespace(scalar_one_or_none=lambda: member_id)
            assert parameters == {"uid": str(member_id)}
            return SimpleNamespace()

        async def get(*args: object) -> object:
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
    deleted = MessageDeleted(message_id=message_id, chat_id=chat_id)
    await event_handlers.handle_message_deleted(deleted)

    broadcast.assert_awaited_once_with(
        chat_id,
        {
            "type": "message_deleted",
            "message_id": str(message_id),
            "chat_id": str(chat_id),
            "deleted_at": deleted_at.isoformat(),
        },
        propagate_nats_failure=True,
        event_id=deleted.event_id,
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

    event = ChatDeleted(chat_id=chat_id, participant_id=participant_id)
    await event_handlers.handle_chat_deleted(event)
    invalidate.assert_awaited_once_with(
        str(participant_id),
        str(chat_id),
        evict_room=True,
        event_id=event.event_id,
        raise_on_failure=True,
    )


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

    event = ChatParticipantRemoved(chat_id=chat_id, user_id=user_id)
    await event_handlers.handle_chat_participant_removed(event)
    invalidate.assert_awaited_once_with(
        str(user_id),
        str(chat_id),
        evict_room=True,
        event_id=event.event_id,
        raise_on_failure=True,
    )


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
        assert payload.get("log_level") == "info"
        assert payload.get("scope") == scope
    else:
        assert events == []


async def test_handlers_log_which_records_they_saw(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ws_hub_client, "invalidate_ws_hub_cache", AsyncMock())
    chat_id, user_id, event_id = uuid4(), uuid4(), uuid4()
    created = EventCreated(event_id_entity=event_id, organizer_id=user_id, title="T")
    deleted = ChatDeleted(chat_id=chat_id, participant_id=user_id)
    removed = ChatParticipantRemoved(chat_id=chat_id, user_id=user_id)

    with captured_log_events(event_handlers) as captured:
        await event_handlers.log_all_events(created)
        await event_handlers.handle_event_created(created)
        await event_handlers.handle_chat_deleted(deleted)
        await event_handlers.handle_chat_participant_removed(removed)

    assert [(item["event"], item["positional_args"]) for item in captured] == [
        ("Domain event: %s (id=%s)", (created.event_type, created.event_id)),
        (
            "Event created: event_id=%s, organizer=%s, title=%s",
            (event_id, user_id, "T"),
        ),
        (
            "ws-hub cache invalidated via outbox: chat=%s participant=%s",
            (chat_id, user_id),
        ),
        (
            "ws-hub room membership revoked via outbox: chat=%s participant=%s",
            (chat_id, user_id),
        ),
    ]


async def test_cleanup_reports_how_many_files_it_deleted_and_retained(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    urls = [f"/static/chat/{index}" for index in range(131)]
    db = AsyncMock()
    db.execute.return_value = MagicMock()
    db.execute.return_value.scalars.return_value.all.side_effect = [
        urls[:2],
        urls[128:129],
    ]
    service = MagicMock()
    service.cleanup_files = AsyncMock()
    monkeypatch.setattr(event_handlers, "async_session", lambda: _session_factory(db))
    monkeypatch.setattr(
        "app.services.chat.attachment_service.ChatAttachmentService", lambda: service
    )
    chat_id = uuid4()

    with captured_log_events(event_handlers) as captured:
        await event_handlers.handle_attachment_cleanup_requested(
            AttachmentCleanupRequested(chat_id=chat_id, attachment_urls=urls)
        )

    assert captured == [
        {
            "event": "attachment_cleanup_requested: deleted %d file(s), "
            "retained %d referenced file(s) for chat=%s",
            "log_level": "info",
            "positional_args": (128, 3, chat_id),
        }
    ]


async def test_redelivery_reports_the_number_of_notifications_and_the_channel(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = AsyncMock()
    monkeypatch.setattr(event_handlers, "async_session", lambda: _session_factory(db))
    monkeypatch.setattr(
        "app.services.notifications.delivery.redeliver_notifications",
        AsyncMock(return_value=SimpleNamespace(retryable_failures=0)),
    )
    event = NotificationsRequested(
        notification_ids=[uuid4(), uuid4()], channel="push", payload_data={}
    )

    with captured_log_events(event_handlers) as captured:
        await event_handlers.handle_notifications_requested(event)

    assert [(item["event"], item["positional_args"]) for item in captured] == [
        (
            "NotificationsRequested: %d notification(s) to deliver (channel=%s)",
            (2, "push"),
        )
    ]


@pytest.mark.parametrize(
    ("enabled", "api_key", "raises"),
    [
        (False, "unit-test-mode", False),
        (True, None, False),
        (True, "unit-test-mode", True),
    ],
    ids=["disabled", "no key", "configured"],
)
async def test_provider_failure_is_kept_only_for_a_configured_provider(
    monkeypatch: pytest.MonkeyPatch, enabled: bool, api_key: str | None, raises: bool
) -> None:
    monkeypatch.setattr(settings, "semantic_search_enabled", enabled)
    monkeypatch.setattr(settings, "embedding_api_key", api_key)
    service = MagicMock()
    service.get_embedding = AsyncMock(
        side_effect=event_handlers.SemanticSearchUnavailableError("down")
    )

    if raises:
        with pytest.raises(event_handlers.SemanticSearchUnavailableError):
            await event_handlers._get_content_embedding(service, "text")
    else:
        assert await event_handlers._get_content_embedding(service, "text") is None
    if raises:
        with pytest.raises(RuntimeError) as caught:
            event_handlers._usable_content_embedding([0.0])
        assert str(caught.value) == (
            "Embedding projection failed: provider returned no usable vector"
        )


def test_a_stored_identifier_is_read_back_as_the_same_uuid() -> None:
    identifier = uuid4()

    assert event_handlers._required_event_uuid(str(identifier)) == identifier


async def test_group_notification_gets_the_sender_with_their_profile(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    sender = await user_factory(full_name="Alice Sender")
    chat = Chat(chat_type="group", name="Study")
    db_session.add(chat)
    await db_session.flush()
    await db_session.execute(
        chat_participants.insert().values(chat_id=chat.id, user_id=sender.id)
    )
    message = Message(chat_id=chat.id, sender_id=sender.id, content="hello")
    db_session.add(message)
    await db_session.commit()
    ids = (message.id, chat.id)
    # A worker session has not read the sender or the profile before.
    db_session.expunge_all()

    @asynccontextmanager
    async def factory():
        yield db_session

    names: list[str] = []

    async def notify(**kwargs: object) -> None:
        names.append(kwargs["sender"].profile.full_name)

    service = SimpleNamespace(notify_new_message=notify)
    monkeypatch.setattr(event_handlers, "async_session", factory)
    monkeypatch.setattr(
        chat_notification_service, "ChatNotificationService", lambda _db: service
    )

    await event_handlers.handle_message_sent(
        MessageSent(message_id=ids[0], chat_id=ids[1])
    )

    assert names == ["Alice Sender"]
