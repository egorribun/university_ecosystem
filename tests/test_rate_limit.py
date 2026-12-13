import threading
import uuid

import httpx
import pytest
from fastapi import Depends, FastAPI, HTTPException, Request, Response, status
from hypothesis import HealthCheck, given
from hypothesis import settings as hypo_settings
from hypothesis import strategies as st
from redis.exceptions import RedisError

import app.core.ratelimit as rate_limit
import app.core.ratelimit as ratelimit_module
from app.auth.security import get_password_hash
from app.core.config import settings
from app.core.ratelimit import EndpointRateLimit, RateLimitMiddleware
from app.core.ratelimit.utils import _TIME_UNITS


@pytest.fixture(autouse=True)
def enable_rate_limiting(monkeypatch):
    monkeypatch.setattr(settings, "rate_limit_enabled", True)


@pytest.fixture
def _scripted_rate_limit_redis_client(monkeypatch, _rate_limit_redis_client):
    """Model the Lua state transitions on hermetic fakeredis primitives.

    The production script itself is executed against real Redis by
    ``tests/integration/test_redis_contract.py::test_rate_limit_key_format``.
    """
    from app.core.ratelimit.strategies import redis as redis_strategy

    fake_sha = "fakeredis-rate-limit-lua-contract"
    member_counter = 0

    async def _execute(key, limit, now_ms, window_ms):
        nonlocal member_counter
        if isinstance(key, bytes):
            key = key.decode()

        await _rate_limit_redis_client.zremrangebyscore(key, "-inf", now_ms - window_ms)
        current = int(await _rate_limit_redis_client.zcard(key))
        if current >= limit:
            oldest = await _rate_limit_redis_client.zrange(key, 0, 0, withscores=True)
            retry_after_ms = 0
            if oldest:
                retry_after_ms = max(0, int(float(oldest[0][1]) + window_ms - now_ms))
            return [0, 0, retry_after_ms]

        member_counter += 1
        member = f"{now_ms}:{member_counter}"
        await _rate_limit_redis_client.zadd(key, {member: float(now_ms)})
        await _rate_limit_redis_client.pexpire(key, window_ms)
        return [1, limit - current - 1, 0]

    async def _script_load(script):
        assert script == redis_strategy._RATE_LIMIT_SCRIPT
        return fake_sha

    async def _evalsha(sha, numkeys, *args):
        assert sha == fake_sha
        assert numkeys == 1
        return await _execute(args[0], int(args[1]), int(args[2]), int(args[3]))

    async def _eval(script, numkeys, *args):
        assert script == redis_strategy._RATE_LIMIT_SCRIPT
        assert numkeys == 1
        return await _execute(args[0], int(args[1]), int(args[2]), int(args[3]))

    monkeypatch.setattr(_rate_limit_redis_client, "script_load", _script_load)
    monkeypatch.setattr(_rate_limit_redis_client, "evalsha", _evalsha)
    monkeypatch.setattr(_rate_limit_redis_client, "eval", _eval)
    monkeypatch.setattr(redis_strategy, "_RATE_LIMIT_SHA", None)
    return _rate_limit_redis_client


@pytest.mark.asyncio
async def test_rate_limit_per_ip():
    """Test using a public endpoint that is NOT exempted."""
    app = FastAPI()
    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="memory",
        limit=5,
        window_seconds=60,
    )

    @app.get("/api/v1/news")
    async def _news():
        return {"data": []}

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        endpoint = "/api/v1/news"
        for remaining in range(4, -1, -1):
            response = await client.get(endpoint)
            assert response.status_code == 200
            assert response.headers.get("X-RateLimit-Limit") == "5"
            assert response.headers.get("X-RateLimit-Remaining") == str(remaining)

        response = await client.get(endpoint)
        assert response.status_code == 429
        assert response.headers.get("X-RateLimit-Remaining") == "0"


@pytest.mark.asyncio
async def test_health_check_exempted(root_client):
    """Test that health check is exempted from rate limits."""
    for _ in range(20):
        response = await root_client.get("/healthz")
        assert response.status_code == 200
        assert "X-RateLimit-Limit" not in response.headers


@pytest.mark.asyncio
async def test_rotating_bearer_shares_ip_budget_with_distinct_ip_control():
    app = FastAPI()
    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="memory",
        limit=5,
        window_seconds=60,
    )

    @app.get("/api/v1/news")
    async def _news():
        return {"data": []}

    endpoint = "/api/v1/news"
    same_ip_transport = httpx.ASGITransport(app=app, client=("198.51.100.9", 5000))
    async with httpx.AsyncClient(
        transport=same_ip_transport, base_url="http://testserver"
    ) as client:
        for _ in range(5):
            response = await client.get(
                endpoint, headers={"Authorization": "Bearer token-a"}
            )
            assert response.status_code == 200

        rotated = await client.get(
            endpoint, headers={"Authorization": "Bearer token-b"}
        )
        assert rotated.status_code == 429

    other_ip_transport = httpx.ASGITransport(app=app, client=("203.0.113.9", 5000))
    async with httpx.AsyncClient(
        transport=other_ip_transport, base_url="http://testserver"
    ) as other_client:
        independent = await other_client.get(
            endpoint, headers={"Authorization": "Bearer token-b"}
        )

    assert independent.status_code == 200


@pytest.mark.asyncio
async def test_rotating_cookie_shares_ip_budget_with_distinct_ip_control():
    app = FastAPI()
    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="memory",
        limit=5,
        window_seconds=60,
    )

    @app.get("/api/v1/news")
    async def _news():
        return {"data": []}

    endpoint = "/api/v1/news"
    same_ip_transport = httpx.ASGITransport(app=app, client=("198.51.100.9", 5000))
    async with httpx.AsyncClient(
        transport=same_ip_transport, base_url="http://testserver"
    ) as client:
        client.cookies.set("access_token_v2", "cookie-token-a")
        for _ in range(5):
            response = await client.get(endpoint)
            assert response.status_code == 200

        client.cookies.set("access_token_v2", "cookie-token-b")
        rotated = await client.get(endpoint)
        assert rotated.status_code == 429

    other_ip_transport = httpx.ASGITransport(app=app, client=("203.0.113.9", 5000))
    async with httpx.AsyncClient(
        transport=other_ip_transport, base_url="http://testserver"
    ) as other_client:
        other_client.cookies.set("access_token_v2", "cookie-token-b")
        independent = await other_client.get(endpoint)

    assert independent.status_code == 200


@pytest.mark.asyncio
async def test_rate_limit_skips_static_paths():
    app = FastAPI()
    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="memory",
        redis_url="memory://",
        limit=2,
        window_seconds=60,
    )

    @app.get("/static/example.png")
    async def _static() -> Response:
        return Response(content=b"", media_type="image/png")

    @app.get("/media/example.png")
    async def _media() -> Response:
        return Response(content=b"", media_type="image/png")

    @app.get("/storage/example.png")
    async def _storage() -> Response:
        return Response(content=b"", media_type="image/png")

    @app.get("/assets/app.js")
    async def _assets() -> Response:
        return Response(content=b"console.log('hi');", media_type="text/javascript")

    @app.get("/limited")
    async def _limited():
        return {"ok": True}

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        for path in [
            "/static/example.png",
            "/media/example.png",
            "/storage/example.png",
            "/assets/app.js",
        ]:
            for _ in range(3):
                static_response = await client.get(path)
                assert static_response.status_code == status.HTTP_200_OK

        head_response = await client.head("/media/example.png")
        assert head_response.status_code == status.HTTP_200_OK

        first = await client.get("/limited")
        second = await client.get("/limited")
        third = await client.get("/limited")

    assert first.status_code == status.HTTP_200_OK
    assert second.status_code == status.HTTP_200_OK
    assert third.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
async def test_sensitive_login_rate_limit(
    async_client, user_factory, db_session, monkeypatch
):
    import uuid

    password = "ValidPass123!"
    # Use a unique email per test run to avoid rate limit state pollution from parallel tests
    unique_email = f"login-rate-{uuid.uuid4().hex[:8]}@example.com"
    user = await user_factory(
        email=unique_email,
        hashed_password=await get_password_hash(password),
    )
    data = {"username": user.email, "password": "wrong-password"}
    # Only Content-Type header needed — the async_client fixture pre-configures CSRF.
    # Do NOT use 'Authorization: Bearer dummy' as it causes JWT middleware to
    # reject requests with 401 before the login handler can track failed attempts.
    headers = {
        "Content-Type": "application/x-www-form-urlencoded",
    }

    # Reset in-memory rate limit state so that prior tests' requests to /auth/login
    # (with IP 127.0.0.1) don't prematurely trigger the sensitive-route rate limiter
    # and block our attempts with 429 before the lockout mechanism fires with 423.
    ratelimit_module.clear_memory_state()
    ratelimit_module.clear_delay_memory()

    # Mock AuditService.log to avoid SQLite lock contention during rapid-fire hits
    monkeypatch.setattr(
        "app.services.audit_service.AuditService.log", lambda *args, **kwargs: None
    )
    # Mock the lockout alert email task (it tries to connect to SMTP in testing)
    from unittest.mock import AsyncMock

    monkeypatch.setattr("app.tasks.email.send_lockout_alert.kick", AsyncMock())

    # Lockout is raised above the attempts sent here, so only the login limiter
    # (5/minute, captured at import) can answer the sixth request (AUD-229).
    monkeypatch.setattr(settings, "auth_lockout_thresholds", "20:30")
    for _ in range(5):
        response = await async_client.post("/auth/login", data=data, headers=headers)
        assert response.status_code == status.HTTP_401_UNAUTHORIZED

    blocked = await async_client.post("/auth/login", data=data, headers=headers)
    assert blocked.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("route_path", "request_path"),
    [
        ("/login", "/api/v1/auth/login"),
        ("/login/json", "/api/v1/auth/login/json"),
    ],
)
async def test_login_route_limit_is_not_replaced_by_generic_sensitive_limit(
    monkeypatch, route_path, request_path
):
    """Login's configured threshold remains effective when the generic one differs."""
    from importlib import import_module

    auth_login = import_module("app.api.auth.login")
    login_route = next(
        route
        for route in auth_login.router.routes
        if getattr(route, "path", None) == route_path
    )
    login_dependency = login_route.dependant.dependencies[0].call

    monkeypatch.setitem(settings.__dict__, "rate_limit_sensitive_value", "1/minute")
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    from app.core.ratelimit.strategies import memory

    monkeypatch.setattr(memory, "_memory_windows", {})

    request = Request(
        {
            "type": "http",
            "method": "POST",
            "path": request_path,
            "headers": [],
            "query_string": b"",
            "scheme": "http",
            "server": ("testserver", 80),
            "client": ("198.51.100.29", 8080),
            "root_path": "",
        }
    )

    # The pinned login route captures its own ``5/minute`` setting at import;
    # the generic sensitive-route setting above must not reduce that budget to 1.
    for _ in range(5):
        assert await login_dependency(request) is None

    with pytest.raises(HTTPException) as blocked:
        await login_dependency(request)

    assert blocked.value.status_code == status.HTTP_429_TOO_MANY_REQUESTS
    retry_after = blocked.value.headers["Retry-After"]
    assert retry_after.isdigit()
    assert 0 < int(retry_after) <= 60


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("module_name", "route_path", "method", "request_path", "setting_name"),
    [
        ("app.api.search", "/search", "GET", "/api/v1/search", "rate_limit_search"),
        (
            "app.api.notifications",
            "/notifications/check-schedule",
            "POST",
            "/api/v1/notifications/check-schedule",
            "rate_limit_notifications",
        ),
    ],
)
async def test_interactive_routes_use_their_own_limit_not_the_sensitive_one(
    monkeypatch, module_name, route_path, method, request_path, setting_name
):
    """Debounced search and notification mounts get a routine per-user budget."""
    from importlib import import_module

    from app.core.ratelimit.strategies import memory
    from app.core.ratelimit.utils import parse_rate_limit

    module = import_module(module_name)
    route = next(
        route
        for route in module.router.routes
        if getattr(route, "path", None) == route_path
        and method in getattr(route, "methods", ())
    )
    dependency = route.dependant.dependencies[0].call

    assert getattr(settings, setting_name) == "60/minute"
    limit, window = parse_rate_limit(getattr(settings, setting_name), fallback=(0, 0))
    assert (limit, window) == (60, 60)
    monkeypatch.setitem(settings.__dict__, "rate_limit_sensitive_value", "5/minute")
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(memory, "_memory_windows", {})

    request = Request(
        {
            "type": "http",
            "method": method,
            "path": request_path,
            "headers": [],
            "query_string": b"",
            "scheme": "http",
            "server": ("testserver", 80),
            "client": ("198.51.100.31", 8080),
            "root_path": "",
        }
    )

    # Far more than the 5/minute sensitive budget passes before the route's own.
    for _ in range(limit):
        assert await dependency(request) is None

    with pytest.raises(HTTPException) as blocked:
        await dependency(request)

    assert blocked.value.status_code == status.HTTP_429_TOO_MANY_REQUESTS


_GRADE_ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a8e"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("module_name", "route_path", "method", "request_path", "setting_name", "budget"),
    [
        (
            "app.api.stats",
            f"/stats/{name}",
            "GET",
            f"/api/v1/stats/{name}",
            "rate_limit_stats",
            120,
        )
        for name in ("attendance", "grades", "participation", "summary")
    ]
    + [
        (
            "app.api.grades",
            "/grades",
            "POST",
            "/api/v1/grades",
            "rate_limit_grades",
            60,
        ),
        (
            "app.api.grades",
            "/grades/{grade_id}",
            "PATCH",
            f"/api/v1/grades/{_GRADE_ID}",
            "rate_limit_grades",
            60,
        ),
    ],
)
async def test_stats_reads_and_grade_writes_use_routine_budgets(
    monkeypatch, module_name, route_path, method, request_path, setting_name, budget
):
    """Dashboard stats and teacher grade entry must not use the auth budget."""
    from importlib import import_module

    from app.core.ratelimit.strategies import memory
    from app.core.ratelimit.utils import parse_rate_limit

    module = import_module(module_name)
    route = next(
        route
        for route in module.router.routes
        if getattr(route, "path", None) == route_path
        and method in getattr(route, "methods", ())
    )
    dependency = route.dependant.dependencies[0].call

    limit, window = parse_rate_limit(getattr(settings, setting_name), fallback=(0, 0))
    assert (limit, window) == (budget, 60)
    monkeypatch.setitem(settings.__dict__, "rate_limit_sensitive_value", "5/minute")
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(memory, "_memory_windows", {})
    request = _chat_rate_limit_request(method, request_path)

    # Far more than the 5/minute sensitive budget passes before the route's own.
    for _ in range(limit):
        assert await dependency(request) is None

    with pytest.raises(HTTPException) as blocked:
        await dependency(request)

    assert blocked.value.status_code == status.HTTP_429_TOO_MANY_REQUESTS


_CHAT_ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"
_CHAT_MESSAGE_ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c"
_CHAT_MEMBER_ID = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a7d"

# (route path, method, request path) for every chat route on a routine budget.
_CHAT_READ_ROUTES = [
    ("/chats/{chat_id}", "GET", f"/api/v1/chats/{_CHAT_ID}"),
    ("/chats/{chat_id}/messages", "GET", f"/api/v1/chats/{_CHAT_ID}/messages"),
    (
        "/chats/{chat_id}/messages/{message_id}/reactions",
        "GET",
        f"/api/v1/chats/{_CHAT_ID}/messages/{_CHAT_MESSAGE_ID}/reactions",
    ),
    ("/chats/{chat_id}/read", "POST", f"/api/v1/chats/{_CHAT_ID}/read"),
]
_CHAT_WRITE_ROUTES = [
    ("/chats/{chat_id}/messages", "POST", f"/api/v1/chats/{_CHAT_ID}/messages"),
    ("/chats/{dest_chat_id}/forward", "POST", f"/api/v1/chats/{_CHAT_ID}/forward"),
    (
        "/chats/{chat_id}/messages/{message_id}",
        "PATCH",
        f"/api/v1/chats/{_CHAT_ID}/messages/{_CHAT_MESSAGE_ID}",
    ),
    (
        "/chats/{chat_id}/messages/{message_id}",
        "DELETE",
        f"/api/v1/chats/{_CHAT_ID}/messages/{_CHAT_MESSAGE_ID}",
    ),
    (
        "/chats/{chat_id}/messages/{message_id}/reactions",
        "POST",
        f"/api/v1/chats/{_CHAT_ID}/messages/{_CHAT_MESSAGE_ID}/reactions",
    ),
    (
        "/chats/{chat_id}/messages/{message_id}/reactions",
        "DELETE",
        f"/api/v1/chats/{_CHAT_ID}/messages/{_CHAT_MESSAGE_ID}/reactions",
    ),
    (
        "/chats/{chat_id}/participants",
        "POST",
        f"/api/v1/chats/{_CHAT_ID}/participants",
    ),
    (
        "/chats/{chat_id}/participants/{user_id}",
        "DELETE",
        f"/api/v1/chats/{_CHAT_ID}/participants/{_CHAT_MEMBER_ID}",
    ),
    ("/chats/{chat_id}", "PATCH", f"/api/v1/chats/{_CHAT_ID}"),
]
_CHAT_SENSITIVE_ROUTES = [
    ("/chats", "POST", "/api/v1/chats"),
    ("/chats/groups", "POST", "/api/v1/chats/groups"),
    ("/chats/{chat_id}/clear", "POST", f"/api/v1/chats/{_CHAT_ID}/clear"),
    ("/chats/{chat_id}", "DELETE", f"/api/v1/chats/{_CHAT_ID}"),
]


def _chat_route_rate_limit(route_path: str, method: str):
    from app.api.chat import router as chat_router

    route = next(
        route
        for route in chat_router.routes
        if getattr(route, "path", None) == route_path
        and method in getattr(route, "methods", ())
    )
    return route.dependant.dependencies[0].call


def _chat_rate_limit_request(method: str, request_path: str) -> Request:
    return Request(
        {
            "type": "http",
            "method": method,
            "path": request_path,
            "headers": [],
            "query_string": b"",
            "scheme": "http",
            "server": ("testserver", 80),
            "client": ("198.51.100.41", 8080),
            "root_path": "",
        }
    )


@pytest.fixture
def _strict_sensitive_memory_limits(monkeypatch):
    """Keep the auth-tier sensitive budget at its 5/minute default, in memory."""
    from app.core.ratelimit.strategies import memory

    monkeypatch.setitem(settings.__dict__, "rate_limit_sensitive_value", "5/minute")
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(memory, "_memory_windows", {})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("route_path", "method", "request_path", "setting_name"),
    [(*route, "rate_limit_chat_read") for route in _CHAT_READ_ROUTES]
    + [(*route, "rate_limit_chat_write") for route in _CHAT_WRITE_ROUTES],
)
@pytest.mark.usefixtures("_strict_sensitive_memory_limits")
async def test_routine_chat_routes_use_chat_budgets_not_the_sensitive_one(
    route_path, method, request_path, setting_name
):
    """Opening a chat and sending a few messages must not hit the auth budget."""
    from app.core.ratelimit.utils import parse_rate_limit

    dependency = _chat_route_rate_limit(route_path, method)
    limit, window = parse_rate_limit(getattr(settings, setting_name), fallback=(0, 0))
    assert (limit, window) == (
        (120, 60) if setting_name == "rate_limit_chat_read" else (60, 60)
    )
    request = _chat_rate_limit_request(method, request_path)

    # Far more than the 5/minute sensitive budget passes before the route's own.
    for _ in range(limit):
        assert await dependency(request) is None

    with pytest.raises(HTTPException) as blocked:
        await dependency(request)

    assert blocked.value.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
@pytest.mark.usefixtures("_strict_sensitive_memory_limits")
async def test_chat_message_reads_and_writes_never_share_a_bucket():
    """GET and POST /chats/{id}/messages share a path but not a budget."""
    path = f"/api/v1/chats/{_CHAT_ID}/messages"
    read = _chat_route_rate_limit("/chats/{chat_id}/messages", "GET")
    write = _chat_route_rate_limit("/chats/{chat_id}/messages", "POST")
    read_request = _chat_rate_limit_request("GET", path)
    write_request = _chat_rate_limit_request("POST", path)

    for _ in range(60):
        assert await write(write_request) is None
    with pytest.raises(HTTPException) as write_blocked:
        await write(write_request)
    assert write_blocked.value.status_code == status.HTTP_429_TOO_MANY_REQUESTS

    # An exhausted write budget leaves the whole read budget untouched.
    for _ in range(120):
        assert await read(read_request) is None
    with pytest.raises(HTTPException) as read_blocked:
        await read(read_request)
    assert read_blocked.value.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("route_path", "method", "request_path"), _CHAT_SENSITIVE_ROUTES
)
async def test_chat_creation_and_admin_removal_keep_the_sensitive_budget(
    monkeypatch, route_path, method, request_path
):
    from app.core.ratelimit.strategies import memory

    monkeypatch.setitem(settings.__dict__, "rate_limit_sensitive_value", "1/minute")
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(memory, "_memory_windows", {})
    dependency = _chat_route_rate_limit(route_path, method)
    request = _chat_rate_limit_request(method, request_path)

    assert await dependency(request) is None
    with pytest.raises(HTTPException) as blocked:
        await dependency(request)

    assert blocked.value.status_code == status.HTTP_429_TOO_MANY_REQUESTS


def test_every_chat_route_has_a_reviewed_rate_limit_tier():
    """A new chat route must be placed in a tier instead of inheriting one."""
    from app.api.chat import router as chat_router

    reviewed = {
        (route_path, method)
        for route_path, method, _ in (
            _CHAT_READ_ROUTES + _CHAT_WRITE_ROUTES + _CHAT_SENSITIVE_ROUTES
        )
    }
    # GET /chats (RATE_LIMIT_CHAT), typing (RATE_LIMIT_CHAT_TYPING) and attachment
    # downloads (RATE_LIMIT_STATIC) keep their own dedicated budgets.
    reviewed |= {
        ("/chats", "GET"),
        ("/chats/{chat_id}/typing", "POST"),
        ("/chats/{chat_id}/attachments/{filename:path}", "GET"),
    }
    routes = {
        (route.path, method)
        for route in chat_router.routes
        for method in getattr(route, "methods", ())
    }

    assert routes == reviewed


@pytest.mark.asyncio
async def test_sensitive_forgot_password_rate_limit(
    async_client, user_factory, monkeypatch
):
    user = await user_factory(email="forgot-rate@example.com")
    payload = {"email": user.email}

    # Simulate rate limit logic from AuthService intentionally failing on 5th try
    call_count = 0

    async def mock_enforce(*args, **kwargs):
        nonlocal call_count
        call_count += 1
        if call_count > 4:
            from app.core.ratelimit.exceptions import RateLimitExceeded
            from app.core.ratelimit.models import RateLimitInfo

            raise RateLimitExceeded(
                RateLimitInfo(allowed=False, remaining=0, retry_after=60)
            )

    monkeypatch.setattr("app.core.ratelimit.enforce_rate_limit", mock_enforce)

    # Bearer token bypasses CSRF middleware
    headers = {"Authorization": "Bearer dummy"}
    for _ in range(4):
        response = await async_client.post(
            "/password/forgot", json=payload, headers=headers
        )
        assert response.status_code == status.HTTP_200_OK

    blocked = await async_client.post("/password/forgot", json=payload, headers=headers)
    assert blocked.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
async def test_rate_limit_memory_backend_blocks_requests():
    app = FastAPI()

    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="memory",
        redis_url="memory://",
        limit=2,
        window_seconds=60,
    )

    @app.get("/ping")
    async def _ping():
        return {"ok": True}

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        first = await client.get("/ping")
        second = await client.get("/ping")
        third = await client.get("/ping")

    assert first.status_code == status.HTTP_200_OK
    assert second.status_code == status.HTTP_200_OK
    assert third.status_code == status.HTTP_429_TOO_MANY_REQUESTS
    assert third.headers.get("Retry-After") is not None


@pytest.mark.asyncio
async def test_middleware_double_failure_503():
    """Lines 119-136: When storage_backend is 'memory' and _check_limit raises,
    the middleware's else branch returns 503 (double failure path).

    The else-branch at line 119 handles non-redis backends: if _check_limit raises
    any exception AND the backend is not 'redis', there's no Redis fallback,
    so the middleware fails-closed with 503 (RZ-27-03).
    """
    import unittest.mock

    import httpx
    from fastapi import FastAPI

    from app.core.ratelimit.middleware import RateLimitMiddleware

    app = FastAPI()
    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="memory",  # non-redis → double-failure else branch
        redis_url="",
        limit=100,
        window_seconds=60,
    )

    @app.get("/boom")
    async def _boom():
        return {"ok": True}

    async def raise_error(self_or_identifier, *args, **kwargs):
        raise OSError("Memory strategy completely failed")

    # Patch at class level so all instances use the failing _check_limit
    with unittest.mock.patch.object(RateLimitMiddleware, "_check_limit", raise_error):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport, base_url="http://testserver"
        ) as client:
            response = await client.get("/boom")

    # Should return 503 (double failure: memory backend failed, no Redis fallback)
    assert response.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert "Service temporarily unavailable" in response.text


@pytest.mark.asyncio
async def test_middleware_redis_fallback_exceeded_log():
    """Lines 113-118: When Redis fallback strategy is also exceeded,
    the middleware logs ERROR 'Rate limit exceeded (fallback-mode)'.

    When storage_backend='redis', _check_limit raises, AND the fallback memory strategy
    also reports rate limit exceeded, the error log at line 114 is triggered.
    """
    import httpx
    from fastapi import FastAPI

    from app.core.ratelimit.middleware import RateLimitMiddleware

    app = FastAPI()
    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="redis",
        redis_url="redis://localhost:6379",
        limit=1,  # Very low limit for fallback (fallback_limit = max(1//2, 1) = 1)
        window_seconds=60,
    )

    @app.get("/limited")
    async def _limited():
        return {"ok": True}

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        # Find and patch _check_limit on the Redis middleware instance
        current = app.middleware_stack
        while current is not None:
            if isinstance(current, RateLimitMiddleware):
                request_count = 0

                async def failing_then_exceeded(identifier, limit, window):
                    nonlocal request_count
                    request_count += 1
                    if request_count <= 2:
                        raise OSError("Redis down")
                    # On 3rd+ call, return exceeded from fallback
                    from app.core.ratelimit.models import RateLimitInfo

                    return RateLimitInfo(allowed=False, remaining=0, retry_after=60)

                current._check_limit = failing_then_exceeded  # type: ignore[method-assign]
                break
            current = getattr(current, "app", None)

        # First call: Redis fails → fallback at 50% limit (1 req/min)
        # Fallback limit = max(1//2, 1) = 1
        resp1 = await client.get("/limited")
        assert resp1.status_code == status.HTTP_200_OK  # 1st fallback allowed

        # Second call: Redis fails → fallback already used → exceeded → 429
        resp2 = await client.get("/limited")
        assert resp2.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
async def test_middleware_head_static_path_returns_200():
    """Lines 75-78: HEAD requests on static-like paths return 200 without calling app.

    When `method == 'HEAD'` AND `_is_static_like_path(path)` is True, the middleware
    returns a 200 response WITHOUT calling the inner app.
    """
    import httpx
    from fastapi import FastAPI

    from app.core.ratelimit.middleware import RateLimitMiddleware

    app = FastAPI()
    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="memory",
        limit=100,
        window_seconds=60,
    )

    @app.head("/static/image.png")
    async def _head_static():
        raise Exception("Inner app should NOT be called for static HEAD")

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        response = await client.head("/static/image.png")
        assert response.status_code == status.HTTP_200_OK


@pytest.mark.asyncio
async def test_sensitive_dependency_memory_backend(monkeypatch):
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(settings, "rate_limit_storage_uri", "memory://")
    ratelimit_module.clear_memory_state()
    ratelimit_module.clear_delay_memory()

    dependency = ratelimit_module.sensitive_route_limit(
        limit=2, window_sec=60, key_prefix="memory-dep"
    )

    app = FastAPI()

    @app.get("/limited", dependencies=[Depends(dependency)])
    async def _limited():
        return {"ok": True}

    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        first = await client.get("/limited")
        second = await client.get("/limited")
        third = await client.get("/limited")

    assert first.status_code == status.HTTP_200_OK
    assert second.status_code == status.HTTP_200_OK
    assert third.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
async def test_sensitive_dependency_memory_backend_resolves_proxy_headers(monkeypatch):
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(settings, "rate_limit_storage_uri", "memory://")
    monkeypatch.setattr(settings, "trusted_proxies", "127.0.0.1")
    ratelimit_module.clear_memory_state()
    ratelimit_module.clear_delay_memory()

    dependency = ratelimit_module.sensitive_route_limit(
        limit=2, window_sec=60, key_prefix="memory-proxy"
    )

    app = FastAPI()

    @app.get("/limited", dependencies=[Depends(dependency)])
    async def _limited():
        return {"ok": True}

    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        first = await client.get(
            "/limited",
            headers={"X-Forwarded-For": " 2001:DB8::1 "},
        )
        second = await client.get(
            "/limited",
            headers={"X-Forwarded-For": "2001:db8::1"},
        )
        third = await client.get(
            "/limited",
            headers={"X-Forwarded-For": "2001:db8::1"},
        )

    assert first.status_code == status.HTTP_200_OK
    assert second.status_code == status.HTTP_200_OK
    assert third.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
async def test_sensitive_dependency_memory_backend_ignores_untrusted_proxy_headers(
    monkeypatch,
):
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    monkeypatch.setattr(settings, "rate_limit_storage_uri", "memory://")
    monkeypatch.setattr(settings, "trusted_proxies", "")
    ratelimit_module.clear_memory_state()
    ratelimit_module.clear_delay_memory()

    dependency = ratelimit_module.sensitive_route_limit(
        limit=2, window_sec=60, key_prefix="memory-untrusted-proxy"
    )

    app = FastAPI()

    @app.get("/limited", dependencies=[Depends(dependency)])
    async def _limited():
        return {"ok": True}

    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        first = await client.get(
            "/limited",
            headers={"X-Forwarded-For": "203.0.113.10"},
        )
        second = await client.get(
            "/limited",
            headers={"X-Forwarded-For": "198.51.100.12"},
        )
        third = await client.get(
            "/limited",
            headers={"X-Forwarded-For": "198.51.100.13"},
        )

    assert first.status_code == status.HTTP_200_OK
    assert second.status_code == status.HTTP_200_OK
    assert third.status_code == status.HTTP_429_TOO_MANY_REQUESTS


@pytest.mark.asyncio
async def test_sensitive_dependency_redis_backend(
    monkeypatch, _scripted_rate_limit_redis_client
):
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "redis")
    monkeypatch.setattr(settings, "rate_limit_storage_uri", "redis://test")

    dependency = ratelimit_module.sensitive_route_limit(
        limit=2, window_sec=60, key_prefix="redis-dep"
    )

    app = FastAPI()

    @app.get("/limited", dependencies=[Depends(dependency)])
    async def _limited():
        return {"ok": True}

    def _fail_check(*args, **kwargs):
        raise AssertionError(
            "Memory limiter should not run when Redis backend is configured"
        )

    monkeypatch.setattr(
        "app.core.ratelimit.strategies.memory.MemorySlidingWindowStrategy.check",
        _fail_check,
    )

    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        first = await client.get("/limited")
        second = await client.get("/limited")
        third = await client.get("/limited")

    assert first.status_code == status.HTTP_200_OK
    assert second.status_code == status.HTTP_200_OK
    assert third.status_code == status.HTTP_429_TOO_MANY_REQUESTS
    assert third.headers.get("Retry-After") is not None


@pytest.mark.asyncio
async def test_sensitive_dependency_redis_backend_forwarded_header(
    monkeypatch, _scripted_rate_limit_redis_client
):
    monkeypatch.setattr(settings, "rate_limit_storage_backend", "redis")
    monkeypatch.setattr(settings, "rate_limit_storage_uri", "redis://test")
    monkeypatch.setattr(settings, "trusted_proxies", "127.0.0.1")

    dependency = ratelimit_module.sensitive_route_limit(
        limit=2, window_sec=60, key_prefix="redis-proxy"
    )

    app = FastAPI()

    @app.get("/limited", dependencies=[Depends(dependency)])
    async def _limited():
        return {"ok": True}

    def _fail_check(*args, **kwargs):
        raise AssertionError(
            "Memory limiter should not run when Redis backend is configured"
        )

    monkeypatch.setattr(
        "app.core.ratelimit.strategies.memory.MemorySlidingWindowStrategy.check",
        _fail_check,
    )

    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        first = await client.get(
            "/limited",
            headers={
                "Forwarded": 'for="[203.0.113.42]:1234";proto=https;by=proxy',
            },
        )
        second = await client.get(
            "/limited",
            headers={
                "Forwarded": 'for="[203.0.113.42]:1234";proto=https;by=proxy',
            },
        )
        third = await client.get(
            "/limited",
            headers={
                "Forwarded": 'for="[203.0.113.42]:1234";proto=https;by=proxy',
            },
        )

    assert first.status_code == status.HTTP_200_OK
    assert second.status_code == status.HTTP_200_OK
    assert third.status_code == status.HTTP_429_TOO_MANY_REQUESTS
    assert third.headers.get("Retry-After") is not None


@pytest.mark.asyncio
async def test_enforce_rate_limit_falls_back_on_redis_error(monkeypatch):
    monkeypatch.setattr("app.core.ratelimit.strategies.memory._memory_windows", {})

    async def failing_redis(*args, **kwargs):
        raise RedisError("unknown command EVAL")

    monkeypatch.setattr(
        "app.core.ratelimit.strategies.redis.RedisSlidingWindowStrategy.check",
        failing_redis,
    )

    await rate_limit.enforce_rate_limit(
        identifier="demo",
        limit=1,
        window_seconds=60,
        strategy=rate_limit.RedisSlidingWindowStrategy("redis://test"),
    )

    with pytest.raises(rate_limit.RateLimitExceeded):
        await rate_limit.enforce_rate_limit(
            identifier="demo",
            limit=1,
            window_seconds=60,
            strategy=rate_limit.RedisSlidingWindowStrategy("redis://test"),
        )


@pytest.mark.asyncio
async def test_rate_limit_middleware_allows_when_redis_fails(monkeypatch):
    app = FastAPI()

    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="redis",
        redis_url="redis://test",  # not actually used
        limit=1,
        window_seconds=60,
    )

    @app.get("/ping")
    async def _ping():
        return {"ok": True}

    async def fail_check(self, identifier, limit=None, window_seconds=None):
        raise RedisError("boom")

    monkeypatch.setattr(RateLimitMiddleware, "_check_limit", fail_check)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        # HIGH-05 (audit 2026-03-11): Test that we now FAIL-CLOSED (429) instead of
        # failing open (200) when Redis is down.
        # The middleware falls back to MemorySlidingWindowStrategy.
        # Since limit is 1, and this is the first request in memory, it might pass,
        # but we want to verify that it's NOT just ignoring the error.
        # We'll hit it twice to ensure the memory fallback blocks it.
        response1 = await client.get("/ping")
        response2 = await client.get("/ping")

        assert response1.status_code == status.HTTP_200_OK
        assert response2.status_code == status.HTTP_429_TOO_MANY_REQUESTS
        # Header is present in memory strategy
        assert "X-RateLimit-Limit" in response1.headers


@hypo_settings(max_examples=25)
@given(
    count=st.integers(min_value=1, max_value=50),
    unit=st.sampled_from(["s", "m", "h", "d"]),  # Valid units in new parser
    separator=st.sampled_from(["/", " per "]),
    leading_ws=st.text(alphabet=" ", min_size=0, max_size=2),
    trailing_ws=st.text(alphabet=" ", min_size=0, max_size=2),
)
def test_parse_rate_limit_accepts_known_units(
    count: int, unit: str, separator: str, leading_ws: str, trailing_ws: str
) -> None:
    fallback = (99, 99)
    value = f"{leading_ws}{count}{separator}{unit}{trailing_ws}"
    parsed = rate_limit.parse_rate_limit(value, fallback=fallback)

    expected_seconds = _TIME_UNITS.get(unit)
    if expected_seconds is None:
        expected_seconds = _TIME_UNITS.get(unit.rstrip("s"))
    assert parsed == (count, expected_seconds)


@hypo_settings(max_examples=25, suppress_health_check=[HealthCheck.filter_too_much])
@given(
    value=st.text().filter(
        lambda raw: not raw or raw.strip().isdigit() or raw.count("/") > 1
    )
)
def test_parse_rate_limit_invalid_returns_fallback(value: str) -> None:
    fallback = (3, 7)
    assert rate_limit.parse_rate_limit(value, fallback=fallback) == fallback


@hypo_settings(
    max_examples=15, suppress_health_check=[HealthCheck.function_scoped_fixture]
)
@given(identifier=st.text(min_size=1, max_size=12).filter(lambda s: ":" not in s))
@pytest.mark.asyncio
async def test_check_rate_limit_blocks_after_limit(
    identifier: str, _rate_limit_redis_client, monkeypatch
):
    # Clear redis AND in-memory state between hypothesis iterations
    await _rate_limit_redis_client.flushall()
    from app.core.ratelimit import clear_memory_state
    from app.core.ratelimit.strategies import base as rate_limit_base

    clear_memory_state()
    monkeypatch.setattr(rate_limit_base, "_shared_clients", {})
    monkeypatch.setattr(rate_limit_base, "_shared_clients_guard", threading.Lock())

    namespace = "prop"
    limit = 2
    window = 60

    for _ in range(limit):
        allowed = await rate_limit.get_default_strategy(namespace).check(
            key=identifier,
            limit=limit,
            window_seconds=window,
        )
        assert allowed.allowed

    blocked = await rate_limit.get_default_strategy(namespace).check(
        key=identifier,
        limit=limit,
        window_seconds=window,
    )

    assert blocked.allowed is False
    assert blocked.remaining == 0


@pytest.mark.asyncio
async def test_rate_limit_per_endpoint_limits():
    """Test that different endpoints get different rate limits."""
    app = FastAPI()

    # Create custom endpoint limits for testing
    custom_limits = (
        EndpointRateLimit("/auth/login", 2, 60),  # Strict: 2/min
        EndpointRateLimit("/api/", 5, 60),  # Medium: 5/min
    )

    app.add_middleware(
        RateLimitMiddleware,
        storage_backend="memory",
        redis_url="memory://",
        limit=10,  # Default: 10/min
        window_seconds=60,
        endpoint_limits=custom_limits,
    )

    @app.post("/auth/login")
    async def _login():
        return {"ok": True}

    @app.get("/api/data")
    async def _api_data():
        return {"data": []}

    @app.get("/other")
    async def _other():
        return {"other": True}

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        # Auth endpoint should be blocked after 2 requests
        for i in range(2):
            resp = await client.post("/auth/login")
            assert resp.status_code == 200, f"Auth request {i + 1} should succeed"
            assert resp.headers.get("X-RateLimit-Limit") == "2"

        blocked_auth = await client.post("/auth/login")
        assert blocked_auth.status_code == 429, "Auth endpoint should be blocked"

        # API endpoint should still work (different limit)
        for i in range(5):
            resp = await client.get("/api/data")
            assert resp.status_code == 200, f"API request {i + 1} should succeed"
            assert resp.headers.get("X-RateLimit-Limit") == "5"

        blocked_api = await client.get("/api/data")
        assert blocked_api.status_code == 429, "API endpoint should be blocked"

        # /other uses default limit (10/min) - should still work
        for i in range(5):
            resp = await client.get("/other")
            assert resp.status_code == 200, f"Other request {i + 1} should succeed"
            assert resp.headers.get("X-RateLimit-Limit") == "10"


@pytest.mark.asyncio
async def test_fastapi_ratelimit_additional_coverage(monkeypatch):
    from unittest.mock import patch

    # 1. Test resolved_limit <= 0 or resolved_window <= 0
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    dependency = ratelimit_module.sensitive_route_limit(limit=0, window_sec=60)
    app = FastAPI()

    @app.get("/test-zero-limit", dependencies=[Depends(dependency)])
    async def _test_zero():
        return {"ok": True}

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver"
    ) as client:
        resp = await client.get("/test-zero-limit")
        assert resp.status_code == 200

    # 2. Test user_id extracted from JWT
    with patch(
        "app.core.ratelimit.fastapi.extract_user_id_for_ratelimit",
        return_value="user123",
    ):
        dependency = ratelimit_module.sensitive_route_limit(limit=1, window_sec=60)
        app2 = FastAPI()

        @app2.get("/test-user-limit", dependencies=[Depends(dependency)])
        async def _test_user():
            return {"ok": True}

        transport2 = httpx.ASGITransport(app=app2)
        async with httpx.AsyncClient(
            transport=transport2, base_url="http://testserver"
        ) as client:
            resp1 = await client.get("/test-user-limit")
            assert resp1.status_code == 200

    # 3. Test RedisSlidingWindowStrategy configuration
    from unittest.mock import AsyncMock, MagicMock

    monkeypatch.setattr(settings, "rate_limit_storage_backend", "redis")
    monkeypatch.setattr(settings, "rate_limit_storage_uri", "redis://localhost:6379/0")
    with patch("app.core.ratelimit.fastapi._get_redis_strategy") as mock_redis_strategy:
        mock_instance = MagicMock()
        mock_instance.check = AsyncMock(
            return_value=ratelimit_module.RateLimitInfo(
                allowed=True, remaining=1, retry_after=0
            )
        )
        mock_redis_strategy.return_value = mock_instance
        dependency = ratelimit_module.sensitive_route_limit(limit=1, window_sec=60)
        app3 = FastAPI()

        @app3.get("/test-redis-limit", dependencies=[Depends(dependency)])
        async def _test_redis():
            return {"ok": True}

        transport3 = httpx.ASGITransport(app=app3)
        async with httpx.AsyncClient(
            transport=transport3, base_url="http://testserver"
        ) as client:
            await client.get("/test-redis-limit")
            mock_redis_strategy.assert_called_once_with("redis://localhost:6379/0")

    # 4. Test RateLimitStorageUnavailable propagation
    from app.core.ratelimit.exceptions import RateLimitStorageUnavailable

    monkeypatch.setattr(settings, "rate_limit_storage_backend", "memory")
    with patch(
        "app.core.ratelimit.fastapi.enforce_rate_limit",
        side_effect=RateLimitStorageUnavailable("Storage offline"),
    ):
        dependency = ratelimit_module.sensitive_route_limit(limit=1, window_sec=60)
        app4 = FastAPI()

        @app4.get("/test-unavailable-limit", dependencies=[Depends(dependency)])
        async def _test_unavailable():
            return {"ok": True}

        transport4 = httpx.ASGITransport(app=app4)
        async with httpx.AsyncClient(
            transport=transport4, base_url="http://testserver"
        ) as client:
            with pytest.raises(RateLimitStorageUnavailable):
                await client.get("/test-unavailable-limit")

    # 5. Test get_progressive_delay_tracker settings exception
    with patch("app.core.ratelimit.fastapi.settings", new=None):
        tracker = ratelimit_module.get_progressive_delay_tracker()
        assert tracker._redis_url is None

    # 6. Test rate limit disabled
    monkeypatch.setattr(settings, "rate_limit_enabled", False)
    dependency = ratelimit_module.sensitive_route_limit(limit=1, window_sec=60)
    app5 = FastAPI()

    @app5.get("/test-disabled-limit", dependencies=[Depends(dependency)])
    async def _test_disabled():
        return {"ok": True}

    transport5 = httpx.ASGITransport(app=app5)
    async with httpx.AsyncClient(
        transport=transport5, base_url="http://testserver"
    ) as client:
        resp = await client.get("/test-disabled-limit")
        assert resp.status_code == 200


# ---------------------------------------------------------------------------
# resolve_client_ip — trusted proxy paths (covers lines 100-116 in utils.py)
# ---------------------------------------------------------------------------


def test_resolve_client_ip_trusted_proxy_x_forwarded_for(monkeypatch):
    """Lines 100-108: When client IP is in trusted_proxies_list, use X-Forwarded-For."""
    from unittest.mock import MagicMock

    from app.core.ratelimit.utils import resolve_client_ip

    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.1"])

    request = MagicMock()
    request.client.host = "10.0.0.1"
    request.headers.get = lambda header, default=None: {
        "X-Forwarded-For": "192.168.1.100, 10.0.0.1",
        "Forwarded": None,
    }.get(header)

    ip = resolve_client_ip(request)
    # Should use the first valid IP from X-Forwarded-For
    assert ip == "192.168.1.100"


def test_resolve_client_ip_trusted_proxy_forwarded_header(monkeypatch):
    """Lines 111-114: When X-Forwarded-For is absent, use RFC 7239 Forwarded header."""
    from unittest.mock import MagicMock

    from app.core.ratelimit.utils import resolve_client_ip

    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.1"])

    request = MagicMock()
    request.client.host = "10.0.0.1"
    request.headers.get = lambda header, default=None: {
        "X-Forwarded-For": None,
        "Forwarded": "for=203.0.113.10;proto=http",
    }.get(header)

    ip = resolve_client_ip(request)
    assert ip == "203.0.113.10"


def test_resolve_client_ip_trusted_proxy_invalid_x_forwarded_for(monkeypatch):
    """Lines 103->111: X-Forwarded-For with no valid IPs falls through to Forwarded header."""
    from unittest.mock import MagicMock

    from app.core.ratelimit.utils import resolve_client_ip

    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.1"])

    request = MagicMock()
    request.client.host = "10.0.0.1"
    # X-Forwarded-For has only invalid IPs
    request.headers.get = lambda header, default=None: {
        "X-Forwarded-For": "not-an-ip, also-invalid",
        "Forwarded": "for=10.0.0.2",
    }.get(header)

    ip = resolve_client_ip(request)
    # Falls through to Forwarded header
    assert ip == "10.0.0.2"


def test_resolve_client_ip_not_trusted(monkeypatch):
    """Line 100: When client IP is NOT in trusted_proxies_list, use direct client IP."""
    from unittest.mock import MagicMock

    from app.core.ratelimit.utils import resolve_client_ip

    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.1"])

    request = MagicMock()
    request.client.host = "192.168.1.50"  # Not in trusted proxies
    request.headers.get = lambda header, default=None: {
        "X-Forwarded-For": "1.2.3.4",
    }.get(header)

    ip = resolve_client_ip(request)
    # Should use the direct client IP, not X-Forwarded-For
    assert ip == "192.168.1.50"


def test_resolve_client_ip_no_client(monkeypatch):
    """Line 94: When request.client is None, uses 'unknown' as client host."""
    from unittest.mock import MagicMock

    from app.core.ratelimit.utils import resolve_client_ip

    monkeypatch.setattr(settings, "trusted_proxies_list", [])

    request = MagicMock()
    request.client = None
    request.headers.get = lambda header, default=None: None

    ip = resolve_client_ip(request)
    assert ip == "unknown"


def _mock_security_module(decode_token_val):
    import sys
    from contextlib import contextmanager
    from types import ModuleType

    @contextmanager
    def _inner():
        original = sys.modules.get("app.auth.security")
        mock_module = ModuleType("app.auth.security")
        mock_module.decode_token = decode_token_val

        class SecurityError(Exception):
            pass

        mock_module.SecurityError = SecurityError
        sys.modules["app.auth.security"] = mock_module
        try:
            yield
        finally:
            if original is not None:
                sys.modules["app.auth.security"] = original
            else:
                sys.modules.pop("app.auth.security", None)

    return _inner()


def test_extract_user_id_for_ratelimit_exception_path():
    """Lines 154-155: Exception in decode_token returns None (fail-closed)."""
    from unittest.mock import MagicMock

    from app.core.ratelimit.utils import extract_user_id_for_ratelimit

    request = MagicMock()
    request.headers.get = lambda header, default="": "Bearer sometoken"
    request.cookies.get = lambda header: None

    def raise_exc(token):
        raise Exception("JWT error")

    with _mock_security_module(raise_exc):
        result = extract_user_id_for_ratelimit(request)
    assert result is None


def test_extract_user_id_for_ratelimit_from_cookie():
    """Lines 142-153: Falls back to cookie when no Authorization header."""
    from unittest.mock import MagicMock

    from app.core.ratelimit.utils import extract_user_id_for_ratelimit

    request = MagicMock()
    request.headers.get = lambda header, default="": ""  # No auth header
    request.cookies.get = lambda header: "cookie_token"

    user_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "ratelimit-cookie-user"))
    with _mock_security_module(lambda token: {"sub": user_id}):
        result = extract_user_id_for_ratelimit(request)
    assert result == user_id


def test_extract_user_id_for_ratelimit_none_sub():
    """Line 153: When sub is None or empty, returns None."""
    from unittest.mock import MagicMock

    from app.core.ratelimit.utils import extract_user_id_for_ratelimit

    request = MagicMock()
    request.headers.get = lambda header, default="": "Bearer token"
    request.cookies.get = lambda header: None

    with _mock_security_module(lambda token: {"sub": None}):
        result = extract_user_id_for_ratelimit(request)
    assert result is None


@pytest.mark.asyncio
async def test_sensitive_login_lockout_alone_answers_423_within_limiter_budget(
    async_client, user_factory, db_session, monkeypatch
):
    """AUD-229 negative control: with the default lockout, the fifth failure is 423."""
    import uuid
    from unittest.mock import AsyncMock

    typed_value = "ValidPass123!"
    user = await user_factory(
        email=f"login-lockout-{uuid.uuid4().hex[:8]}@example.com",
        hashed_password=await get_password_hash(typed_value),
    )
    wrong_value = "wrong-attempt-value"
    data = {"username": user.email, "password": wrong_value}
    headers = {"Content-Type": "application/x-www-form-urlencoded"}

    ratelimit_module.clear_memory_state()
    ratelimit_module.clear_delay_memory()
    monkeypatch.setattr(
        "app.services.audit_service.AuditService.log", lambda *args, **kwargs: None
    )
    monkeypatch.setattr("app.tasks.email.send_lockout_alert.kick", AsyncMock())

    for _ in range(4):
        response = await async_client.post("/auth/login", data=data, headers=headers)
        assert response.status_code == status.HTTP_401_UNAUTHORIZED

    blocked = await async_client.post("/auth/login", data=data, headers=headers)
    assert blocked.status_code == status.HTTP_423_LOCKED


@pytest.mark.asyncio
async def test_cancelled_rate_limit_probe_releases_half_open_admission(monkeypatch):
    import asyncio

    from app.core.ratelimit import logic as rate_limit_logic
    from app.core.ratelimit.circuit_breaker import (
        CircuitState,
        RedisCircuitBreaker,
    )

    breaker = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=30.0)
    breaker.record_failure()
    breaker._last_failure_time = -1_000_000.0
    assert breaker.state is CircuitState.HALF_OPEN

    entered = asyncio.Event()

    class BlockingStrategy:
        async def check(self, key, limit, window_seconds):
            entered.set()
            await asyncio.Event().wait()

    monkeypatch.setattr(rate_limit_logic, "get_circuit_breaker", lambda: breaker)
    monkeypatch.setattr(
        rate_limit_logic, "_get_redis_strategy", lambda _redis_url: BlockingStrategy()
    )

    request = asyncio.create_task(
        rate_limit_logic.check_rate_limit(
            identifier="cancelled-probe",
            limit=10,
            window_seconds=60,
            redis_url="redis://test",
        )
    )
    await asyncio.wait_for(entered.wait(), timeout=2)
    request.cancel()

    with pytest.raises(asyncio.CancelledError):
        await request

    assert breaker.state is CircuitState.OPEN
    assert breaker.allow_request() is False


@pytest.mark.asyncio
async def test_unexpected_rate_limit_probe_error_releases_half_open_admission(
    monkeypatch,
):
    from app.core.ratelimit import logic as rate_limit_logic
    from app.core.ratelimit.circuit_breaker import CircuitState, RedisCircuitBreaker
    from app.core.ratelimit.exceptions import RateLimitStorageUnavailable

    monkeypatch.setattr(rate_limit_logic.settings, "rate_limit_enabled", True)
    breaker = RedisCircuitBreaker(failure_threshold=1, recovery_timeout=30.0)
    breaker.record_failure()
    breaker._last_failure_time = -1_000_000.0
    assert breaker.state is CircuitState.HALF_OPEN

    class FailingStrategy:
        async def check(self, key, limit, window_seconds):
            raise RateLimitStorageUnavailable("storage unavailable")

    monkeypatch.setattr(rate_limit_logic, "get_circuit_breaker", lambda: breaker)
    monkeypatch.setattr(
        rate_limit_logic, "_get_redis_strategy", lambda _redis_url: FailingStrategy()
    )

    with pytest.raises(RateLimitStorageUnavailable, match="storage unavailable"):
        await rate_limit_logic.check_rate_limit(
            identifier="unexpected-probe-error",
            limit=10,
            window_seconds=60,
            redis_url="redis://test",
        )

    assert breaker.state is CircuitState.OPEN
