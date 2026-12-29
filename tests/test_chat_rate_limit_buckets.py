"""The global chat limiter keeps typing pings out of the message-send budget."""

from __future__ import annotations

import secrets
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx
import pytest
from fastapi import FastAPI, status

from app.api.internal import router as internal_router
from app.core.config import settings
from app.core.middleware.setup import (
    _configure_internal_access_middleware,
    _configure_rate_limiting,
)
from app.core.ratelimit import RateLimitMiddleware, clear_memory_state
from app.core.ratelimit.models import EndpointRateLimit
from app.core.ratelimit.utils import parse_rate_limit

_CHAT_ID = uuid.UUID("00000000-0000-4000-8000-0000000000c1")
_TYPING = f"/api/v1/chats/{_CHAT_ID}/typing"
_MESSAGES = f"/api/v1/chats/{_CHAT_ID}/messages"
_CHAT_BUDGET = 120
_TYPING_BUDGET = 180
_ROOM_JOIN_CALLBACK = "/api/v1/chat/check-participant"
_PRESENCE_CALLBACK = "/api/v1/chat/presence-changes"


@pytest.fixture(autouse=True)
def isolated_chat_limits(monkeypatch: pytest.MonkeyPatch):
    clear_memory_state()
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(settings, "rate_limit_chat", f"{_CHAT_BUDGET}/minute")
    monkeypatch.setattr(settings, "rate_limit_chat_typing", f"{_TYPING_BUDGET}/minute")
    yield
    clear_memory_state()


def _app() -> FastAPI:
    app = FastAPI()
    _configure_rate_limiting(app, settings)

    @app.post("/api/v1/chats/{chat_id}/typing")
    async def typing(chat_id: uuid.UUID) -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/api/v1/chats/{chat_id}/messages")
    async def send(chat_id: uuid.UUID) -> dict[str, str]:
        return {"status": "sent"}

    @app.get("/api/v1/chats/{chat_id}/messages")
    async def history(chat_id: uuid.UUID) -> dict[str, str]:
        return {"status": "history"}

    @app.get("/api/v1/chats")
    async def chats() -> dict[str, str]:
        return {"status": "chats"}

    return app


@asynccontextmanager
async def _client() -> AsyncIterator[httpx.AsyncClient]:
    transport = httpx.ASGITransport(app=_app(), client=("203.0.113.40", 5000))
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        yield client


@pytest.mark.asyncio
async def test_typing_pings_never_starve_message_sends() -> None:
    """The SPA pings every 500 ms: 120 pings a minute is the whole chat budget."""
    async with _client() as client:
        for _ in range(_CHAT_BUDGET + 30):
            assert (await client.post(_TYPING)).status_code == status.HTTP_200_OK

        sent = await client.post(_MESSAGES)

    assert sent.status_code == status.HTTP_200_OK


@pytest.mark.asyncio
async def test_message_traffic_never_starves_typing_pings() -> None:
    async with _client() as client:
        for _ in range(_CHAT_BUDGET):
            assert (await client.post(_MESSAGES)).status_code == status.HTTP_200_OK
        assert (await client.post(_MESSAGES)).status_code == (
            status.HTTP_429_TOO_MANY_REQUESTS
        )

        typing = await client.post(_TYPING)

    assert typing.status_code == status.HTTP_200_OK


@pytest.mark.asyncio
async def test_typing_pings_keep_their_own_ceiling() -> None:
    async with _client() as client:
        for _ in range(_TYPING_BUDGET):
            assert (await client.post(_TYPING)).status_code == status.HTTP_200_OK
        blocked = await client.post(_TYPING)
        other_chat = await client.post(f"/api/v1/chats/{uuid.uuid4()}/typing")

    assert blocked.status_code == status.HTTP_429_TOO_MANY_REQUESTS
    assert blocked.headers["Retry-After"]
    # The ceiling is per user across chats, like every other global bucket.
    assert other_chat.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
async def test_other_chat_routes_still_share_the_chat_budget() -> None:
    async with _client() as client:
        for _ in range(_CHAT_BUDGET - 1):
            assert (await client.get(_MESSAGES)).status_code == status.HTTP_200_OK
        assert (await client.get("/api/v1/chats")).status_code == status.HTTP_200_OK
        blocked = await client.post(_MESSAGES)

    assert blocked.status_code == status.HTTP_429_TOO_MANY_REQUESTS


def test_typing_route_keeps_its_own_budget_setting() -> None:
    assert parse_rate_limit(settings.rate_limit_chat_typing, fallback=(0, 0)) == (
        _TYPING_BUDGET,
        60,
    )


async def _unused_asgi_app(scope, receive, send) -> None:
    raise AssertionError("path matching must not reach the application")


def test_endpoint_limit_suffix_scopes_a_bucket_to_matching_paths() -> None:
    middleware = RateLimitMiddleware(
        _unused_asgi_app,
        storage_backend="memory",
        endpoint_limits=(
            EndpointRateLimit("/api/v1/chats/", 7, 30, "/typing"),
            EndpointRateLimit("/api/v1/chat", 3, 60),
        ),
    )

    typing_limit = middleware._get_limits_for_path(_TYPING)
    messages_limit = middleware._get_limits_for_path(_MESSAGES)
    nested = middleware._get_limits_for_path(f"{_TYPING}/extra")

    assert typing_limit[:2] == (7, 30)
    assert messages_limit[:2] == (3, 60)
    assert nested[:2] == (3, 60)
    assert typing_limit[2] != messages_limit[2]


@pytest.fixture
def hub_token(monkeypatch: pytest.MonkeyPatch) -> str:
    token = secrets.token_urlsafe(32)
    monkeypatch.setattr(settings, "internal_auth_token", token)
    return token


def _callback_app() -> FastAPI:
    """The hub's callbacks behind the real access check and limiter."""
    app = FastAPI()
    _configure_internal_access_middleware(app, settings)
    _configure_rate_limiting(app, settings)

    @app.get(_ROOM_JOIN_CALLBACK)
    async def check_participant() -> dict[str, bool]:
        return {"participant": True}

    @app.post("/api/v1/chats/{chat_id}/messages")
    async def send(chat_id: uuid.UUID) -> dict[str, str]:
        return {"status": "sent"}

    @app.post(_PRESENCE_CALLBACK)
    async def presence_changes() -> dict[str, bool]:
        return {"accepted": True}

    return app


@asynccontextmanager
async def _callback_client() -> AsyncIterator[httpx.AsyncClient]:
    transport = httpx.ASGITransport(app=_callback_app(), client=("203.0.113.41", 5000))
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        yield client


def test_the_hub_calls_the_mounted_room_join_callback() -> None:
    assert internal_router.url_path_for("check_participant") == _ROOM_JOIN_CALLBACK
    assert internal_router.url_path_for("presence_changes") == _PRESENCE_CALLBACK


@pytest.mark.asyncio
async def test_presence_reports_of_the_hub_are_not_limited(hub_token: str) -> None:
    """After a restart every replica reports everybody from its one address."""
    headers = {settings.internal_auth_header: hub_token}

    async with _callback_client() as client:
        for _ in range(_CHAT_BUDGET + 30):
            reported = await client.post(_PRESENCE_CALLBACK, headers=headers)
            assert reported.status_code == status.HTTP_200_OK
        refused = await client.post(_PRESENCE_CALLBACK)

    assert refused.status_code == status.HTTP_403_FORBIDDEN


@pytest.mark.asyncio
async def test_room_join_lookups_of_the_hub_do_not_spend_a_client_budget(
    hub_token: str,
) -> None:
    """Every user of a replica reaches the backend from the hub's one address."""
    headers = {settings.internal_auth_header: hub_token}

    async with _callback_client() as client:
        for _ in range(_CHAT_BUDGET + 30):
            looked_up = await client.get(_ROOM_JOIN_CALLBACK, headers=headers)
            assert looked_up.status_code == status.HTTP_200_OK
        for _ in range(_CHAT_BUDGET):
            sent = await client.post(_MESSAGES)
            assert sent.status_code == status.HTTP_200_OK
        over_budget = await client.post(_MESSAGES)

    assert over_budget.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
@pytest.mark.parametrize("presents_a_token", [True, False])
async def test_lookups_without_the_token_stay_limited(
    hub_token: str, presents_a_token: bool
) -> None:
    headers = (
        {settings.internal_auth_header: secrets.token_urlsafe(32)}
        if presents_a_token
        else {}
    )

    async with _callback_client() as client:
        for _ in range(_CHAT_BUDGET):
            refused = await client.get(_ROOM_JOIN_CALLBACK, headers=headers)
            assert refused.status_code == status.HTTP_401_UNAUTHORIZED
        limited = await client.get(_ROOM_JOIN_CALLBACK, headers=headers)
        # A spent budget answers the right token like a wrong one; otherwise
        # guessing could continue until one answer differed.
        right = await client.get(
            _ROOM_JOIN_CALLBACK,
            headers={settings.internal_auth_header: hub_token},
        )

    assert limited.status_code == status.HTTP_429_TOO_MANY_REQUESTS
    assert right.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
async def test_the_token_exempts_no_other_route(hub_token: str) -> None:
    headers = {settings.internal_auth_header: hub_token}

    async with _callback_client() as client:
        for _ in range(_CHAT_BUDGET):
            sent = await client.post(_MESSAGES, headers=headers)
            assert sent.status_code == status.HTTP_200_OK
        over_budget = await client.post(_MESSAGES, headers=headers)

    assert over_budget.status_code == status.HTTP_429_TOO_MANY_REQUESTS
