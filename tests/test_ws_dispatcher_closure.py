"""Security regressions for WebSocket message dispatch validation."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from dishka import Scope
from fastapi import WebSocket

from app.api.ws.dispatcher import MessageDispatcher
from app.auth.rbac import PermissionChecker, SpiceDBUnavailableError
from app.core.log_reference import log_reference
from app.models.enums import UserRole
from app.services.audit_service import SecurityEvent


@pytest.mark.parametrize("chat_id", [42, {"id": "not-a-uuid"}])
@pytest.mark.asyncio
async def test_read_rejects_non_uuid_json_chat_id_before_database_access(
    chat_id: object,
) -> None:
    websocket = AsyncMock(spec=WebSocket)
    user = SimpleNamespace(id=uuid4())
    session_factory = MagicMock()
    repository = MagicMock()
    repository.check_participant = AsyncMock(return_value=False)
    repository_type = MagicMock(return_value=repository)

    @asynccontextmanager
    async def fake_session() -> AsyncIterator[MagicMock]:
        yield MagicMock()

    session_factory.side_effect = fake_session

    with (
        patch("app.api.ws.dispatcher.async_session", session_factory),
        patch("app.api.ws.dispatcher.ChatRepository", repository_type),
    ):
        await MessageDispatcher(MagicMock()).dispatch(
            websocket,
            user,
            None,
            {"type": "read", "chat_id": chat_id},
        )

    websocket.send_json.assert_awaited_once_with(
        {"type": "error", "message": "Invalid chat_id format"}
    )
    session_factory.assert_not_called()
    repository_type.assert_not_called()


@pytest.mark.parametrize("as_text", [False, True], ids=["uuid", "uppercase-text"])
@pytest.mark.asyncio
async def test_read_denial_uses_canonical_keyed_references(as_text: bool) -> None:
    websocket = AsyncMock(spec=WebSocket)
    user = SimpleNamespace(id=uuid4())
    chat_id = uuid4()
    session_factory = MagicMock()
    repository = MagicMock()
    repository.check_participant = AsyncMock(return_value=False)
    repository_type = MagicMock(return_value=repository)

    @asynccontextmanager
    async def fake_session() -> AsyncIterator[MagicMock]:
        yield MagicMock()

    session_factory.side_effect = fake_session

    with (
        patch("app.api.ws.dispatcher.async_session", session_factory),
        patch("app.api.ws.dispatcher.ChatRepository", repository_type),
        patch("app.api.ws.dispatcher.logger") as log,
    ):
        await MessageDispatcher(MagicMock()).dispatch(
            websocket,
            user,
            None,
            {"type": "read", "chat_id": str(chat_id).upper() if as_text else chat_id},
        )

    session_factory.assert_called_once_with()
    repository.check_participant.assert_awaited_once_with(chat_id, user.id)
    websocket.send_json.assert_awaited_once_with(
        {"type": "error", "message": "Access denied"}
    )

    log.warning.assert_called_once_with(
        "WebSocket chat read denied: user is not a participant",
        user_ref=log_reference("ws-user", user.id),
        chat_ref=log_reference("ws-chat", chat_id),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("chat_type", ["group", "dm", None])
async def test_read_marks_the_chat_as_its_kind_and_as_direct_when_unknown(
    chat_type: str | None,
) -> None:
    websocket = AsyncMock(spec=WebSocket)
    user = SimpleNamespace(id=uuid4())
    chat_id = uuid4()
    session = AsyncMock()
    repository = MagicMock()
    repository.check_participant = AsyncMock(return_value=True)
    repository.get_chat_type = AsyncMock(return_value=chat_type)
    repository.mark_messages_read = AsyncMock(return_value=(None, 0))

    @asynccontextmanager
    async def fake_session() -> AsyncIterator[AsyncMock]:
        yield session

    with (
        patch("app.api.ws.dispatcher.async_session", fake_session),
        patch("app.api.ws.dispatcher.ChatRepository", return_value=repository),
    ):
        await MessageDispatcher(MagicMock()).dispatch(
            websocket, user, None, {"type": "read", "chat_id": str(chat_id)}
        )

    repository.mark_messages_read.assert_awaited_once_with(
        chat_id, user.id, chat_type or "dm"
    )


def _socket() -> AsyncMock:
    websocket = AsyncMock(spec=WebSocket)
    websocket.url = SimpleNamespace(path="/ws/chat")
    websocket.client = SimpleNamespace(host="203.0.113.7")
    return websocket


class _Request:
    """The application container: one request scope holding the checker."""

    def __init__(self, checker: object) -> None:
        self.checker = checker

    def __call__(self, *, scope: Scope) -> _Request:
        assert scope is Scope.REQUEST
        return self

    async def __aenter__(self) -> _Request:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        return None

    async def get(self, kind: type) -> object:
        assert kind is PermissionChecker
        return self.checker


async def _online(
    role: UserRole, container: object | None
) -> tuple[AsyncMock, MagicMock, SimpleNamespace]:
    websocket = _socket()
    user = SimpleNamespace(id=uuid4(), role=role)
    manager = MagicMock()
    manager.is_online = lambda _user_id: True
    with (
        patch("app.api.ws.dispatcher.audit_service") as audit,
        patch(
            "app.api.ws.presence._get_presence_audience",
            new=AsyncMock(return_value=[user.id]),
        ),
    ):
        await MessageDispatcher(manager, container=container).dispatch(
            websocket, user, "session", {"type": "get_online"}
        )
    return websocket, audit, user


def _answering(answer: object) -> _Request:
    """A container whose checker gives, or raises, ``answer``."""
    if isinstance(answer, Exception):
        check = AsyncMock(side_effect=answer)
    else:
        check = AsyncMock(return_value=answer)
    return _Request(SimpleNamespace(check_admin=check))


_NO_CONTAINER = object()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("role", "answer", "reason", "message"),
    [
        (UserRole.STUDENT, True, "admin_required", "Access denied"),
        (
            UserRole.ADMIN,
            _NO_CONTAINER,
            "authorization_unavailable",
            "Authorization service unavailable",
        ),
        (
            UserRole.ADMIN,
            SpiceDBUnavailableError("down"),
            "spicedb_unavailable",
            "Authorization service unavailable",
        ),
        (UserRole.ADMIN, False, "admin_required", "Access denied"),
    ],
    ids=["not an admin", "no container", "checker down", "checker refuses"],
)
async def test_refused_online_list_is_answered_and_audited(
    role: UserRole, answer: object, reason: str, message: str
) -> None:
    container = None if answer is _NO_CONTAINER else _answering(answer)

    websocket, audit, user = await _online(role, container)

    websocket.send_json.assert_awaited_once_with({"type": "error", "message": message})
    audit.log.assert_called_once_with(
        SecurityEvent.ACCESS_DENIED,
        user_id=user.id,
        reason=reason,
        action="presence.get_online",
        ws_path="/ws/chat",
        ws_client="203.0.113.7",
    )


@pytest.mark.asyncio
async def test_given_online_list_is_audited_with_its_size() -> None:
    checker = SimpleNamespace(check_admin=AsyncMock(return_value=True))

    websocket, audit, user = await _online(UserRole.ADMIN, _Request(checker))

    checker.check_admin.assert_awaited_once_with(str(user.id), user=user)
    websocket.send_json.assert_awaited_once_with(
        {"type": "online_list", "users": [str(user.id)]}
    )
    audit.log.assert_called_once_with(
        "presence.online_list",
        user_id=user.id,
        action="presence.get_online",
        result_count=1,
        scope="chat_participants",
        ws_path="/ws/chat",
        ws_client="203.0.113.7",
    )


@pytest.mark.asyncio
async def test_ping_answers_and_announces_the_stored_activity_time() -> None:
    websocket = _socket()
    user = SimpleNamespace(id=uuid4())
    manager = MagicMock()
    manager.broadcast_presence = AsyncMock()
    seen = datetime(2026, 1, 2, 3, 4, tzinfo=UTC)

    with patch(
        "app.api.ws.dispatcher.update_last_seen", new=AsyncMock(return_value=seen)
    ) as stored:
        await MessageDispatcher(manager).dispatch(
            websocket, user, "session", {"type": "ping"}
        )

    stored.assert_awaited_once_with("session")
    websocket.send_json.assert_awaited_once_with({"type": "pong"})
    manager.broadcast_presence.assert_awaited_once_with(
        user.id, True, seen, source="ping"
    )


@pytest.mark.asyncio
async def test_read_checks_and_stores_the_named_chat_then_tells_the_others() -> None:
    websocket = _socket()
    user = SimpleNamespace(id=uuid4())
    chat_id = uuid4()
    read_at = datetime(2026, 1, 2, 3, 4, tzinfo=UTC)
    session = AsyncMock()
    repository = MagicMock()
    repository.check_participant = AsyncMock(return_value=True)
    repository.get_chat_type = AsyncMock(return_value="group")
    repository.mark_messages_read = AsyncMock(return_value=(read_at, 1))
    manager = MagicMock()
    manager.broadcast_to_chat = AsyncMock()

    @asynccontextmanager
    async def fake_session() -> AsyncIterator[AsyncMock]:
        yield session

    with (
        patch("app.api.ws.dispatcher.async_session", fake_session),
        patch(
            "app.api.ws.dispatcher.ChatRepository", return_value=repository
        ) as repositories,
    ):
        await MessageDispatcher(manager).dispatch(
            websocket, user, None, {"type": "read", "chat_id": chat_id}
        )

    repositories.assert_called_once_with(session)
    repository.check_participant.assert_awaited_once_with(chat_id, user.id)
    repository.get_chat_type.assert_awaited_once_with(chat_id)
    session.commit.assert_awaited_once_with()
    manager.broadcast_to_chat.assert_awaited_once_with(
        chat_id,
        {
            "type": "read",
            "chat_id": str(chat_id),
            "user_id": str(user.id),
            "read_at": "2026-01-02T03:04:00+00:00",
        },
        exclude_user_id=user.id,
    )
    websocket.send_json.assert_not_awaited()


@pytest.mark.asyncio
async def test_unknown_message_type_is_answered() -> None:
    websocket = _socket()

    await MessageDispatcher(MagicMock()).dispatch(
        websocket, SimpleNamespace(id=uuid4()), None, {"type": "other"}
    )

    websocket.send_json.assert_awaited_once_with(
        {"type": "error", "message": "Unknown message type"}
    )
