"""Privacy regressions for WebSocket authentication infrastructure failures."""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, call, patch
from uuid import uuid4

import pytest
from sqlalchemy.exc import SQLAlchemyError

from app.api.ws.auth import get_user_from_ticket, get_user_from_token


@pytest.mark.asyncio
async def test_token_infrastructure_failure_logs_only_exception_type() -> None:
    with (
        patch(
            "app.auth.security.decode_token",
            side_effect=RuntimeError("Decoder diagnostic contains caller data"),
        ),
        patch("app.api.ws.auth.logger") as log,
    ):
        assert await get_user_from_token("fixture-credential") == (None, None)

    assert log.method_calls == [
        call.error(
            "WebSocket token validation: unexpected infrastructure failure",
            exception_type="RuntimeError",
        )
    ]


@pytest.mark.asyncio
async def test_ticket_user_resolution_failure_logs_only_exception_type() -> None:
    expires_at = int((datetime.now(UTC) + timedelta(hours=1)).timestamp())
    ticket_cache = AsyncMock()
    ticket_cache.getdel.return_value = f"{uuid4()}:fixture-session:{expires_at}"
    revocation_cache = AsyncMock()
    revocation_cache.exists.return_value = False

    with (
        patch("app.deps.cache.get_cache_client", return_value=ticket_cache),
        patch(
            "app.api.ws.auth.get_revocation_redis_client",
            return_value=revocation_cache,
        ),
        patch(
            "app.api.ws.auth.async_session",
            side_effect=SQLAlchemyError(
                "Database diagnostic contains query parameters"
            ),
        ) as session,
        patch("app.api.ws.auth.logger") as log,
    ):
        assert await get_user_from_ticket("a" * 64) == (None, None)

    session.assert_called_once_with()
    assert log.method_calls == [
        call.error(
            "WS ticket: unexpected error resolving user",
            exception_type="SQLAlchemyError",
        )
    ]
