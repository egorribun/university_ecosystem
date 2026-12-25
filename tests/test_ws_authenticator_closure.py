"""Closure tests for WebSocket origin and credential fallbacks."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.api.ws import authenticator as authenticator_module
from app.api.ws.authenticator import WsAuthenticator, _get_allowed_ws_origins
from tests.helpers.log_events import captured_log_events


def _websocket(
    *, origin: str | None = None, ticket: str | None = None, cookie: str | None = None
):
    websocket = MagicMock()
    websocket.headers = {"origin": origin} if origin is not None else {}
    websocket.query_params = {"ticket": ticket} if ticket is not None else {}
    websocket.cookies = {"access_token_v2": cookie} if cookie is not None else {}
    websocket.close = AsyncMock()
    return websocket


def test_allowed_origins_normalize_trailing_slash_and_empty_setting():
    with patch(
        "app.core.config.settings",
        SimpleNamespace(
            frontend_origins_list=["https://ui.example/", "https://ui.exampleX"]
        ),
    ):
        assert _get_allowed_ws_origins() == frozenset(
            {"https://ui.example", "https://ui.exampleX"}
        )
    with patch("app.core.config.settings", SimpleNamespace(frontend_origins_list=[])):
        assert _get_allowed_ws_origins() == frozenset()


@pytest.mark.asyncio
async def test_rejects_invalid_origin_before_authentication():
    websocket = _websocket(origin="https://attacker.example", ticket="ticket")

    with (
        patch(
            "app.api.ws.authenticator._ALLOWED_WS_ORIGINS",
            frozenset({"https://ui.example"}),
        ),
        patch(
            "app.api.ws.authenticator.get_user_from_ticket", new=AsyncMock()
        ) as get_ticket,
        patch("app.api.ws.authenticator.logger.warning") as warning,
    ):
        result = await WsAuthenticator().authenticate_upgrade(websocket)

    assert result == (None, None, None)
    websocket.close.assert_awaited_once_with(code=1008)
    get_ticket.assert_not_awaited()
    warning.assert_called_once_with("WebSocket upgrade rejected: origin not allowed")


@pytest.mark.asyncio
async def test_invalid_ticket_without_cookie_returns_anonymous():
    websocket = _websocket(ticket="ticket")

    with (
        patch("app.api.ws.authenticator._ALLOWED_WS_ORIGINS", frozenset()),
        patch(
            "app.api.ws.authenticator.get_user_from_ticket",
            new=AsyncMock(return_value=(None, None)),
        ) as get_ticket,
    ):
        with captured_log_events(authenticator_module) as events:
            result = await WsAuthenticator().authenticate_upgrade(websocket)

    assert result == (None, None, None)
    get_ticket.assert_awaited_once_with("ticket")
    assert events == [
        {"event": "Attempting WS ticket auth", "log_level": "info"},
        {
            "event": "WS ticket auth failed: invalid or expired ticket",
            "log_level": "warning",
        },
    ]


@pytest.mark.asyncio
async def test_invalid_cookie_returns_anonymous():
    websocket = _websocket(cookie="invalid")

    with (
        patch("app.api.ws.authenticator._ALLOWED_WS_ORIGINS", frozenset()),
        patch(
            "app.api.ws.authenticator.get_user_from_cookie",
            new=AsyncMock(return_value=(None, None)),
        ) as get_cookie,
    ):
        with captured_log_events(authenticator_module) as events:
            result = await WsAuthenticator().authenticate_upgrade(websocket)

    assert result == (None, None, None)
    get_cookie.assert_awaited_once_with("invalid")
    assert events == [
        {"event": "Attempting WS cookie auth", "log_level": "info"},
        {"event": "WS cookie auth failed: invalid cookie", "log_level": "warning"},
    ]


@pytest.mark.asyncio
async def test_successful_ticket_auth_skips_cookie_fallback():
    websocket = _websocket(ticket="ticket", cookie="stale-cookie")
    user = SimpleNamespace(id="user-1")

    with (
        patch("app.api.ws.authenticator._ALLOWED_WS_ORIGINS", frozenset()),
        patch(
            "app.api.ws.authenticator.get_user_from_ticket",
            new=AsyncMock(return_value=(user, "ticket-jti")),
        ) as get_ticket,
        patch(
            "app.api.ws.authenticator.get_user_from_cookie", new=AsyncMock()
        ) as get_cookie,
    ):
        with captured_log_events(authenticator_module) as events:
            result = await WsAuthenticator().authenticate_upgrade(websocket)

    assert result == (user, "ticket-jti", None)
    assert events == [
        {"event": "Attempting WS ticket auth", "log_level": "info"},
        {"event": "WS ticket auth successful", "log_level": "info"},
    ]
    get_ticket.assert_awaited_once_with("ticket")
    get_cookie.assert_not_awaited()


@pytest.mark.asyncio
async def test_successful_cookie_auth_is_returned_when_ticket_is_absent():
    websocket = _websocket(cookie="access-token")
    user = SimpleNamespace(id="user-2")

    with (
        patch("app.api.ws.authenticator._ALLOWED_WS_ORIGINS", frozenset()),
        patch(
            "app.api.ws.authenticator.get_user_from_cookie",
            new=AsyncMock(return_value=(user, "cookie-jti")),
        ) as get_cookie,
    ):
        with captured_log_events(authenticator_module) as events:
            result = await WsAuthenticator().authenticate_upgrade(websocket)

    assert result == (user, "cookie-jti", None)
    assert events == [
        {"event": "Attempting WS cookie auth", "log_level": "info"},
        {"event": "WS cookie auth successful", "log_level": "info"},
    ]
    get_cookie.assert_awaited_once_with("access-token")


@pytest.mark.asyncio
async def test_websocket_chat_does_not_double_close_after_origin_rejection():
    from starlette.websockets import WebSocketState

    from app.api.websocket import websocket_chat

    websocket = _websocket(origin="https://attacker.example", ticket="ticket")
    websocket.application_state = WebSocketState.CONNECTING

    async def _close_side_effect(*_args, **_kwargs) -> None:
        websocket.application_state = WebSocketState.DISCONNECTED

    websocket.close = AsyncMock(side_effect=_close_side_effect)

    with patch(
        "app.api.ws.authenticator._ALLOWED_WS_ORIGINS",
        frozenset({"https://ui.example"}),
    ):
        await websocket_chat(websocket)

    websocket.close.assert_awaited_once_with(code=1008)

    # When authentication fails while socket is still open, closes once with 4001
    open_ws = _websocket(origin="https://ui.example")
    open_ws.application_state = WebSocketState.CONNECTING
    open_ws.close = AsyncMock()
    with patch(
        "app.api.ws.authenticator._ALLOWED_WS_ORIGINS",
        frozenset({"https://ui.example"}),
    ):
        await websocket_chat(open_ws)
    open_ws.close.assert_awaited_once_with(code=4001, reason="Authentication required")


@pytest.mark.asyncio
async def test_an_origin_with_a_trailing_slash_matches_the_allowed_origin():
    websocket = _websocket(origin="https://ui.example/", ticket="ticket")
    user = SimpleNamespace(id="user")

    with (
        patch(
            "app.api.ws.authenticator._ALLOWED_WS_ORIGINS",
            frozenset({"https://ui.example"}),
        ),
        patch(
            "app.api.ws.authenticator.get_user_from_ticket",
            new=AsyncMock(return_value=(user, "session-jti")),
        ),
    ):
        result = await WsAuthenticator().authenticate_upgrade(websocket)

    assert result == (user, "session-jti", None)
    websocket.close.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "events_expected"),
    [
        ("ticket", ["Attempting WS ticket auth", "WS ticket auth successful"]),
        ("cookie", ["Attempting WS cookie auth", "WS cookie auth successful"]),
    ],
)
async def test_each_step_of_a_successful_upgrade_is_recorded(method, events_expected):
    from app.api.ws import authenticator as authenticator_module

    websocket = _websocket(**{method: "credential"})
    user = SimpleNamespace(id="user")

    with (
        patch("app.api.ws.authenticator._ALLOWED_WS_ORIGINS", frozenset()),
        patch(
            f"app.api.ws.authenticator.get_user_from_{method}",
            new=AsyncMock(return_value=(user, "session-jti")),
        ),
        captured_log_events(authenticator_module) as events,
    ):
        result = await WsAuthenticator().authenticate_upgrade(websocket)

    assert result == (user, "session-jti", None)
    assert events == [{"event": name, "log_level": "info"} for name in events_expected]
