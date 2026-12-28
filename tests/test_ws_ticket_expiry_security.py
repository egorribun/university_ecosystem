"""Cross-service OTT expiry must be immutable, explicit and fail closed."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from fastapi import Request

from app.api.ws import ticket


@pytest.mark.asyncio
async def test_issued_ticket_carries_true_session_expiry():
    user = SimpleNamespace(id=uuid4(), is_active=True)
    expiry = datetime.now(UTC) + timedelta(seconds=93, microseconds=123456)
    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/",
            "headers": [],
            "query_string": b"",
        }
    )
    request.state.active_session = SimpleNamespace(
        user_id=user.id, jti="session-jti", revoked_at=None, expires_at=expiry
    )
    cache = AsyncMock()
    with patch.object(
        ticket, "get_revocation_redis_client", AsyncMock(return_value=cache)
    ):
        result = await ticket.issue_ws_upgrade_ticket(request, user)
    cache.set.assert_awaited_once_with(
        f"ott:ws:{result.ticket}",
        f"{user.id}:session-jti:{int(expiry.timestamp())}",
        ex=result.expires_in,
    )
    assert result.expires_in == ticket._get_ticket_ttl()


@pytest.mark.asyncio
async def test_issuer_rejects_session_whose_floored_cutoff_has_elapsed():
    from fastapi import HTTPException

    class FixedDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls(2030, 1, 1, 12, 0, 0, 100000, tzinfo=UTC)

    user = SimpleNamespace(id=uuid4(), is_active=True)
    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/",
            "headers": [],
            "query_string": b"",
        }
    )
    request.state.active_session = SimpleNamespace(
        user_id=user.id,
        jti="session-jti",
        revoked_at=None,
        expires_at=FixedDateTime(2030, 1, 1, 12, 0, 0, 900000, tzinfo=UTC),
    )
    cache = AsyncMock()
    with (
        patch.object(ticket, "datetime", FixedDateTime),
        patch.object(ticket, "get_revocation_redis_client", cache),
        pytest.raises(HTTPException) as error,
    ):
        await ticket.issue_ws_upgrade_ticket(request, user)
    assert error.value.status_code == 401
    cache.assert_not_awaited()
