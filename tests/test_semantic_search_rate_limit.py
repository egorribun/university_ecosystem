"""Route rate-limit contracts for news and events semantic search."""

from __future__ import annotations

from types import ModuleType

import pytest
from fastapi import HTTPException, status
from starlette.requests import Request

import app.api.events as events_api
import app.api.news as news_api
from app.core.config import settings
from app.core.ratelimit.strategies import memory
from app.core.ratelimit.utils import parse_rate_limit


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("module", "route_path", "request_path", "client_ip"),
    [
        (
            news_api,
            "/news/search/semantic",
            "/api/v1/news/search/semantic",
            "198.51.100.41",
        ),
        (
            events_api,
            "/events/search/semantic",
            "/api/v1/events/search/semantic",
            "198.51.100.42",
        ),
    ],
)
async def test_semantic_search_routes_use_dedicated_budget(
    monkeypatch: pytest.MonkeyPatch,
    module: ModuleType,
    route_path: str,
    request_path: str,
    client_ip: str,
) -> None:
    router = module.router
    route = next(
        candidate
        for candidate in router.routes
        if getattr(candidate, "path", None) == route_path
        and "GET" in getattr(candidate, "methods", ())
    )
    dependency = route.dependant.dependencies[0].call

    assert settings.rate_limit_semantic_search == "30/minute"
    limit, window = parse_rate_limit(
        settings.rate_limit_semantic_search, fallback=(0, 0)
    )
    assert (limit, window) == (30, 60)

    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setitem(settings.__dict__, "rate_limit_sensitive_value", "5/minute")
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(memory, "_memory_windows", {})

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": request_path,
            "headers": [],
            "query_string": b"",
            "scheme": "http",
            "server": ("testserver", 80),
            "client": (client_ip, 8080),
            "root_path": "",
        }
    )

    for _ in range(limit):
        assert await dependency(request) is None

    with pytest.raises(HTTPException) as blocked:
        await dependency(request)

    assert blocked.value.status_code == status.HTTP_429_TOO_MANY_REQUESTS
    retry_after = blocked.value.headers["Retry-After"]
    assert retry_after.isdigit()
    assert 0 < int(retry_after) <= 60
