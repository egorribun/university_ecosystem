"""Behavioural tests for the pure ASGI rate-limiting middleware."""

from __future__ import annotations

from collections.abc import Iterator

import httpx
import pytest
from prometheus_client import REGISTRY
from starlette.requests import Request
from starlette.types import Message, Receive, Scope, Send

from app.core.ratelimit import middleware as middleware_module
from app.core.ratelimit.circuit_breaker import CircuitState, RedisCircuitBreaker
from app.core.ratelimit.middleware import (
    RateLimitMiddleware,
)
from app.core.ratelimit.models import EndpointRateLimit, RateLimitInfo
from app.core.ratelimit.strategies import memory as memory_strategy
from app.core.ratelimit.strategies import redis as redis_strategy
from app.core.ratelimit.strategies.memory import clear_memory_state
from tests.helpers.log_events import captured_log_events


@pytest.fixture(autouse=True)
def _reset_memory_windows() -> Iterator[None]:
    clear_memory_state()
    yield
    clear_memory_state()


def _http_scope(
    *,
    path: str = "/api/v1/items",
    method: str = "GET",
    headers: list[tuple[bytes, bytes]] | None = None,
    client_host: str = "127.0.0.1",
) -> Scope:
    return {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("latin-1"),
        "query_string": b"",
        "headers": headers or [],
        "client": (client_host, 5000),
        "server": ("testserver", 80),
    }


async def _ok_app(scope: Scope, receive: Receive, send: Send) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": 200,
            "headers": [(b"content-type", b"text/plain")],
        }
    )
    await send({"type": "http.response.body", "body": b"ok"})


async def _echo_body_app(scope: Scope, receive: Receive, send: Send) -> None:
    message = await receive()
    body = message.get("body", b"")
    await send(
        {
            "type": "http.response.start",
            "status": 200,
            "headers": [(b"content-type", b"application/octet-stream")],
        }
    )
    await send({"type": "http.response.body", "body": body})


async def _call_middleware(
    middleware: RateLimitMiddleware,
    scope: Scope,
    *,
    body: bytes = b"",
) -> tuple[int, dict[bytes, bytes], bytes]:
    sent: list[Message] = []

    async def receive() -> Message:
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(message: Message) -> None:
        sent.append(message)

    await middleware(scope, receive, send)
    start = sent[0]
    raw_headers = start.get("headers", [])
    headers = {name: value for name, value in raw_headers}
    response_body = b"".join(
        msg.get("body", b"") for msg in sent[1:] if msg["type"] == "http.response.body"
    )
    return int(start["status"]), headers, response_body


def _fallback_count(reason: str) -> float:
    value = REGISTRY.get_sample_value("rate_limit_fallback_total", {"reason": reason})
    return value or 0.0


class _RecordingStrategy:
    def __init__(self, result: RateLimitInfo) -> None:
        self.calls: list[tuple[str, int, int]] = []
        self._result = result

    async def check(self, key: str, limit: int, window_seconds: int) -> RateLimitInfo:
        self.calls.append((key, limit, window_seconds))
        return self._result


class _SpyMemoryStrategy(memory_strategy.MemorySlidingWindowStrategy):
    def __init__(self, namespace: str) -> None:
        super().__init__(namespace)
        self.calls: list[tuple[str, int, int]] = []

    async def check(
        self, key: str, limit: int, window_seconds: int, *, record: bool = True
    ) -> RateLimitInfo:
        self.calls.append((key, limit, window_seconds))
        return await super().check(key, limit, window_seconds, record=record)


class _FailingStrategy:
    def __init__(self, error: Exception) -> None:
        self._error = error

    async def check(self, key: str, limit: int, window_seconds: int) -> RateLimitInfo:
        raise self._error


class _ResettingFailingStrategy:
    def __init__(self, breaker: RedisCircuitBreaker) -> None:
        self._breaker = breaker

    async def check(self, key: str, limit: int, window_seconds: int) -> RateLimitInfo:
        self._breaker.reset_for_testing()
        raise OSError("redis unavailable after state reset")


class _OpeningSuccessStrategy:
    def __init__(self, breaker: RedisCircuitBreaker) -> None:
        self._breaker = breaker

    async def check(self, key: str, limit: int, window_seconds: int) -> RateLimitInfo:
        self._breaker.record_failure()
        return RateLimitInfo(allowed=True, remaining=limit - 1, retry_after=0)


@pytest.mark.asyncio
async def test_default_limit_and_window_expire_after_sixty_seconds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    current_time = 1000.0
    monkeypatch.setattr(memory_strategy.time, "time", lambda: current_time)
    middleware = RateLimitMiddleware(_ok_app, storage_backend="memory")

    for index in range(120):
        status, headers, _body = await _call_middleware(middleware, _http_scope())
        assert status == 200
        assert headers[b"x-ratelimit-limit"] == b"120"
        assert headers[b"x-ratelimit-remaining"] == str(119 - index).encode()

    status, _headers, _body = await _call_middleware(middleware, _http_scope())
    assert status == 429

    current_time = 1060.0
    status, headers, _body = await _call_middleware(middleware, _http_scope())
    assert status == 200
    assert headers[b"x-ratelimit-remaining"] == b"119"


@pytest.mark.asyncio
async def test_default_and_blank_backend_use_redis_strategy_with_stripped_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    breaker = RedisCircuitBreaker(failure_threshold=10, recovery_timeout=60.0)
    seen_urls: list[str] = []

    async def fake_get_shared_client(url: str) -> object:
        seen_urls.append(url)
        raise OSError("redis unreachable")

    monkeypatch.setattr(middleware_module, "get_circuit_breaker", lambda: breaker)
    monkeypatch.setattr(redis_strategy, "get_shared_client", fake_get_shared_client)

    default_mw = RateLimitMiddleware(_ok_app)
    blank_mw = RateLimitMiddleware(
        _ok_app,
        storage_backend="",
        redis_url="  redis://cache.example:6379/1  ",
    )

    before = _fallback_count("redis_unavailable")
    status_default, _headers_default, _body_default = await _call_middleware(
        default_mw, _http_scope()
    )
    status_blank, _headers_blank, _body_blank = await _call_middleware(
        blank_mw, _http_scope()
    )
    assert status_default == 200
    assert status_blank == 200
    spelled_mw = RateLimitMiddleware(_ok_app, storage_backend=" Redis ")
    await _call_middleware(spelled_mw, _http_scope())

    assert seen_urls == ["", "redis://cache.example:6379/1", ""]
    assert _fallback_count("redis_unavailable") == before + 3


@pytest.mark.asyncio
async def test_zero_and_disabled_settings_bypass_rate_limiting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(memory_strategy.time, "time", lambda: 2000.0)

    disabled_cases = [
        RateLimitMiddleware(
            _ok_app, storage_backend="memory", limit=0, window_seconds=60
        ),
        RateLimitMiddleware(
            _ok_app, storage_backend="memory", limit=5, window_seconds=0
        ),
        RateLimitMiddleware(
            _ok_app, storage_backend="memory", enabled=False, limit=5, window_seconds=60
        ),
    ]
    for middleware in disabled_cases:
        for _ in range(2):
            status, headers, _body = await _call_middleware(middleware, _http_scope())
            assert status == 200
            assert b"x-ratelimit-limit" not in headers

    one_second_mw = RateLimitMiddleware(
        _ok_app, storage_backend="memory", enabled=True, limit=1, window_seconds=1
    )
    first_status, first_headers, _b1 = await _call_middleware(
        one_second_mw, _http_scope()
    )
    second_status, _h2, _b2 = await _call_middleware(one_second_mw, _http_scope())
    assert first_status == 200
    assert first_headers[b"x-ratelimit-limit"] == b"1"
    assert second_status == 429


@pytest.mark.asyncio
async def test_non_http_scope_forwards_receive_and_send() -> None:
    received: list[Message] = []
    sent: list[Message] = []

    async def ws_app(scope: Scope, receive: Receive, send: Send) -> None:
        received.append(await receive())
        await send({"type": "websocket.accept"})

    async def receive() -> Message:
        return {"type": "websocket.connect"}

    async def send(message: Message) -> None:
        sent.append(message)

    middleware = RateLimitMiddleware(ws_app, storage_backend="memory", limit=1)
    ws_scope: Scope = {
        "type": "websocket",
        "path": "/ws/updates",
        "headers": [],
        "query_string": b"",
    }
    await middleware(ws_scope, receive, send)

    assert received == [{"type": "websocket.connect"}]
    assert sent == [{"type": "websocket.accept"}]


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/", "/healthz", "/ready", "/metrics"])
async def test_health_paths_skip_limiting_and_forward_receive(path: str) -> None:
    middleware = RateLimitMiddleware(
        _echo_body_app, storage_backend="memory", limit=1, window_seconds=60
    )
    for _ in range(2):
        status, headers, body = await _call_middleware(
            middleware, _http_scope(path=path), body=b"ping"
        )
        assert status == 200
        assert body == b"ping"
        assert b"x-ratelimit-limit" not in headers


@pytest.mark.asyncio
async def test_health_probes_bypass_rate_limiting() -> None:
    middleware = RateLimitMiddleware(
        _ok_app, storage_backend="memory", limit=1, window_seconds=60
    )
    spy = _SpyMemoryStrategy(middleware._namespace)
    middleware._strategy = spy

    statuses: list[int] = []
    all_headers: list[dict[bytes, bytes]] = []
    for path in ("/health/live", "/health/ready"):
        for _ in range(3):
            status, headers, _body = await _call_middleware(
                middleware, _http_scope(path=path)
            )
            statuses.append(status)
            all_headers.append(headers)

    assert statuses == [200] * 6
    assert spy.calls == []
    assert all(b"x-ratelimit-limit" not in headers for headers in all_headers)


@pytest.mark.asyncio
async def test_options_and_private_static_head_skip_limiting() -> None:
    middleware = RateLimitMiddleware(
        _echo_body_app, storage_backend="memory", limit=1, window_seconds=60
    )

    for method, path in (
        ("OPTIONS", "/api/v1/items"),
        ("HEAD", "/static/chat_uploads/item.bin"),
        ("GET", "/static/a.css"),
    ):
        for _ in range(2):
            status, headers, body = await _call_middleware(
                middleware,
                _http_scope(method=method, path=path),
                body=b"payload",
            )
            assert status == 200
            assert body == b"payload"
            assert b"x-ratelimit-limit" not in headers


@pytest.mark.asyncio
async def test_headers_disabled_forwards_receive_and_send() -> None:
    middleware = RateLimitMiddleware(
        _echo_body_app,
        storage_backend="memory",
        limit=2,
        window_seconds=60,
        headers_enabled=False,
    )
    status, headers, body = await _call_middleware(
        middleware, _http_scope(), body=b"echo-me"
    )
    assert status == 200
    assert body == b"echo-me"
    assert b"x-ratelimit-limit" not in headers


@pytest.mark.asyncio
async def test_empty_path_logs_empty_path_on_limit_exceeded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    middleware = RateLimitMiddleware(
        _ok_app, storage_backend="memory", limit=1, window_seconds=60
    )
    with captured_log_events(middleware_module) as logs:
        first_status, _first_headers, _first_body = await _call_middleware(
            middleware, _http_scope(path="")
        )
        second_status, _second_headers, _second_body = await _call_middleware(
            middleware, _http_scope(path="")
        )

    assert first_status == 200
    assert second_status == 429
    assert logs == [
        {
            "event": "Rate limit exceeded: identifier=%s, path=%s, limit=%d",
            "positional_args": ("ip:127.0.0.1:default", "", 1),
            "log_level": "warning",
        }
    ]


@pytest.mark.asyncio
async def test_empty_pattern_endpoint_limit_omits_trailing_colon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    middleware = RateLimitMiddleware(
        _ok_app,
        storage_backend="memory",
        limit=10,
        window_seconds=60,
        endpoint_limits=(EndpointRateLimit("", 1, 60),),
    )
    with captured_log_events(middleware_module) as logs:
        first_status, first_headers, _first_body = await _call_middleware(
            middleware, _http_scope(path="/api/v1/items")
        )
        second_status, _second_headers, _second_body = await _call_middleware(
            middleware, _http_scope(path="/api/v1/items")
        )

    assert first_status == 200
    assert first_headers[b"x-ratelimit-limit"] == b"1"
    assert second_status == 429
    assert logs == [
        {
            "event": "Rate limit exceeded: identifier=%s, path=%s, limit=%d",
            "positional_args": ("ip:127.0.0.1", "/api/v1/items", 1),
            "log_level": "warning",
        }
    ]


@pytest.mark.asyncio
async def test_circuit_open_fallback_halves_limit_counts_and_logs_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    breaker = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=60.0)
    breaker.record_failure()
    monkeypatch.setattr(middleware_module, "get_circuit_breaker", lambda: breaker)

    middleware = RateLimitMiddleware(
        _ok_app, storage_backend="redis", limit=5, window_seconds=60
    )
    before = _fallback_count("circuit_open")

    with captured_log_events(middleware_module) as logs:
        first_status, _h1, _body_one = await _call_middleware(middleware, _http_scope())
        second_status, _h2, _body_two = await _call_middleware(
            middleware, _http_scope()
        )
        allowed_errors = [entry for entry in logs if entry.get("log_level") == "error"]
        third_status, _h3, _body_three = await _call_middleware(
            middleware, _http_scope()
        )

    assert first_status == 200
    assert second_status == 200
    assert allowed_errors == []
    assert third_status == 429
    assert _fallback_count("circuit_open") == before + 3
    assert logs[0] == {
        "event": "Rate limit circuit open, falling back to in-memory (fail-closed)",
        "log_level": "debug",
        "extra": {"state": "OPEN"},
    }
    non_debug_logs = [entry for entry in logs if entry.get("log_level") != "debug"]
    error_logs = [
        entry for entry in non_debug_logs if entry.get("log_level") == "error"
    ]
    assert error_logs == [
        {
            "event": "Rate limit exceeded (fallback-mode): identifier=%s, path=%s",
            "positional_args": ("ip:127.0.0.1:default", "/api/v1/items"),
            "log_level": "error",
        }
    ]


@pytest.mark.asyncio
async def test_redis_strategy_receives_arguments_and_respects_admission_tickets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    breaker = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=60.0)
    monkeypatch.setattr(middleware_module, "get_circuit_breaker", lambda: breaker)

    middleware = RateLimitMiddleware(
        _ok_app,
        storage_backend="redis",
        limit=5,
        window_seconds=60,
        endpoint_limits=(EndpointRateLimit("/api/v1/items", 5, 60),),
    )
    recorder = _RecordingStrategy(
        RateLimitInfo(allowed=True, remaining=4, retry_after=0)
    )
    middleware._strategy = recorder

    before = _fallback_count("redis_unavailable")
    status, headers, _body = await _call_middleware(middleware, _http_scope())
    assert status == 200
    assert headers[b"x-ratelimit-limit"] == b"5"
    assert headers[b"x-ratelimit-remaining"] == b"4"
    assert recorder.calls == [("ip:127.0.0.1:/api/v1/items", 5, 60)]
    assert _fallback_count("redis_unavailable") == before

    middleware._strategy = _ResettingFailingStrategy(breaker)
    stale_fail_status, _h1, _b1 = await _call_middleware(middleware, _http_scope())
    assert stale_fail_status == 200
    assert breaker.state == CircuitState.CLOSED
    assert _fallback_count("redis_unavailable") == before + 1

    middleware._strategy = _OpeningSuccessStrategy(breaker)
    stale_ok_status, _h2, _b2 = await _call_middleware(middleware, _http_scope())
    assert stale_ok_status == 200
    assert breaker.state == CircuitState.OPEN


@pytest.mark.asyncio
async def test_redis_unavailable_fallback_halves_limit_counts_and_logs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    breaker = RedisCircuitBreaker(failure_threshold=10, recovery_timeout=60.0)
    monkeypatch.setattr(middleware_module, "get_circuit_breaker", lambda: breaker)

    middleware = RateLimitMiddleware(
        _ok_app, storage_backend="redis", limit=5, window_seconds=60
    )
    middleware._strategy = _FailingStrategy(OSError("redis down"))
    before = _fallback_count("redis_unavailable")

    with captured_log_events(middleware_module) as logs:
        first_status, _h1, _body_one = await _call_middleware(middleware, _http_scope())
        second_status, _h2, _body_two = await _call_middleware(
            middleware, _http_scope()
        )
        allowed_errors = [entry for entry in logs if entry.get("log_level") == "error"]
        third_status, _h3, _body_three = await _call_middleware(
            middleware, _http_scope()
        )

    assert first_status == 200
    assert second_status == 200
    assert allowed_errors == []
    assert third_status == 429
    assert _fallback_count("redis_unavailable") == before + 3

    warning_events = [
        entry["event"] for entry in logs if entry.get("log_level") == "warning"
    ]
    assert warning_events == [
        "Redis rate limiting unavailable, falling back to in-memory (fail-closed)",
        "Redis rate limiting unavailable, falling back to in-memory (fail-closed)",
        "Redis rate limiting unavailable, falling back to in-memory (fail-closed)",
        "Rate limit exceeded: identifier=%s, path=%s, limit=%d",
    ]
    error_logs = [entry for entry in logs if entry.get("log_level") == "error"]
    assert error_logs == [
        {
            "event": "Rate limit exceeded (fallback-mode): identifier=%s, path=%s",
            "positional_args": ("ip:127.0.0.1:default", "/api/v1/items"),
            "log_level": "error",
        }
    ]


@pytest.mark.asyncio
async def test_memory_failure_returns_503_increments_counter_and_logs_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    middleware = RateLimitMiddleware(
        _ok_app, storage_backend="memory", limit=5, window_seconds=60
    )
    middleware._strategy = _FailingStrategy(RuntimeError("storage failure"))
    before = _fallback_count("double_failure")

    with captured_log_events(middleware_module) as logs:
        status, headers, body = await _call_middleware(middleware, _http_scope())

    assert status == 503
    assert headers[b"retry-after"] == b"30"
    assert httpx.Response(status_code=status, content=body).json() == {
        "detail": "Service temporarily unavailable"
    }
    assert _fallback_count("double_failure") == before + 1
    assert logs == [
        {
            "event": (
                "Rate limiting fully unavailable (Redis + memory fallback failed) "
                "— failing closed with 503"
            ),
            "extra": {"identifier": "ip:127.0.0.1:default", "path": "/api/v1/items"},
            "log_level": "error",
        }
    ]


@pytest.mark.asyncio
async def test_exceeded_response_localizes_problem_sets_reset_and_logs_warning(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_time = 1700000000.0
    monkeypatch.setattr(middleware_module.time, "time", lambda: fixed_time)
    monkeypatch.setattr(memory_strategy.time, "time", lambda: fixed_time)

    middleware = RateLimitMiddleware(
        _ok_app, storage_backend="memory", limit=1, window_seconds=60
    )
    first_status, _h1, _b1 = await _call_middleware(middleware, _http_scope())
    assert first_status == 200

    with captured_log_events(middleware_module) as logs:
        status, headers, body = await _call_middleware(
            middleware,
            _http_scope(headers=[(b"accept-language", b"ru")]),
        )

    assert status == 429
    assert headers[b"content-type"] == b"application/problem+json"
    assert headers[b"retry-after"] == b"60"
    assert headers[b"x-ratelimit-limit"] == b"1"
    assert headers[b"x-ratelimit-remaining"] == b"0"
    assert headers[b"x-ratelimit-reset"] == b"1700000060"

    problem = httpx.Response(status_code=status, content=body).json()
    assert problem["title"] == "Лимит запросов исчерпан"
    assert problem["detail"] == "Слишком много запросов"
    assert problem["instance"] == "http://testserver/api/v1/items"
    assert logs == [
        {
            "event": "Rate limit exceeded: identifier=%s, path=%s, limit=%d",
            "positional_args": ("ip:127.0.0.1:default", "/api/v1/items", 1),
            "log_level": "warning",
        }
    ]


@pytest.mark.asyncio
async def test_downstream_response_without_headers_key_gets_rate_limit_headers() -> (
    None
):
    async def headerless_app(scope: Scope, receive: Receive, send: Send) -> None:
        await send({"type": "http.response.start", "status": 200})
        await send({"type": "http.response.body", "body": b"ok"})

    middleware = RateLimitMiddleware(
        headerless_app, storage_backend="memory", limit=5, window_seconds=60
    )
    status, headers, body = await _call_middleware(middleware, _http_scope())
    assert status == 200
    assert body == b"ok"
    assert headers == {
        b"x-ratelimit-limit": b"5",
        b"x-ratelimit-remaining": b"4",
    }


def _is_lookup(request: Request) -> bool:
    return request.url.path == "/lookup"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure_threshold", "reason"),
    [(1, "circuit_open"), (1000, "redis_unavailable")],
)
async def test_fallback_limiter_holds_uncounted_requests_without_counting_them(
    monkeypatch: pytest.MonkeyPatch, failure_threshold: int, reason: str
) -> None:
    breaker = RedisCircuitBreaker(
        failure_threshold=failure_threshold, recovery_timeout=60.0
    )
    if reason == "circuit_open":
        breaker.record_failure()
    monkeypatch.setattr(middleware_module, "get_circuit_breaker", lambda: breaker)
    middleware = RateLimitMiddleware(
        _ok_app,
        storage_backend="redis",
        limit=4,
        window_seconds=60,
        endpoint_limits=(EndpointRateLimit("/", 4, 60),),
        uncounted=_is_lookup,
    )
    middleware._strategy = _FailingStrategy(OSError("redis unavailable"))
    lookup = _http_scope(path="/lookup")
    before = _fallback_count(reason)

    looked_up = [(await _call_middleware(middleware, lookup))[0] for _ in range(6)]
    # The fallback allows half the limit, and no lookup has taken from it.
    counted = [
        (await _call_middleware(middleware, _http_scope(path="/other")))[0]
        for _ in range(3)
    ]
    after_budget = (await _call_middleware(middleware, lookup))[0]

    assert looked_up == [200] * 6
    assert counted == [200, 200, 429]
    assert after_budget == 429
    assert _fallback_count(reason) == before + 10


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["circuit_open", "redis_unavailable"])
async def test_fallback_reports_effective_halved_limit_in_headers_and_logs(
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
) -> None:
    breaker = RedisCircuitBreaker(
        failure_threshold=1 if mode == "circuit_open" else 10,
        recovery_timeout=60.0,
    )
    if mode == "circuit_open":
        breaker.record_failure()
    monkeypatch.setattr(middleware_module, "get_circuit_breaker", lambda: breaker)

    middleware = RateLimitMiddleware(
        _ok_app, storage_backend="redis", limit=10, window_seconds=60
    )
    if mode == "redis_unavailable":
        middleware._strategy = _FailingStrategy(OSError("redis down"))

    first_status, first_headers, _b1 = await _call_middleware(middleware, _http_scope())
    assert first_status == 200
    assert first_headers[b"x-ratelimit-limit"] == b"5"
    assert first_headers[b"x-ratelimit-remaining"] == b"4"

    for _ in range(4):
        status, headers, _body = await _call_middleware(middleware, _http_scope())
        assert status == 200
        assert headers[b"x-ratelimit-limit"] == b"5"

    with captured_log_events(middleware_module) as logs:
        limited_status, limited_headers, _b6 = await _call_middleware(
            middleware, _http_scope()
        )

    assert limited_status == 429
    assert limited_headers[b"x-ratelimit-limit"] == b"5"
    assert limited_headers[b"x-ratelimit-remaining"] == b"0"

    exceeded_warnings = [
        entry
        for entry in logs
        if entry.get("log_level") == "warning"
        and entry.get("event")
        == "Rate limit exceeded: identifier=%s, path=%s, limit=%d"
    ]
    assert len(exceeded_warnings) == 1
    assert exceeded_warnings[0]["positional_args"][-1] == 5


class _BudgetStrategy:
    def __init__(self, budget: int) -> None:
        self._budget = budget
        self._counts: dict[str, int] = {}
        self.calls: list[tuple[str, int, int, bool]] = []

    async def check(
        self,
        key: str,
        limit: int,
        window_seconds: int,
        *,
        record: bool = True,
    ) -> RateLimitInfo:
        self.calls.append((key, limit, window_seconds, record))
        used = self._counts.get(key, 0)
        if used >= self._budget:
            return RateLimitInfo(allowed=False, remaining=0, retry_after=window_seconds)
        if record:
            used += 1
            self._counts[key] = used
        return RateLimitInfo(
            allowed=True,
            remaining=max(self._budget - used, 0),
            retry_after=0,
        )


@pytest.mark.asyncio
async def test_redis_healthy_path_peeks_uncounted_requests_without_consuming_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    breaker = RedisCircuitBreaker(failure_threshold=5, recovery_timeout=60.0)
    monkeypatch.setattr(middleware_module, "get_circuit_breaker", lambda: breaker)
    strategy = _BudgetStrategy(budget=2)
    middleware = RateLimitMiddleware(
        _ok_app,
        storage_backend="redis",
        limit=2,
        window_seconds=60,
        endpoint_limits=(EndpointRateLimit("/", 2, 60),),
        uncounted=_is_lookup,
    )
    middleware._strategy = strategy

    statuses = [
        (await _call_middleware(middleware, _http_scope(path="/lookup")))[0]
        for _ in range(5)
    ]

    assert statuses == [200] * 5
    assert len(strategy.calls) == 5
    assert all(record is False for _, _, _, record in strategy.calls)
    assert breaker.state is CircuitState.CLOSED
