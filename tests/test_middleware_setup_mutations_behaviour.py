"""Behaviour checks for trailing-slash hub callbacks in middleware setup."""

from __future__ import annotations

import secrets
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager

import httpx
import pytest
from fastapi import FastAPI, status

from app.core.config import settings
from app.core.middleware.setup import (
    _configure_internal_access_middleware,
    _configure_rate_limiting,
)
from app.core.ratelimit import clear_memory_state

_CHAT_LIMIT = 3
_ROOM_JOIN_CALLBACK = "/api/v1/chat/check-participant/"
_PRESENCE_CALLBACK = "/api/v1/chat/presence-changes/"


@pytest.fixture(autouse=True)
def isolated_memory_rate_limits(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    clear_memory_state()
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(settings, "rate_limit_chat", f"{_CHAT_LIMIT}/minute")
    yield
    clear_memory_state()


@pytest.fixture
def hub_token(monkeypatch: pytest.MonkeyPatch) -> str:
    token = secrets.token_urlsafe(32)
    monkeypatch.setattr(settings, "internal_auth_token", token)
    return token


def _callback_app() -> FastAPI:
    app = FastAPI()
    _configure_internal_access_middleware(app, settings)
    _configure_rate_limiting(app, settings)

    @app.get(_ROOM_JOIN_CALLBACK)
    async def check_participant() -> dict[str, bool]:
        return {"participant": True}

    @app.post(_PRESENCE_CALLBACK)
    async def presence_changes() -> dict[str, bool]:
        return {"accepted": True}

    return app


@asynccontextmanager
async def _callback_client() -> AsyncIterator[httpx.AsyncClient]:
    transport = httpx.ASGITransport(app=_callback_app(), client=("203.0.113.42", 5000))
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        yield client


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "method", "expected_refusal"),
    [
        (_ROOM_JOIN_CALLBACK, "GET", status.HTTP_401_UNAUTHORIZED),
        (_PRESENCE_CALLBACK, "POST", status.HTTP_403_FORBIDDEN),
    ],
)
async def test_hub_callbacks_with_trailing_slash_stay_uncounted_with_valid_token(
    hub_token: str,
    path: str,
    method: str,
    expected_refusal: int,
) -> None:
    headers = {settings.internal_auth_header: hub_token}

    async with _callback_client() as client:
        for _ in range(6):
            allowed = await client.request(method, path, headers=headers)
            assert allowed.status_code == status.HTTP_200_OK

        for _ in range(_CHAT_LIMIT):
            refused = await client.request(method, path)
            assert refused.status_code == expected_refusal

        limited = await client.request(method, path)

    assert limited.status_code == status.HTTP_429_TOO_MANY_REQUESTS
