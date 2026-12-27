"""Behavioural tests for application-level rate limit exception handlers."""

from __future__ import annotations

import json

import pytest
from fastapi import HTTPException
from starlette.requests import Request
from starlette.types import Message, Scope

from app.core.ratelimit.exceptions import (
    RateLimitExceeded,
    RateLimitStorageUnavailable,
)
from app.core.ratelimit.models import RateLimitInfo
from app.main import (
    _rate_limit_exceeded_handler,
    _rate_limit_storage_unavailable_handler,
)


def _make_request(*, accept_language: str = "en") -> Request:
    scope: Scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "https",
        "path": "/api/v1/news",
        "raw_path": b"/api/v1/news",
        "query_string": b"",
        "headers": [(b"accept-language", accept_language.encode("ascii"))],
        "server": ("app.example.test", 443),
        "client": ("198.51.100.5", 45000),
    }

    async def _receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request(scope, _receive)


@pytest.mark.asyncio
async def test_rate_limit_storage_unavailable_returns_503_with_retry_after() -> None:
    response = await _rate_limit_storage_unavailable_handler(
        _make_request(), RateLimitStorageUnavailable("storage offline")
    )

    assert response.status_code == 503
    assert json.loads(response.body) == {
        "detail": "Rate limit service temporarily unavailable"
    }
    assert response.headers["retry-after"] == "5"


@pytest.mark.asyncio
async def test_rate_limit_exceeded_localizes_detail_and_sets_retry_after() -> None:
    info_ru = RateLimitInfo(allowed=False, remaining=0, retry_after=42)
    response_ru = await _rate_limit_exceeded_handler(
        _make_request(accept_language="ru"), RateLimitExceeded(info_ru)
    )
    assert response_ru.status_code == 429
    assert json.loads(response_ru.body) == {"detail": "Слишком много запросов"}
    assert response_ru.headers["retry-after"] == "42"

    info_zero = RateLimitInfo(allowed=False, remaining=0, retry_after=0)
    response_zero = await _rate_limit_exceeded_handler(
        _make_request(accept_language="en"), RateLimitExceeded(info_zero)
    )
    assert response_zero.status_code == 429
    assert json.loads(response_zero.body) == {"detail": "Too many requests"}
    assert "retry-after" not in response_zero.headers

    info_negative = RateLimitInfo(allowed=False, remaining=0, retry_after=-5)
    response_negative = await _rate_limit_exceeded_handler(
        _make_request(accept_language="en"), RateLimitExceeded(info_negative)
    )
    assert response_negative.status_code == 429
    assert json.loads(response_negative.body) == {"detail": "Too many requests"}
    assert "retry-after" not in response_negative.headers


@pytest.mark.asyncio
async def test_rate_limit_exceeded_delegates_http_exception_and_reraises_other() -> (
    None
):
    http_response = await _rate_limit_exceeded_handler(
        _make_request(), HTTPException(status_code=403, detail="forbidden")
    )
    assert http_response.status_code == 403

    with pytest.raises(ValueError, match="unexpected"):
        await _rate_limit_exceeded_handler(_make_request(), ValueError("unexpected"))
