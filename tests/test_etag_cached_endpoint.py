"""Regression tests for cache key stability in cached_endpoint."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi import Request, Response

from app.api.deps import etag as etag_module
from app.deps.cache import CacheEntry, MemoryCache


class _StubVersionResolver:
    def __init__(self, version: str = "1") -> None:
        self._version = version

    async def get_version(self, _cache: Any) -> str:
        return self._version


class _RecordingCache:
    enabled = True

    def __init__(self) -> None:
        self._backend = MemoryCache()
        self.get_keys: list[str] = []
        self.set_keys: list[str] = []

    async def get(self, key: str) -> CacheEntry | None:
        self.get_keys.append(key)
        return await self._backend.get(key)

    async def set(self, key: str, payload: Any, ttl: int | None = None) -> CacheEntry:
        self.set_keys.append(key)
        return await self._backend.set(key, payload, ttl=ttl)


def _build_request(*, if_none_match: str | None = None) -> Request:
    headers: list[tuple[bytes, bytes]] = [(b"accept-language", b"en")]
    if if_none_match is not None:
        headers.append((b"if-none-match", if_none_match.encode("latin-1")))
    scope: dict[str, Any] = {
        "type": "http",
        "method": "GET",
        "path": "/items",
        "raw_path": b"/items",
        "headers": headers,
        "query_string": b"",
    }
    return Request(scope)


@pytest.mark.asyncio
async def test_cached_endpoint_excludes_service_instance_from_cache_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache = _RecordingCache()
    monkeypatch.setattr(etag_module, "get_cache", lambda: cache)
    calls = 0

    @etag_module.cached_endpoint(
        version_resolver=_StubVersionResolver("1"),
        cache_prefix="ue:test:service-key",
        cache_control="public, max-age=60",
    )
    async def endpoint(
        request: Request,
        response: Response,
        service: object,
        limit: int = 20,
        if_none_match: str | None = None,
    ) -> dict[str, int]:
        nonlocal calls
        calls += 1
        return {"limit": limit, "calls": calls}

    first = await endpoint(
        request=_build_request(),
        response=Response(),
        service=object(),
        limit=20,
    )
    assert first.status_code == 200
    assert calls == 1
    first_etag = first.headers["ETag"]

    second_response = Response()
    second = await endpoint(
        request=_build_request(),
        response=second_response,
        service=object(),
        limit=20,
    )
    assert second == {"limit": 20, "calls": 1}
    assert second_response.headers["ETag"] == first_etag
    assert calls == 1
    assert len(cache.get_keys) == 2
    assert cache.get_keys[0] == cache.get_keys[1]
    assert len(cache.set_keys) == 1

    not_modified = await endpoint(
        request=_build_request(if_none_match=first_etag),
        response=Response(),
        service=object(),
        limit=20,
        if_none_match=first_etag,
    )
    assert not_modified.status_code == 304
    assert not_modified.headers["ETag"] == first_etag
    assert calls == 1
    assert cache.get_keys[2] == cache.get_keys[0]

    different_limit = await endpoint(
        request=_build_request(),
        response=Response(),
        service=object(),
        limit=10,
    )
    assert different_limit.status_code == 200
    assert calls == 2
    assert len(cache.set_keys) == 2
    assert cache.set_keys[1] != cache.set_keys[0]
