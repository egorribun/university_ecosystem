"""Deterministic unit coverage for ratelimit utility and middleware edges."""

from __future__ import annotations

import ipaddress
import json
from collections.abc import Iterator
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from prometheus_client import REGISTRY
from starlette.datastructures import Headers
from starlette.requests import Request

from app.core.config import settings
from app.core.localization import translate
from app.core.ratelimit import middleware as middleware_module
from app.core.ratelimit import utils as ratelimit_utils
from app.core.ratelimit.middleware import RateLimitMiddleware
from app.core.ratelimit.models import EndpointRateLimit, RateLimitInfo
from app.core.ratelimit.utils import (
    _normalize_ip_obj,
    _parse_trusted_proxies,
    extract_user_id_for_ratelimit,
    parse_rate_limit,
    resolve_client_ip,
)
from tests.helpers.log_events import captured_log_events


def _proxy_request(
    host: str | None,
    headers: dict[str, str] | None = None,
) -> SimpleNamespace:
    client = SimpleNamespace(host=host) if host is not None else None
    return SimpleNamespace(client=client, headers=Headers(headers or {}))


def _http_scope(
    *,
    path: str = "/limited",
    method: str = "GET",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> dict[str, object]:
    return {
        "type": "http",
        "method": method,
        "path": path,
        "headers": headers or [],
        "query_string": b"",
        "client": ("127.0.0.1", 5000),
        "scheme": "http",
        "server": ("testserver", 80),
        "http_version": "1.1",
    }


def test_ratelimit_utils_parse_and_proxy_type_edges():
    assert parse_rate_limit(None, fallback=(10, 60)) == (10, 60)
    assert _normalize_ip_obj(None) is None

    networks = _parse_trusted_proxies(
        [
            ipaddress.ip_network("10.0.0.0/8"),
            ipaddress.ip_address("192.0.2.1"),
            "198.51.100.0/24",
            "",
        ]
    )
    assert networks == [
        ipaddress.ip_network("10.0.0.0/8"),
        ipaddress.ip_network("192.0.2.1/32"),
        ipaddress.ip_network("198.51.100.0/24"),
    ]


def test_ratelimit_utils_proxy_parse_fallback_and_invalid_item():
    fallback_network = ipaddress.ip_network("192.0.2.9/32")
    with (
        patch.object(
            ratelimit_utils.ipaddress,
            "ip_network",
            side_effect=[ValueError("not a network"), fallback_network],
        ),
        patch.object(
            ratelimit_utils.ipaddress,
            "ip_address",
            return_value=ipaddress.ip_address("192.0.2.9"),
        ),
    ):
        assert _parse_trusted_proxies(["proxy-address"]) == [fallback_network]

    with (
        patch.object(
            ratelimit_utils.ipaddress,
            "ip_network",
            side_effect=ValueError("not a network"),
        ),
        patch.object(
            ratelimit_utils.ipaddress,
            "ip_address",
            side_effect=ValueError("not an address"),
        ),
    ):
        assert _parse_trusted_proxies(["invalid-proxy"]) == []


def test_resolve_client_ip_covers_forwarded_proxy_boundaries(monkeypatch):
    monkeypatch.setattr(settings, "trusted_proxies_list", ["127.0.0.0/8"])

    request = _proxy_request(
        "127.0.0.1",
        {"X-Forwarded-For": "invalid, 192.0.2.10, 127.0.0.2"},
    )
    assert resolve_client_ip(request) == "192.0.2.10"

    all_trusted = _proxy_request(
        "127.0.0.1",
        {"X-Forwarded-For": "127.0.0.2, 127.0.0.3"},
    )
    assert resolve_client_ip(all_trusted) == "127.0.0.2"

    forwarded = _proxy_request(
        "127.0.0.1",
        {"Forwarded": "for=invalid;proto=https, for=127.0.0.4"},
    )
    assert resolve_client_ip(forwarded) == "127.0.0.4"

    no_valid_forwarded = _proxy_request(
        "127.0.0.1",
        {"Forwarded": "for=invalid;proto=https"},
    )
    assert resolve_client_ip(no_valid_forwarded) == "127.0.0.1"


def test_extract_user_id_without_authentication_returns_none():
    request = SimpleNamespace(headers=Headers({}), cookies={})
    assert extract_user_id_for_ratelimit(request) is None


@pytest.mark.asyncio
async def test_middleware_head_static_path_returns_empty_success():
    app = AsyncMock()
    middleware = RateLimitMiddleware(app, storage_backend="memory")
    sent: list[dict[str, object]] = []
    send = AsyncMock(side_effect=sent.append)

    await middleware(
        _http_scope(path="/static/app.js", method="HEAD"),
        AsyncMock(),
        send,
    )

    assert sent[0]["status"] == 200
    app.assert_not_awaited()


@pytest.mark.asyncio
async def test_middleware_head_dynamic_path_remains_rate_limited():
    """HEAD must bypass only public static assets, never dynamic endpoints."""
    app = AsyncMock()
    middleware = RateLimitMiddleware(app, storage_backend="memory")
    middleware._check_limit = AsyncMock(
        return_value=RateLimitInfo(allowed=True, remaining=119, retry_after=0)
    )

    await middleware(
        _http_scope(path="/api/v1/news", method="HEAD"),
        AsyncMock(),
        AsyncMock(),
    )

    middleware._check_limit.assert_awaited_once()
    app.assert_awaited_once()


@pytest.mark.asyncio
async def test_middleware_redis_failure_uses_stricter_memory_fallback(monkeypatch):
    app = AsyncMock()
    middleware = RateLimitMiddleware(
        app,
        storage_backend="redis",
        redis_url="redis://test",
        limit=4,
        window_seconds=60,
    )
    middleware._check_limit = AsyncMock(side_effect=RuntimeError("redis offline"))
    fallback_info = RateLimitInfo(allowed=False, remaining=0, retry_after=7)
    fallback_check = AsyncMock(return_value=fallback_info)
    monkeypatch.setattr(
        "app.core.ratelimit.middleware.MemorySlidingWindowStrategy.check",
        fallback_check,
    )
    sent: list[dict[str, object]] = []
    send = AsyncMock(side_effect=sent.append)

    await middleware(_http_scope(), AsyncMock(), send)

    fallback_check.assert_awaited_once()
    assert fallback_check.await_args.args[1:] == (2, 60)
    assert sent[0]["status"] == 429
    headers = sent[0]["headers"]
    assert all(name == name.lower() for name, _value in headers)
    assert dict(headers)[b"x-ratelimit-limit"] == b"4"


@pytest.mark.asyncio
async def test_middleware_redis_failure_fallback_can_allow_request(monkeypatch):
    app = AsyncMock()
    middleware = RateLimitMiddleware(
        app,
        storage_backend="redis",
        redis_url="redis://test",
        limit=4,
        window_seconds=60,
    )
    middleware._check_limit = AsyncMock(side_effect=RuntimeError("redis offline"))
    fallback_check = AsyncMock(
        return_value=RateLimitInfo(allowed=True, remaining=1, retry_after=0)
    )
    monkeypatch.setattr(
        "app.core.ratelimit.middleware.MemorySlidingWindowStrategy.check",
        fallback_check,
    )

    await middleware(_http_scope(), AsyncMock(), AsyncMock())

    fallback_check.assert_awaited_once()
    app.assert_awaited_once()


@pytest.mark.asyncio
async def test_middleware_blocked_response_includes_rate_limit_headers():
    middleware = RateLimitMiddleware(
        AsyncMock(), storage_backend="memory", limit=3, window_seconds=60
    )
    middleware._check_limit = AsyncMock(
        return_value=RateLimitInfo(allowed=False, remaining=0, retry_after=-5)
    )
    sent: list[dict[str, object]] = []
    send = AsyncMock(side_effect=sent.append)

    await middleware(_http_scope(), AsyncMock(), send)

    raw_headers = sent[0]["headers"]
    assert all(name == name.lower() for name, _value in raw_headers)
    headers = dict(raw_headers)
    assert headers[b"retry-after"] == b"0"
    assert headers[b"x-ratelimit-limit"] == b"3"
    assert headers[b"x-ratelimit-remaining"] == b"0"
    assert b"x-ratelimit-reset" in headers


@pytest.mark.asyncio
async def test_middleware_send_wrapper_adds_missing_headers_and_passes_body():
    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    middleware = RateLimitMiddleware(
        app, storage_backend="memory", limit=5, window_seconds=60
    )
    middleware._check_limit = AsyncMock(
        return_value=RateLimitInfo(allowed=True, remaining=4, retry_after=0)
    )
    sent: list[dict[str, object]] = []
    send = AsyncMock(side_effect=sent.append)

    await middleware(_http_scope(), AsyncMock(), send)

    start = sent[0]
    assert dict(start["headers"]) == {
        b"x-ratelimit-limit": b"5",
        b"x-ratelimit-remaining": b"4",
    }
    assert sent[1] == {"type": "http.response.body", "body": b"ok"}


def test_middleware_endpoint_limits_and_ip_identifiers():
    middleware = RateLimitMiddleware(
        AsyncMock(),
        storage_backend="memory",
        limit=10,
        window_seconds=60,
        endpoint_limits=(EndpointRateLimit("/auth", 2, 30),),
    )
    assert middleware._get_limits_for_path("/auth/login") == (2, 30, "/auth")
    assert middleware._get_limits_for_path("/public") == (10, 60, "default")

    requests = (
        Request(_http_scope(headers=[(b"authorization", b"Bearer not-a-jwt-one")])),
        Request(_http_scope(headers=[(b"authorization", b"Bearer not-a-jwt-two")])),
        Request(
            _http_scope(headers=[(b"cookie", b"access_token_v2=not-a-jwt-cookie")])
        ),
        Request(_http_scope()),
    )
    assert {middleware._build_identifier(request) for request in requests} == {
        "ip:127.0.0.1"
    }

    other_ip = _http_scope()
    other_ip["client"] = ("198.51.100.7", 5000)
    assert middleware._build_identifier(Request(other_ip)) == "ip:198.51.100.7"


@pytest.mark.asyncio
async def test_rotating_unverified_credentials_cannot_bypass_ip_limit():
    app = AsyncMock()
    middleware = RateLimitMiddleware(
        app,
        storage_backend="memory",
        limit=1,
        window_seconds=60,
        headers_enabled=False,
    )
    scopes = (
        _http_scope(headers=[(b"authorization", b"Bearer not-a-jwt-one")]),
        _http_scope(headers=[(b"authorization", b"Bearer not-a-jwt-two")]),
        _http_scope(headers=[(b"cookie", b"access_token_v2=not-a-jwt-cookie")]),
        _http_scope(),
    )
    responses: list[list[dict[str, object]]] = []
    for scope in scopes:
        messages: list[dict[str, object]] = []
        await middleware(scope, AsyncMock(), AsyncMock(side_effect=messages.append))
        responses.append(messages)

    app.assert_awaited_once()
    assert responses[0] == []
    assert [messages[0]["status"] for messages in responses[1:]] == [429, 429, 429]

    other_ip = _http_scope()
    other_ip["client"] = ("198.51.100.7", 5000)
    await middleware(other_ip, AsyncMock(), AsyncMock())
    assert app.await_count == 2


def test_resolve_client_ip_reads_rfc7239_node_ports_behind_trusted_gateway(
    monkeypatch,
):
    """Gateways emit `ip:port` and `[ipv6]:port` node values.

    Dropping those hops made every client behind the gateway share the
    gateway's own rate-limit bucket.
    """
    monkeypatch.setattr(settings, "trusted_proxies_list", ["127.0.0.0/8"])

    with_port = _proxy_request("127.0.0.1", {"X-Forwarded-For": "203.0.113.9:4711"})
    assert resolve_client_ip(with_port) == "203.0.113.9"

    trusted_hop_with_port = _proxy_request(
        "127.0.0.1", {"X-Forwarded-For": "203.0.113.9:4711, 127.0.0.2:80"}
    )
    assert resolve_client_ip(trusted_hop_with_port) == "203.0.113.9"

    forwarded_v4 = _proxy_request(
        "127.0.0.1", {"Forwarded": "for=192.0.2.43:47011;proto=https"}
    )
    assert resolve_client_ip(forwarded_v4) == "192.0.2.43"

    forwarded_v6 = _proxy_request(
        "127.0.0.1", {"Forwarded": 'for="[2001:db8::7]:4711";proto=https'}
    )
    assert resolve_client_ip(forwarded_v6) == "2001:db8::7"


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("203.0.113.9", "203.0.113.9"),
        ("203.0.113.9:4711", "203.0.113.9"),
        ('"[2001:db8::7]:4711"', "2001:db8::7"),
        ("[2001:db8::7]", "2001:db8::7"),
        ("2001:db8::7", "2001:db8::7"),
        ("unknown", "unknown"),
        ("", ""),
    ],
)
def test_forwarded_node_host_strips_quotes_brackets_and_ports(raw, expected):
    from app.core.ratelimit.utils import _forwarded_node_host

    assert _forwarded_node_host(raw) == expected


FALLBACK_EXCEEDED = "Rate limit exceeded (fallback-mode): identifier=%s, path=%s"
EXCEEDED = "Rate limit exceeded: identifier=%s, path=%s, limit=%d"


class _App:
    """The application behind the middleware."""

    def __init__(self, headers: list[tuple[bytes, bytes]] | None = None) -> None:
        self.calls: list[tuple[object, object, object]] = []
        self.headers = headers

    async def __call__(self, scope, receive, send) -> None:
        self.calls.append((scope, receive, send))
        if scope["type"] != "http":
            return
        start = {"type": "http.response.start", "status": 204}
        if self.headers is not None:
            start["headers"] = self.headers
        await send(start)
        await send({"type": "http.response.body", "body": b""})


class _Exchange:
    """One request: its ASGI channels and what came back."""

    def __init__(
        self,
        path: str = "/api/things",
        method: str = "GET",
        headers: list[tuple[bytes, bytes]] | None = None,
    ) -> None:
        self.scope = {
            "type": "http",
            "method": method,
            "scheme": "http",
            "server": ("testserver", 80),
            "path": path,
            "query_string": b"",
            "headers": headers or [],
            "client": ("203.0.113.7", 5000),
        }
        self.sent: list[dict] = []

    async def receive(self) -> dict:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(self, message: dict) -> None:
        self.sent.append(message)

    @property
    def status(self) -> int:
        return self.sent[0]["status"]

    @property
    def headers(self) -> dict[bytes, bytes]:
        return dict(self.sent[0].get("headers", []))

    @property
    def body(self) -> dict:
        return json.loads(self.sent[-1]["body"])


async def _call(middleware: RateLimitMiddleware, **request) -> _Exchange:
    exchange = _Exchange(**request)
    await middleware(exchange.scope, exchange.receive, exchange.send)
    return exchange


class _Strategy:
    """Stands for the shared store: admits, refuses or fails."""

    def __init__(
        self, info: RateLimitInfo | None = None, error: Exception | None = None
    ) -> None:
        self.info = info or RateLimitInfo(True, 4, 0)
        self.error = error
        self.urls: list[str] = []
        self.checks: list[tuple[str, int, int]] = []

    def __call__(self, url: str) -> _Strategy:
        self.urls.append(url)
        return self

    async def check(self, identifier: str, limit: int, window: int) -> RateLimitInfo:
        self.checks.append((identifier, limit, window))
        if self.error is not None:
            raise self.error
        return self.info


class _Breaker:
    def __init__(self, *, allowed: bool = True) -> None:
        self.admission = SimpleNamespace(allowed=allowed)
        self.state = SimpleNamespace(name="OPEN")
        self.log: list[tuple[str, object]] = []

    def admit_request(self) -> object:
        return self.admission

    def record_success(self, admission: object) -> None:
        self.log.append(("success", admission))

    def record_failure(self, admission: object) -> None:
        self.log.append(("failure", admission))

    def abandon_request(self, admission: object) -> None:
        self.log.append(("done", admission))


@pytest.fixture
def shared_store(monkeypatch: pytest.MonkeyPatch) -> Iterator[_Strategy]:
    strategy = _Strategy()
    monkeypatch.setattr(middleware_module, "RedisSlidingWindowStrategy", strategy)
    yield strategy


def _use_breaker(monkeypatch: pytest.MonkeyPatch, breaker: _Breaker) -> None:
    monkeypatch.setattr(middleware_module, "get_circuit_breaker", lambda: breaker)


def _fallbacks(reason: str) -> float:
    value = REGISTRY.get_sample_value("rate_limit_fallback_total", {"reason": reason})
    return value or 0.0


def _memory(**options) -> RateLimitMiddleware:
    return RateLimitMiddleware(_App(), storage_backend="memory", **options)


@pytest.mark.asyncio
async def test_default_budget_is_120_requests_per_minute_in_the_shared_store(
    shared_store: _Strategy, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_breaker(monkeypatch, _Breaker())
    middleware = RateLimitMiddleware(_App(), redis_url=" redis://store:6379/0 ")

    exchange = await _call(middleware)

    assert shared_store.urls == ["redis://store:6379/0"]
    assert shared_store.checks == [("ip:203.0.113.7:default", 120, 60)]
    assert exchange.headers[b"x-ratelimit-limit"] == b"120"
    assert exchange.headers[b"x-ratelimit-remaining"] == b"4"


@pytest.mark.asyncio
@pytest.mark.parametrize("backend", [None, "", " Redis "])
async def test_unset_storage_choice_means_the_shared_store(
    backend, shared_store: _Strategy
) -> None:
    RateLimitMiddleware(_App(), storage_backend=backend)

    assert shared_store.urls == [""]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options", [{"limit": 0}, {"window_seconds": 0}, {"enabled": False}]
)
async def test_switched_off_limiter_hands_the_channels_through(options) -> None:
    middleware = _memory(**{"limit": 1, **options})

    first = await _call(middleware)
    second = await _call(middleware)

    assert first.status == second.status == 204
    assert first.headers == {}
    assert middleware._app.calls[0] == (first.scope, first.receive, first.send)


@pytest.mark.asyncio
async def test_smallest_budget_is_enforced() -> None:
    middleware = _memory(limit=1, window_seconds=1)

    assert (await _call(middleware)).status == 204
    assert (await _call(middleware)).status == 429


@pytest.mark.asyncio
async def test_each_limiter_counts_on_its_own() -> None:
    assert (await _call(_memory(limit=1))).status == 204
    assert (await _call(_memory(limit=1))).status == 204


@pytest.mark.asyncio
async def test_other_protocols_are_handed_through_untouched() -> None:
    app = _App()
    middleware = RateLimitMiddleware(app, storage_backend="memory", limit=1)
    exchange = _Exchange()
    scope = {"type": "websocket"}

    await middleware(scope, exchange.receive, exchange.send)

    assert app.calls == [(scope, exchange.receive, exchange.send)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("OPTIONS", "/api/things"),
        ("GET", "/healthz"),
        ("GET", "/static/a.css"),
        ("HEAD", "/metrics"),
    ],
)
async def test_exempt_requests_do_not_spend_the_budget(method, path) -> None:
    middleware = _memory(limit=1)

    first = await _call(middleware, method=method, path=path)
    second = await _call(middleware, method=method, path=path)

    assert first.status == second.status == 204
    assert first.headers == {}
    assert middleware._app.calls[0] == (first.scope, first.receive, first.send)


@pytest.mark.asyncio
async def test_static_looking_write_is_still_limited() -> None:
    middleware = _memory(limit=1)

    await _call(middleware, method="POST", path="/static/a.css")

    refused = await _call(middleware, method="POST", path="/static/a.css")
    assert refused.status == 429


@pytest.mark.asyncio
async def test_endpoint_budget_has_its_own_bucket(
    shared_store: _Strategy, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_breaker(monkeypatch, _Breaker())
    middleware = RateLimitMiddleware(
        _App(), endpoint_limits=(EndpointRateLimit("/api/things", 7, 30),)
    )

    await _call(middleware)

    bucket = EndpointRateLimit("/api/things", 7, 30).bucket
    assert shared_store.checks == [(f"ip:203.0.113.7:{bucket}", 7, 30)]


@pytest.mark.asyncio
async def test_refusal_tells_the_caller_when_to_come_back(
    shared_store: _Strategy, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_breaker(monkeypatch, _Breaker())
    monkeypatch.setattr(middleware_module, "time", SimpleNamespace(time=lambda: 1000.5))
    shared_store.info = RateLimitInfo(False, 0, 42)
    app = _App()
    middleware = RateLimitMiddleware(app, limit=5)

    with captured_log_events(middleware_module) as events:
        exchange = await _call(middleware, headers=[(b"accept-language", b"ru")])

    assert app.calls == []
    assert exchange.status == 429
    assert exchange.headers[b"retry-after"] == b"42"
    assert exchange.headers[b"x-ratelimit-limit"] == b"5"
    assert exchange.headers[b"x-ratelimit-remaining"] == b"0"
    assert exchange.headers[b"x-ratelimit-reset"] == b"1042"
    assert exchange.body["title"] == translate(
        "titles.rate_limit_exceeded", locale="ru"
    )
    assert exchange.body["detail"] == translate(
        "errors.rate_limit.generic", locale="ru"
    )
    assert exchange.body["instance"] == "http://testserver/api/things"
    assert events == [
        {
            "event": EXCEEDED,
            "log_level": "warning",
            "positional_args": ("ip:203.0.113.7:default", "/api/things", 5),
        }
    ]


@pytest.mark.asyncio
async def test_refusal_without_a_wait_and_without_limit_headers(
    shared_store: _Strategy, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_breaker(monkeypatch, _Breaker())
    shared_store.info = RateLimitInfo(False, 0, -3)

    exchange = await _call(RateLimitMiddleware(_App(), headers_enabled=False))

    assert exchange.headers[b"retry-after"] == b"0"
    assert b"x-ratelimit-limit" not in exchange.headers


@pytest.mark.asyncio
async def test_admitted_request_without_response_headers_gets_the_budget() -> None:
    exchange = await _call(_memory(limit=3))

    assert exchange.headers == {
        b"x-ratelimit-limit": b"3",
        b"x-ratelimit-remaining": b"2",
    }


@pytest.mark.asyncio
async def test_healthy_store_is_reported_to_the_breaker(
    shared_store: _Strategy, monkeypatch: pytest.MonkeyPatch
) -> None:
    breaker = _Breaker()
    _use_breaker(monkeypatch, breaker)

    await _call(RateLimitMiddleware(_App()))

    assert breaker.log == [
        ("success", breaker.admission),
        ("done", breaker.admission),
    ]


async def _half_budget(middleware: RateLimitMiddleware) -> list[int]:
    return [(await _call(middleware)).status for _ in range(3)]


@pytest.mark.asyncio
async def test_failing_store_falls_back_to_half_the_budget(
    shared_store: _Strategy, monkeypatch: pytest.MonkeyPatch
) -> None:
    breaker = _Breaker()
    _use_breaker(monkeypatch, breaker)
    shared_store.error = ConnectionError("down")
    middleware = RateLimitMiddleware(_App(), limit=5)
    before = _fallbacks("redis_unavailable")

    with captured_log_events(middleware_module) as events:
        statuses = await _half_budget(middleware)

    assert statuses == [204, 204, 429]
    assert _fallbacks("redis_unavailable") - before == 3
    assert breaker.log[:2] == [
        ("failure", breaker.admission),
        ("done", breaker.admission),
    ]
    assert events[0] == {
        "event": (
            "Redis rate limiting unavailable, falling back to in-memory (fail-closed)"
        ),
        "log_level": "warning",
    }
    assert {
        "event": FALLBACK_EXCEEDED,
        "log_level": "error",
        "positional_args": ("ip:203.0.113.7:default", "/api/things"),
    } in events
    assert [entry["log_level"] for entry in events].count("error") == 1


@pytest.mark.asyncio
async def test_open_circuit_uses_half_the_budget_without_the_store(
    shared_store: _Strategy, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_breaker(monkeypatch, _Breaker(allowed=False))
    middleware = RateLimitMiddleware(_App(), limit=5)
    before = _fallbacks("circuit_open")

    with captured_log_events(middleware_module) as events:
        statuses = await _half_budget(middleware)

    assert statuses == [204, 204, 429]
    assert shared_store.checks == []
    assert _fallbacks("circuit_open") - before == 3
    assert events[0] == {
        "event": "Rate limit circuit open, falling back to in-memory (fail-closed)",
        "log_level": "debug",
        "extra": {"state": "OPEN"},
    }
    assert {
        "event": FALLBACK_EXCEEDED,
        "log_level": "error",
        "positional_args": ("ip:203.0.113.7:default", "/api/things"),
    } in events
    assert [entry["log_level"] for entry in events].count("error") == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("allowed", [True, False])
async def test_fallback_always_admits_at_least_one_request(
    allowed: bool, shared_store: _Strategy, monkeypatch: pytest.MonkeyPatch
) -> None:
    _use_breaker(monkeypatch, _Breaker(allowed=allowed))
    shared_store.error = ConnectionError("down")
    middleware = RateLimitMiddleware(_App(), limit=1)

    assert (await _call(middleware)).status == 204
    assert (await _call(middleware)).status == 429


@pytest.mark.asyncio
async def test_limiter_that_cannot_count_refuses_with_503(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    broken = _Strategy(error=RuntimeError("broken"))
    monkeypatch.setattr(middleware_module, "MemorySlidingWindowStrategy", broken)
    app = _App()
    middleware = RateLimitMiddleware(app, storage_backend="memory")
    before = _fallbacks("double_failure")

    with captured_log_events(middleware_module) as events:
        exchange = await _call(middleware)

    assert app.calls == []
    assert exchange.status == 503
    assert exchange.headers[b"retry-after"] == b"30"
    assert exchange.body == {"detail": "Service temporarily unavailable"}
    assert _fallbacks("double_failure") - before == 1
    assert events == [
        {
            "event": (
                "Rate limiting fully unavailable (Redis + memory fallback failed) "
                "— failing closed with 503"
            ),
            "log_level": "error",
            "extra": {
                "identifier": "ip:203.0.113.7:default",
                "path": "/api/things",
            },
        }
    ]
