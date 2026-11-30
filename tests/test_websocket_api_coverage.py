"""Focused route-level contracts for WebSocket ingress rejection paths."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch
from uuid import uuid4

import pytest
from starlette.websockets import WebSocketDisconnect

from app.api.websocket import websocket_chat
from app.core.config.storage import CHAT_MAX_WEBSOCKET_FRAME_BYTES
from app.core.log_reference import log_reference


def _manager() -> MagicMock:
    manager = MagicMock()
    manager.connect = AsyncMock(return_value=True)
    manager.disconnect = AsyncMock()
    manager.broadcast_presence = AsyncMock()
    manager.check_rate_limit.return_value = True
    manager.is_online.return_value = False
    return manager


def _authenticated_user() -> SimpleNamespace:
    return SimpleNamespace(id=uuid4())


@pytest.mark.asyncio
async def test_raw_oversized_frame_is_rejected_before_rate_limit_and_dispatch() -> None:
    websocket = AsyncMock()
    websocket.receive_text = AsyncMock(
        return_value="x" * (CHAT_MAX_WEBSOCKET_FRAME_BYTES + 1)
    )
    user = _authenticated_user()
    manager = _manager()
    dispatcher = SimpleNamespace(dispatch=AsyncMock())
    last_seen = datetime(2026, 10, 1, tzinfo=UTC)

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            new=AsyncMock(return_value=(user, "session", None)),
        ),
        patch("app.api.websocket.manager", manager),
        patch(
            "app.api.websocket._resolve_user_from_ids",
            AsyncMock(return_value=(user, "session")),
        ),
        patch("app.api.websocket.metrics.inc_ws_connections"),
        patch("app.api.websocket.metrics.dec_ws_connections"),
        patch("app.api.ws.dispatcher.MessageDispatcher", return_value=dispatcher),
        patch(
            "app.api.websocket._update_last_seen", new=AsyncMock(return_value=last_seen)
        ),
    ):
        await websocket_chat(websocket)

    websocket.close.assert_awaited_once_with(code=1009, reason="Payload too large")
    manager.check_rate_limit.assert_not_called()
    dispatcher.dispatch.assert_not_awaited()
    manager.disconnect.assert_awaited_once_with(websocket)


@pytest.mark.asyncio
async def test_malformed_json_sends_error_then_cleans_up_on_disconnect() -> None:
    websocket = AsyncMock()
    websocket.receive_text = AsyncMock(
        side_effect=["{malformed", WebSocketDisconnect(code=1000)]
    )
    user = _authenticated_user()
    manager = _manager()
    dispatcher = SimpleNamespace(dispatch=AsyncMock())
    last_seen = datetime(2026, 10, 1, tzinfo=UTC)

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            new=AsyncMock(return_value=(user, "session", None)),
        ),
        patch("app.api.websocket.manager", manager),
        patch(
            "app.api.websocket._resolve_user_from_ids",
            AsyncMock(return_value=(user, "session")),
        ),
        patch("app.api.websocket.metrics.inc_ws_connections"),
        patch("app.api.websocket.metrics.dec_ws_connections"),
        patch("app.api.ws.dispatcher.MessageDispatcher", return_value=dispatcher),
        patch(
            "app.api.websocket._update_last_seen", new=AsyncMock(return_value=last_seen)
        ),
    ):
        await websocket_chat(websocket)

    websocket.send_json.assert_awaited_once_with(
        {"type": "error", "message": "Invalid JSON"}
    )
    dispatcher.dispatch.assert_not_awaited()
    manager.disconnect.assert_awaited_once_with(websocket)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "receive_error",
    [
        pytest.param(WebSocketDisconnect(code=1000), id="peer-disconnect"),
        pytest.param(
            RuntimeError("Transport diagnostic contains caller data"),
            id="receive-failure",
        ),
    ],
)
async def test_fallback_lifecycle_logs_keep_only_keyed_correlation(
    receive_error: Exception,
) -> None:
    websocket = AsyncMock()
    websocket.receive_text = AsyncMock(side_effect=receive_error)
    user = _authenticated_user()
    manager = _manager()
    last_seen = datetime(2026, 10, 1, tzinfo=UTC)
    user_ref = log_reference("ws-user", user.id)

    with (
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            new=AsyncMock(return_value=(user, "session", None)),
        ),
        patch("app.api.websocket.logger") as log,
        patch("app.api.websocket.manager", manager),
        patch("app.api.websocket.metrics.inc_ws_connections"),
        patch("app.api.websocket.metrics.dec_ws_connections"),
        patch(
            "app.api.websocket._update_last_seen", new=AsyncMock(return_value=last_seen)
        ),
    ):
        await websocket_chat(websocket)

    manager.disconnect.assert_awaited_once_with(websocket)
    termination = (
        call.info("WebSocket disconnected", user_ref=user_ref)
        if isinstance(receive_error, WebSocketDisconnect)
        else call.error(
            "WebSocket unexpectedly closed",
            user_ref=user_ref,
            exception_type=type(receive_error).__name__,
        )
    )
    assert log.method_calls == [
        termination,
        call.info("WebSocket cleanup", user_ref=user_ref),
    ]
