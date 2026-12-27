"""WebSocket rate limiter and connection manager units."""

from __future__ import annotations

import asyncio

import pytest

# ---------------------------------------------------------------------------
# app/api/ws/connection_manager.py — WebSocketRateLimiter
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ws_rate_limiter_allows_under_capacity() -> None:
    from app.api.ws.connection_manager import WebSocketRateLimiter

    limiter = WebSocketRateLimiter(rate=10.0, capacity=5.0)
    # Should allow up to capacity requests
    assert limiter.consume() is True


@pytest.mark.asyncio
async def test_ws_rate_limiter_blocks_when_empty() -> None:
    from app.api.ws.connection_manager import WebSocketRateLimiter

    limiter = WebSocketRateLimiter(rate=0.001, capacity=1.0)
    # Consume the one token
    limiter.consume()
    # Next consume should be blocked (rate refill is ~0)
    result = limiter.consume()
    assert result is False


@pytest.mark.asyncio
async def test_ws_rate_limiter_refills_over_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.ws.connection_manager import WebSocketRateLimiter

    class _FakeLoop:
        def __init__(self, now: float) -> None:
            self.now = now

        def time(self) -> float:
            return self.now

    fake_loop = _FakeLoop(100.0)
    monkeypatch.setattr(
        "app.api.ws.connection_manager.asyncio.get_running_loop",
        lambda: fake_loop,
    )

    limiter = WebSocketRateLimiter(rate=100.0, capacity=1.0)
    assert limiter.consume() is True
    fake_loop.now = 100.005
    assert limiter.consume() is False
    fake_loop.now = 100.01
    assert limiter.consume() is True
    assert limiter.consume() is False


@pytest.mark.asyncio
async def test_ws_rate_limiter_first_call_initializes() -> None:
    """First call with last_update=0 should initialize the timer."""
    from app.api.ws.connection_manager import WebSocketRateLimiter

    limiter = WebSocketRateLimiter(rate=5.0, capacity=5.0)
    assert limiter.last_update == 0.0
    result = limiter.consume()
    assert result is True
    assert limiter.last_update > 0.0


@pytest.mark.asyncio
async def test_broadcast_semaphore_limit() -> None:
    """Verify per-room and presence broadcast semaphore limits in ConnectionManager module."""
    from app.api.ws.connection_manager import (
        _MAX_CONCURRENT_SENDS_PER_ROOM,
        _get_presence_semaphore,
        _get_room_semaphore,
    )

    assert _MAX_CONCURRENT_SENDS_PER_ROOM == 5
    room_sem = await _get_room_semaphore("test-room-limit")
    assert isinstance(room_sem, asyncio.Semaphore)
    assert room_sem._value == 5
    presence_sem = _get_presence_semaphore()
    assert isinstance(presence_sem, asyncio.Semaphore)
    assert presence_sem._value == 20


def test_connection_manager_max_per_user() -> None:
    from app.api.ws.connection_manager import ConnectionManager

    assert ConnectionManager.MAX_CONNECTIONS_PER_USER == 5


def test_connection_manager_initial_state() -> None:
    from app.api.ws.connection_manager import ConnectionManager

    mgr = ConnectionManager()
    assert mgr.active_connections == {}
    assert mgr.connection_users == {}
    assert mgr.rate_limiters == {}
