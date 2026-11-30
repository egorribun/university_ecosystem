"""Privacy contracts for Python WebSocket fallback ingress warnings."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
import structlog
from starlette.websockets import WebSocketDisconnect
from structlog.testing import CapturingLogger
from structlog.typing import EventDict

from app.api.websocket import websocket_chat
from app.core.log_reference import log_reference
from app.core.logging import _format_safe_positional_args, _redact_pii


def _render_safe_arguments(
    logger: object, method_name: str, event: EventDict
) -> EventDict:
    return _format_safe_positional_args(
        logger, method_name, _redact_pii(logger, method_name, dict(event))
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("frame", "admitted", "event_prefix", "diagnostics", "error_message"),
    [
        (
            "x" * 61_441,
            True,
            "WS payload too large",
            {"frame_limit_bytes": 61_440},
            None,
        ),
        (
            json.dumps({"type": "message", "content": "x" * 32_769}),
            True,
            "WS message content too large",
            {"content_limit_codepoints": 32_768},
            None,
        ),
        ("{}", False, "WS rate limit exceeded", {}, "Rate limit exceeded"),
        (
            "{synthetic draft message",
            True,
            "Malformed WebSocket frame",
            {"error_type": "JSONDecodeError"},
            "Invalid JSON",
        ),
    ],
    ids=["frame-bytes", "content-codepoints", "rate-limit", "malformed-json"],
)
async def test_fallback_ingress_warnings_omit_user_and_payload(
    frame: str,
    admitted: bool,
    event_prefix: str,
    diagnostics: dict[str, int | str],
    error_message: str | None,
) -> None:
    websocket = AsyncMock()
    websocket.receive_text = AsyncMock(
        side_effect=[frame, WebSocketDisconnect(code=1000)]
    )
    user = SimpleNamespace(id=uuid4())
    manager = MagicMock(
        connect=AsyncMock(return_value=True),
        broadcast_presence=AsyncMock(),
        disconnect=AsyncMock(),
    )
    manager.check_rate_limit.return_value = admitted
    manager.is_online.return_value = False
    sink = CapturingLogger()
    logger = structlog.wrap_logger(
        sink,
        processors=[_render_safe_arguments, structlog.processors.JSONRenderer()],
        wrapper_class=structlog.stdlib.BoundLogger,
    )
    dispatcher = MagicMock(dispatch=AsyncMock())

    with (
        patch("app.api.websocket.logger", logger),
        patch("app.api.websocket.manager", manager),
        patch(
            "app.api.ws.authenticator.authenticator.authenticate_upgrade",
            new=AsyncMock(return_value=(user, "session", None)),
        ),
        patch(
            "app.api.websocket._resolve_user_from_ids",
            new=AsyncMock(return_value=(user, "session")),
        ),
        patch("app.api.ws.dispatcher.MessageDispatcher", return_value=dispatcher),
        patch(
            "app.api.websocket._update_last_seen",
            new=AsyncMock(return_value=datetime(2026, 10, 1, tzinfo=UTC)),
        ),
    ):
        await websocket_chat(websocket)

    if error_message is None:
        websocket.close.assert_awaited_once_with(code=1009, reason="Payload too large")
    else:
        websocket.send_json.assert_awaited_once_with(
            {"type": "error", "message": error_message}
        )
    dispatcher.dispatch.assert_not_awaited()

    warnings = [entry.args[0] for entry in sink.calls if entry.method_name == "warning"]
    assert len(warnings) == 1
    assert str(user.id) not in warnings[0]
    assert "synthetic draft message" not in warnings[0]
    warning = json.loads(warnings[0])
    assert warning["event"].startswith(event_prefix)
    assert {key: warning.get(key) for key in diagnostics} == diagnostics
    assert warning["user_ref"] == log_reference("ws-user", user.id)
