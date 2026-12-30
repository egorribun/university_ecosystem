"""Redis contracts between the Python producer and ws-hub, which redeems tickets.

The in-memory Redis server keeps the tests hermetic; it does not stand in for
Go gateway or ws-hub execution. Those services have separate runtime tests. The
names ws-hub reads are taken from its source.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
import pytest_asyncio
from fakeredis.aioredis import FakeRedis
from fastapi import Request

from app.api.ws import ticket
from app.auth.redis_session import RedisSessionBackend

_HUB = Path(__file__).resolve().parents[2] / "services/ws-hub/pkg/hub"


def _hub_constant(file_name: str, name: str) -> str:
    source = (_HUB / file_name).read_text(encoding="utf-8")
    match = re.search(rf'^\s*(?:const )?{name}\s*=\s*"([^"]+)"', source, re.MULTILINE)
    assert match is not None, f"ws-hub constant {name} is missing"
    return match[1]


@pytest_asyncio.fixture
async def ws_ticket_boundary(monkeypatch: pytest.MonkeyPatch):
    """Share separate cache and revocation stores between production paths."""
    cache = FakeRedis(decode_responses=True)
    revocations = FakeRedis(decode_responses=True)
    user = SimpleNamespace(id=uuid4(), is_active=True, mfa_epoch=0)
    session = SimpleNamespace(
        user_id=user.id,
        jti=str(uuid4()),
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        revoked_at=None,
        mfa_epoch=0,
    )
    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/ws/ticket",
            "headers": [],
            "query_string": b"",
        }
    )
    request.state.active_session = session

    monkeypatch.setattr(
        ticket, "get_revocation_redis_client", AsyncMock(return_value=revocations)
    )
    monkeypatch.setattr(
        "app.deps.cache.get_cache_client", AsyncMock(return_value=cache)
    )

    try:
        yield SimpleNamespace(
            cache=cache,
            revocations=revocations,
            user=user,
            session=session,
            request=request,
        )
    finally:
        await cache.aclose()
        await revocations.aclose()


@pytest.mark.asyncio
async def test_an_issued_ticket_is_stored_where_the_hub_redeems_it(ws_ticket_boundary):
    """The key, value and lifetime ws-hub expects, in the revocation store only."""
    boundary = ws_ticket_boundary
    issued = await ticket.issue_ws_upgrade_ticket(boundary.request, boundary.user)

    assert re.fullmatch(r"[0-9a-f]{64}", issued.ticket)
    key = _hub_constant("handlers.go", "wsTicketKeyPrefix") + issued.ticket
    assert await boundary.revocations.get(key) == (
        f"{boundary.user.id}:{boundary.session.jti}:"
        f"{int(boundary.session.expires_at.timestamp())}"
    )
    assert await boundary.cache.get(key) is None
    assert 0 < await boundary.revocations.ttl(key) <= issued.expires_in


@pytest.mark.asyncio
async def test_a_published_revocation_reaches_what_the_hub_reads(ws_ticket_boundary):
    """The session producer writes the tombstone and the event ws-hub follows."""
    boundary = ws_ticket_boundary
    backend = RedisSessionBackend(
        boundary.cache, revocation_redis_client=boundary.revocations
    )
    channel = _hub_constant("session_revocation.go", "sessionRevocationsChannel")
    tombstone = _hub_constant("handlers.go", "revokedJTIKeyPrefix") + (
        boundary.session.jti
    )
    pubsub = boundary.revocations.pubsub()
    try:
        await pubsub.subscribe(channel)
        subscribed = await pubsub.get_message(timeout=1)
        assert subscribed is not None and subscribed["type"] == "subscribe"
        session_key = f"session:v2:{boundary.session.jti}"
        await boundary.cache.hset(
            session_key,
            mapping={"user_id": str(boundary.session.user_id), "is_active": "1"},
        )
        await boundary.cache.expire(session_key, 3600)
        assert await boundary.cache.exists(session_key) == 1

        await backend.revoke_session(
            boundary.session.jti, expires_at=boundary.session.expires_at
        )

        message = await pubsub.get_message(ignore_subscribe_messages=True, timeout=1)
        assert message is not None
        assert message["channel"] == channel
        assert message["data"] == boundary.session.jti
        assert await boundary.revocations.get(tombstone) == "1"
        assert await boundary.cache.get(tombstone) is None
        assert await boundary.cache.exists(session_key) == 0
        assert await boundary.cache.exists(f"session:{boundary.session.jti}") == 0
    finally:
        await pubsub.aclose()
