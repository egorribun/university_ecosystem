"""Security regressions for WebSocket message dispatch validation."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import WebSocket

from app.api.ws.dispatcher import MessageDispatcher
from app.core.log_reference import log_reference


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
