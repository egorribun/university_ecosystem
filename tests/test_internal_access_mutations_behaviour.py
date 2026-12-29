"""Behaviour checks for internal callback refusals and token validation."""

from __future__ import annotations

import json
from unittest.mock import AsyncMock

import pytest
from starlette.types import Message, Scope

from app.core.internal_access import (
    InternalAccessMiddleware,
    has_valid_internal_token,
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "presented",
    [[], [(b"x-internal-token", b"wrong")]],
    ids=["missing-token", "wrong-token"],
)
@pytest.mark.parametrize(
    "path",
    ["/api/v1/chat/presence-changes", "/api/v1/chat/presence-changes/"],
)
async def test_refused_presence_callback_returns_403_without_www_authenticate_header(
    path: str,
    presented: list[tuple[bytes, bytes]],
) -> None:
    app = AsyncMock()
    middleware = InternalAccessMiddleware(
        app,
        header_name="X-Internal-Token",
        header_token="secret",
        internal_prefixes=["/api/v1/chat/presence-changes"],
    )
    sent: list[Message] = []

    async def receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: Message) -> None:
        sent.append(message)

    scope: Scope = {
        "type": "http",
        "path": path,
        "headers": presented,
        "client": ("10.0.0.7", 4242),
        "method": "POST",
    }
    await middleware(scope, receive, send)

    app.assert_not_awaited()
    assert sent[0]["status"] == 403
    assert all(name.lower() != b"www-authenticate" for name, _ in sent[0]["headers"])
    assert json.loads(sent[1]["body"]) == {"detail": "Internal API access denied"}


def test_has_valid_internal_token_requires_both_header_name_and_token() -> None:
    headers = {b"x-internal-token": b"secret"}

    assert has_valid_internal_token(headers, None, "secret") is False
    assert has_valid_internal_token(headers, "", "secret") is False
    assert has_valid_internal_token(headers, "X-Internal-Token", "") is False
