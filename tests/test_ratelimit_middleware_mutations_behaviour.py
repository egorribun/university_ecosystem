"""Behaviour checks for peeking uncounted requests on a healthy Redis path."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from starlette.requests import Request
from starlette.types import Message, Receive, Scope, Send

from app.core.ratelimit import middleware as middleware_module
from app.core.ratelimit.circuit_breaker import CircuitState, RedisCircuitBreaker
from app.core.ratelimit.middleware import RateLimitMiddleware
from app.core.ratelimit.models import EndpointRateLimit, RateLimitInfo
from app.core.ratelimit.strategies.memory import clear_memory_state


@pytest.fixture(autouse=True)
def _reset_memory_windows() -> Iterator[None]:
    clear_memory_state()
    yield
    clear_memory_state()


def _http_scope(path: str) -> Scope:
    return {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("latin-1"),
        "query_string": b"",
        "headers": [],
        "client": ("127.0.0.1", 5000),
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


async def _status_for(middleware: RateLimitMiddleware, scope: Scope) -> int:
    sent: list[Message] = []

    async def receive() -> Message:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: Message) -> None:
        sent.append(message)

    await middleware(scope, receive, send)
    return int(sent[0]["status"])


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


def _is_lookup(request: Request) -> bool:
    return request.url.path == "/lookup"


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

    statuses = [await _status_for(middleware, _http_scope("/lookup")) for _ in range(5)]

    assert statuses == [200] * 5
    assert len(strategy.calls) == 5
    assert all(record is False for _, _, _, record in strategy.calls)
    assert breaker.state is CircuitState.CLOSED
