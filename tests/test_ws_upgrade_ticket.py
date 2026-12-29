"""Issuance of WebSocket upgrade tickets (POST /ws/ticket).

ws-hub redeems them: services/ws-hub/pkg/hub covers that side.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.api.ws.ticket import TICKET_KEY_PREFIX, WsTicketResponse

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _make_active_session(
    user_id: uuid.UUID, jti: str, revoked: bool = False
) -> MagicMock:
    session = MagicMock()
    session.user_id = user_id
    session.jti = jti
    session.expires_at = datetime.now(UTC) + timedelta(hours=1)
    session.revoked_at = datetime.now(UTC) if revoked else None
    return session


def _make_user(active: bool = True) -> MagicMock:
    user = MagicMock()
    user.id = uuid.uuid4()
    user.is_active = active
    return user


# ---------------------------------------------------------------------------
# POST /ws/ticket  (unit tests via mocked dependencies)
# ---------------------------------------------------------------------------


class TestIssueWsUpgradeTicket:
    """Tests for app/api/ws/ticket.issue_ws_upgrade_ticket."""

    @pytest.mark.asyncio
    async def test_returns_ticket_and_ttl(self):
        """Successful ticket issuance returns a 64-char hex ticket with expires_in=15."""
        from app.api.ws.ticket import issue_ws_upgrade_ticket

        user_id = uuid.uuid4()
        jti = str(uuid.uuid4())

        mock_request = MagicMock()
        mock_request.cookies = {"access_token_v2": "dummy"}
        mock_request.headers = {}
        mock_request.state.active_session = _make_active_session(user_id, jti)
        mock_user = _make_user()
        mock_user.id = user_id

        mock_redis = AsyncMock()
        mock_redis.set = AsyncMock()

        with (
            patch(
                "app.api.ws.ticket.get_revocation_redis_client",
                new=AsyncMock(return_value=mock_redis),
            ),
            patch("app.api.ws.ticket.resolve_locale", return_value="en"),
        ):
            result = await issue_ws_upgrade_ticket(
                request=mock_request, current_user=mock_user
            )

        assert isinstance(result, WsTicketResponse)
        assert len(result.ticket) == 64
        assert result.expires_in == 15

    @pytest.mark.asyncio
    async def test_redis_set_called_with_correct_key_and_ttl(self):
        """Ticket stored under 'ott:ws:{ticket}' with ex=15."""
        from app.api.ws.ticket import issue_ws_upgrade_ticket

        user_id = uuid.uuid4()
        jti = str(uuid.uuid4())

        mock_request = MagicMock()
        mock_request.headers = {"X-Tenant-ID": "00000000-0000-0000-0000-000000000999"}
        mock_request.state.active_session = _make_active_session(user_id, jti)
        mock_user = _make_user()
        mock_user.id = user_id
        mock_redis = AsyncMock()
        mock_redis.set = AsyncMock()

        with (
            patch(
                "app.api.ws.ticket.get_revocation_redis_client",
                new=AsyncMock(return_value=mock_redis),
            ),
            patch("app.api.ws.ticket.resolve_locale", return_value="en"),
        ):
            result = await issue_ws_upgrade_ticket(
                request=mock_request, current_user=mock_user
            )

        mock_redis.set.assert_called_once()
        call_args = mock_redis.set.call_args
        key_arg = call_args[0][0]
        value_arg = call_args[0][1]

        assert key_arg == f"{TICKET_KEY_PREFIX}{result.ticket}"
        expiry = int(mock_request.state.active_session.expires_at.timestamp())
        assert value_arg == f"{user_id}:{jti}:{expiry}"
        assert call_args[1]["ex"] == 15

    @pytest.mark.asyncio
    async def test_ticket_entropy_is_unique(self):
        """Each call generates a distinct ticket (256-bit collision resistance)."""
        from app.api.ws.ticket import issue_ws_upgrade_ticket

        user_id = uuid.uuid4()
        jti = str(uuid.uuid4())
        mock_request = MagicMock()
        mock_request.headers = {}
        mock_request.state.active_session = _make_active_session(user_id, jti)
        mock_user = _make_user()
        mock_user.id = user_id
        mock_redis = AsyncMock()
        mock_redis.set = AsyncMock()

        tickets = set()
        for _ in range(5):
            with (
                patch(
                    "app.api.ws.ticket.get_revocation_redis_client",
                    new=AsyncMock(return_value=mock_redis),
                ),
                patch("app.api.ws.ticket.resolve_locale", return_value="en"),
            ):
                result = await issue_ws_upgrade_ticket(
                    request=mock_request, current_user=mock_user
                )
            tickets.add(result.ticket)

        assert len(tickets) == 5, "Each call must generate a unique ticket"
