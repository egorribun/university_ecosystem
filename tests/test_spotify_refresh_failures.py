"""Preserve Spotify authorization on provider failures, revoke invalid grants."""

from __future__ import annotations

import secrets
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from fastapi import HTTPException

from app.api import spotify
from app.core.circuit_breaker import CircuitBreaker, CircuitBreakerConfig
from app.models import SpotifyIntegration


@pytest.fixture
async def connected_spotify_user(db_session, user_factory):
    user = await user_factory()
    user.spotify.access_token = secrets.token_urlsafe(24)
    user.spotify.refresh_token = secrets.token_urlsafe(24)
    user.spotify.scope = "user-read-currently-playing"
    user.spotify.token_expires_at = datetime.now(UTC) - timedelta(minutes=1)
    user.spotify.is_connected = True
    user.spotify.is_playing = True
    user.spotify.spotify_user_id = f"synthetic-spotify-{user.id}"
    await db_session.commit()
    return user


@pytest.mark.parametrize(
    ("status", "body", "retry_after", "expected_status", "expected_retry"),
    [
        (200, "not JSON", None, 503, None),
        (200, "null", None, 503, None),
        (200, "[]", None, 503, None),
        (200, "{}", None, 503, None),
        (200, '{"access_token":null}', None, 503, None),
        (200, '{"access_token":""}', None, 503, None),
        (200, '{"access_token":"   "}', None, 503, None),
        (200, '{"access_token":123}', None, 503, None),
        (200, '{"access_token":true}', None, 503, None),
        (200, '{"access_token":["synthetic-secret"]}', None, 503, None),
        (429, '{"error":"invalid_grant"}', "10", 429, "10"),
        (429, "upstream busy", None, 429, "5"),
        (429, "upstream busy", "not-a-number", 429, "5"),
        (429, "upstream busy", "inf", 429, "5"),
        (429, "upstream busy", "-2", 429, "1"),
        (500, '{"error":"invalid_grant"}', None, 503, None),
        (502, "<html>Bad gateway</html>", None, 503, None),
        (503, '{"error":"temporarily_unavailable"}', None, 503, None),
        (504, "upstream timeout", None, 503, None),
        (400, '{"error":"invalid_client"}', None, 503, None),
        (401, '{"error":"invalid_client"}', None, 503, None),
        (400, "{}", None, 503, None),
        (400, "null", None, 503, None),
        (400, "[]", None, 503, None),
        (400, "not JSON", None, 503, None),
        (403, '{"error":"invalid_grant"}', None, 503, None),
    ],
)
async def test_refresh_failure_preserves_persisted_tokens_and_allows_recovery(
    db_session,
    connected_spotify_user,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    status: int,
    body: str,
    retry_after: str | None,
    expected_status: int,
    expected_retry: str | None,
) -> None:
    user = connected_spotify_user
    old_access = user.spotify.access_token
    old_refresh = user.spotify.refresh_token
    old_expiry = user.spotify.token_expires_at
    new_access = secrets.token_urlsafe(24)
    calls = 0

    def provider(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        assert request.method == "POST"
        assert request.url == "https://accounts.spotify.com/api/token"
        from urllib.parse import parse_qs

        assert parse_qs(request.content.decode())["refresh_token"] == [old_refresh]
        calls += 1
        if calls == 1:
            headers = {"Retry-After": retry_after} if retry_after is not None else {}
            return httpx.Response(status, text=body, headers=headers)
        return httpx.Response(
            200,
            json={
                "access_token": new_access,
                "token_type": "Bearer",
                "expires_in": 3600,
                "scope": "user-read-currently-playing",
            },
        )

    monkeypatch.setattr(
        spotify,
        "_spotify_circuit_breaker",
        CircuitBreaker("synthetic-refresh", config=CircuitBreakerConfig()),
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as client:
        monkeypatch.setattr(spotify, "_spotify_http_client", client)
        with pytest.raises(HTTPException) as caught:
            await spotify._ensure_access_token(db_session, user)
        assert caught.value.status_code == expected_status
        assert (caught.value.headers or {}).get("Retry-After") == expected_retry
        assert user.spotify.access_token == old_access
        assert user.spotify.refresh_token == old_refresh
        assert user.spotify.is_connected is True
        assert user.spotify.is_playing is True
        assert user.spotify.scope == "user-read-currently-playing"
        assert user.spotify.token_expires_at == old_expiry
        for secret in (old_access, old_refresh, "synthetic-secret"):
            assert secret not in str(caught.value.detail)
            assert secret not in caplog.text

        persisted = await db_session.get(
            SpotifyIntegration, user.id, populate_existing=True
        )
        assert persisted.access_token == old_access
        assert persisted.refresh_token == old_refresh
        assert persisted.is_connected is True

        assert await spotify._ensure_access_token(db_session, user) == new_access
        await db_session.refresh(persisted)
        assert persisted.access_token == new_access
        assert persisted.refresh_token == old_refresh
        assert persisted.is_connected is True
        assert calls == 2


@pytest.mark.parametrize("status", [400, 401])
async def test_invalid_grant_discards_persisted_tokens_and_requires_reauthorization(
    db_session,
    connected_spotify_user,
    monkeypatch: pytest.MonkeyPatch,
    status: int,
) -> None:
    user = connected_spotify_user

    def provider(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            status,
            json={
                "error": "invalid_grant",
                "error_description": "Refresh token expired",
            },
        )

    monkeypatch.setattr(
        spotify,
        "_spotify_circuit_breaker",
        CircuitBreaker("synthetic-invalid-grant", config=CircuitBreakerConfig()),
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(provider)) as client:
        monkeypatch.setattr(spotify, "_spotify_http_client", client)
        with pytest.raises(HTTPException) as caught:
            await spotify._ensure_access_token(db_session, user)
    assert caught.value.status_code == 401
    persisted = await db_session.get(
        SpotifyIntegration, user.id, populate_existing=True
    )
    assert persisted.access_token is None
    assert persisted.refresh_token is None
    assert persisted.scope is None
    assert persisted.token_expires_at is None
    assert persisted.is_connected is False
    assert persisted.is_playing is False


async def test_contended_refresh_waiter_reuses_tokens_committed_by_lock_holder(
    connected_spotify_user,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A request queued on the refresh lock must not refresh a rotated token again."""
    import asyncio
    from urllib.parse import parse_qs

    from sqlalchemy import select
    from sqlalchemy.ext.asyncio import async_sessionmaker
    from sqlalchemy.orm import joinedload

    from app.core import database
    from app.models import User

    user_id = connected_spotify_user.id
    old_refresh = connected_spotify_user.spotify.refresh_token
    new_access = secrets.token_urlsafe(24)
    rotated_refresh = secrets.token_urlsafe(24)
    holder_refreshing = asyncio.Event()
    release_holder = asyncio.Event()
    posted_refresh_tokens: list[str] = []

    async def provider(request: httpx.Request) -> httpx.Response:
        posted_refresh_tokens.extend(
            parse_qs(request.content.decode())["refresh_token"]
        )
        holder_refreshing.set()
        await release_holder.wait()
        return httpx.Response(
            200,
            json={
                "access_token": new_access,
                "refresh_token": rotated_refresh,
                "token_type": "Bearer",
                "expires_in": 3600,
                "scope": "user-read-currently-playing",
            },
        )

    monkeypatch.setattr(
        spotify,
        "_spotify_circuit_breaker",
        CircuitBreaker("synthetic-contended-refresh", config=CircuitBreakerConfig()),
    )
    session_factory = async_sessionmaker(database.engine, expire_on_commit=False)

    async def load_user(session):
        return await session.scalar(
            select(User).options(joinedload(User.spotify)).where(User.id == user_id)
        )

    async with (
        httpx.AsyncClient(transport=httpx.MockTransport(provider)) as client,
        session_factory() as holder_db,
        session_factory() as waiter_db,
    ):
        monkeypatch.setattr(spotify, "_spotify_http_client", client)
        holder_user = await load_user(holder_db)
        waiter_user = await load_user(waiter_db)
        holder = asyncio.create_task(
            spotify._ensure_access_token(holder_db, holder_user)
        )
        await asyncio.wait_for(holder_refreshing.wait(), timeout=5)
        # The waiter loaded the old expired tokens before the holder commits.
        waiter = asyncio.create_task(
            spotify._ensure_access_token(waiter_db, waiter_user)
        )
        for _ in range(5):
            await asyncio.sleep(0)
        assert not waiter.done()
        release_holder.set()

        assert await asyncio.wait_for(holder, timeout=5) == new_access
        assert await asyncio.wait_for(waiter, timeout=5) == new_access

    assert posted_refresh_tokens == [old_refresh]
    assert waiter_user.spotify.refresh_token == rotated_refresh
    assert waiter_user.spotify.is_connected is True
