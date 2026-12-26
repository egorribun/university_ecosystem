"""Operator tenant routing is not client authentication or an RLS bypass."""

from __future__ import annotations

import hashlib
import hmac
from collections.abc import Callable, Iterator
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import update

from app.core import tenant as tenant_module
from app.core.config import settings
from app.core.config.app_gen import AppGeneralSettings
from app.core.middleware.tenant import TenantContextMiddleware
from app.core.tenant import (
    bypass_rls_ctx,
    canonical_tenant_id,
    get_current_tenant,
    invalidate_mvp_tenant_cache,
    require_mvp_tenant,
    tenant_id_ctx,
)
from app.models.tenant import Tenant
from app.services.session_service import SessionService


@pytest.mark.parametrize(
    "headers",
    [
        {"x-user-id": "supplied"},
        {"x-session-id": "supplied"},
        {"x-internal-signature": "invalid"},
        {"authorization": "Bearer malformed"},
        {"authorization": "Basic malformed"},
        {"cookie": "access_token_v2=malformed"},
    ],
)
def test_invalid_supplied_identity_never_becomes_anonymous(
    headers: dict[str, str],
) -> None:
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=uuid4())
    called = []

    @app.get("/probe")
    async def probe() -> dict[str, bool]:
        called.append(True)
        return {"ok": True}

    with TestClient(app) as client:
        response = client.get("/probe", headers=headers)
    assert response.status_code == 401
    assert not called
    if "cookie" in headers:
        assert "Max-Age=0" in response.headers["set-cookie"]


def test_operator_routing_does_not_authenticate_protected_endpoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.api.deps.auth import _resolve_current_user

    tenant = uuid4()
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant)
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=tenant)
    db = MagicMock(execute=AsyncMock())

    @app.get("/protected")
    async def protected(request: Request) -> dict[str, str]:
        assert get_current_tenant() == str(tenant)
        await _resolve_current_user(request, None, db, MagicMock())
        return {"unexpected": "authenticated"}

    with TestClient(app) as client:
        response = client.get("/protected")
    assert response.status_code == 401
    db.execute.assert_not_awaited()


def test_operator_tenant_config_is_explicit_uuid() -> None:
    assert AppGeneralSettings(environment="testing").mvp_tenant_id is None
    tenant = uuid4()
    assert (
        AppGeneralSettings(
            environment="testing", mvp_tenant_id=str(tenant)
        ).mvp_tenant_id
        == tenant
    )
    # An already parsed UUID passes through unchanged.
    assert (
        AppGeneralSettings(environment="testing", mvp_tenant_id=tenant).mvp_tenant_id
        == tenant
    )
    for invalid in ("university", "not-a-uuid", "123", "0" * 31):
        with pytest.raises(ValidationError):
            AppGeneralSettings(environment="testing", mvp_tenant_id=invalid)


@pytest.mark.parametrize("blank", ["", " ", "\t\n"])
def test_blank_operator_tenant_config_means_not_configured(blank: str) -> None:
    """`.env.example` and the runtime env allowlists ship `MVP_TENANT_ID=` empty.

    Docker Compose passes that empty value into the container, so a blank value is
    the same as an unset one and keeps the fail-closed no-tenant behaviour; the
    production overlay requires a non-empty value (`${MVP_TENANT_ID:?...}`). Anything
    that is not blank must be a UUID (see the test above).
    """
    configured = AppGeneralSettings(environment="testing", mvp_tenant_id=blank)

    assert configured.mvp_tenant_id is None


def test_operator_scope_ignores_unsigned_routing_hint_and_restores_context() -> None:
    tenant, foreign = uuid4(), uuid4()
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=tenant)

    @app.get("/probe")
    async def probe(request: Request) -> dict[str, str]:
        return {"tenant": get_current_tenant(), "state": request.state.tenant_id}

    before = get_current_tenant()
    with TestClient(app) as client:
        response = client.get("/probe", headers={"x-tenant-id": str(foreign)})
    assert response.json() == {"tenant": str(tenant), "state": str(tenant)}
    assert get_current_tenant() == before


def test_signed_foreign_tenant_cannot_switch_operator_scope() -> None:
    tenant, foreign, user, session = (uuid4() for _ in range(4))
    signing_key = uuid4().hex
    app = FastAPI()
    app.add_middleware(
        TenantContextMiddleware, internal_hmac_secret=signing_key, mvp_tenant_id=tenant
    )
    called = []

    @app.get("/probe")
    async def probe() -> dict[str, bool]:
        called.append(True)
        return {"ok": True}

    signature = hmac.new(
        signing_key.encode(), f"{user}:{session}:{foreign}".encode(), hashlib.sha256
    ).hexdigest()
    with TestClient(app) as client:
        response = client.get(
            "/probe",
            headers={
                "x-user-id": str(user),
                "x-session-id": str(session),
                "x-tenant-id": str(foreign),
                "x-internal-signature": signature,
            },
        )
    assert response.status_code == 401
    assert not called


@pytest.mark.asyncio
@pytest.mark.parametrize("active", [True, False])
async def test_session_requires_active_configured_tenant(
    monkeypatch: pytest.MonkeyPatch, active: bool
) -> None:
    tenant = uuid4()
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant)
    db = MagicMock()
    result = MagicMock()
    result.scalar_one_or_none.return_value = tenant if active else None
    db.execute = AsyncMock(return_value=result)
    token = tenant_id_ctx.set(str(tenant))
    try:
        if active:
            assert await require_mvp_tenant(db) == tenant
        else:
            with pytest.raises(HTTPException) as exc:
                await require_mvp_tenant(db)
            assert exc.value.status_code == 503
    finally:
        tenant_id_ctx.reset(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("foreign_scope,bypass", [(True, False), (False, True)])
async def test_scope_mismatch_and_bypass_refused_before_query(
    monkeypatch: pytest.MonkeyPatch, foreign_scope: bool, bypass: bool
) -> None:
    tenant = uuid4()
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant)
    db = MagicMock(execute=AsyncMock())
    t = tenant_id_ctx.set(str(uuid4() if foreign_scope else tenant))
    b = bypass_rls_ctx.set(bypass)
    try:
        with pytest.raises(HTTPException):
            await require_mvp_tenant(db)
        db.execute.assert_not_awaited()
    finally:
        tenant_id_ctx.reset(t)
        bypass_rls_ctx.reset(b)


@pytest.mark.asyncio
@pytest.mark.parametrize("stored", ["configured", "foreign", "missing"])
async def test_token_uses_locked_stored_tenant_not_extra_claim(
    monkeypatch: pytest.MonkeyPatch, stored: str
) -> None:
    tenant, user = uuid4(), uuid4()
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant)
    active = MagicMock()
    active.scalar_one_or_none.return_value = tenant
    locked = MagicMock()
    stored_tenant = (
        tenant if stored == "configured" else uuid4() if stored == "foreign" else None
    )
    locked.one_or_none.return_value = (user, 0, True, stored_tenant)
    db = MagicMock(execute=AsyncMock(side_effect=[active, locked]), commit=AsyncMock())
    repo = SimpleNamespace(db=db, create=AsyncMock(return_value=SimpleNamespace()))
    service = SessionService(SimpleNamespace(sessions=repo))
    mint = MagicMock(return_value="opaque-token")
    monkeypatch.setattr(service, "_mint_jwt", mint)
    monkeypatch.setattr(service, "_enforce_concurrent_limit", AsyncMock())
    monkeypatch.setattr(service, "_sync_to_redis", AsyncMock())
    token = tenant_id_ctx.set(str(tenant))
    try:
        if stored == "configured":
            await service.create_access_token(
                user, extra_claims={"tenant_id": str(uuid4())}
            )
            assert mint.call_args.args[4]["tenant_id"] == str(tenant)
        else:
            with pytest.raises(HTTPException) as exc:
                await service.create_access_token(user)
            assert exc.value.status_code == 401
            assert exc.value.detail == "credentials_invalid"
            repo.create.assert_not_awaited()
            mint.assert_not_called()
    finally:
        tenant_id_ctx.reset(token)


@pytest.mark.asyncio
async def test_metrics_basic_auth_remains_an_independent_protected_surface(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import base64

    import httpx

    from app.core import metrics

    username, password = uuid4().hex, uuid4().hex
    monkeypatch.setattr(settings, "enable_metrics_endpoint", True)
    monkeypatch.setattr(settings, "metrics_basic_auth_username", username)
    monkeypatch.setattr(settings, "metrics_basic_auth_password", password)
    monkeypatch.setattr(settings, "metrics_allowlist", ["127.0.0.1"])
    monkeypatch.setattr(metrics, "refresh_runtime_metrics", AsyncMock())
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=uuid4())
    app.add_api_route("/metrics", metrics.metrics_endpoint, methods=["GET"])
    good = base64.b64encode(f"{username}:{password}".encode()).decode()
    bad = base64.b64encode(f"{username}:incorrect".encode()).decode()
    transport = httpx.ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with httpx.AsyncClient(
        transport=transport, base_url="http://owned.test"
    ) as client:
        assert (
            await client.get("/metrics", headers={"authorization": f"Basic {good}"})
        ).status_code == 200
        rejected = await client.get(
            "/metrics", headers={"authorization": f"Basic {bad}"}
        )
        assert rejected.status_code == 401
        assert rejected.headers["www-authenticate"] == 'Basic realm="Metrics"'
        assert (
            await client.get("/metrics", headers={"authorization": "Basic malformed"})
        ).status_code == 401
        assert (
            await client.get(
                "/metrics",
                headers={"authorization": f"Basic {good}", "x-user-id": "untrusted"},
            )
        ).status_code == 401
    transport = httpx.ASGITransport(app=app, client=("192.0.2.1", 1234))
    async with httpx.AsyncClient(
        transport=transport, base_url="http://owned.test"
    ) as client:
        assert (
            await client.get("/metrics", headers={"authorization": f"Basic {good}"})
        ).status_code == 403


def test_mvp_rejects_mismatched_64_char_hmac_signature() -> None:
    tenant = uuid4()
    app = FastAPI()
    app.add_middleware(
        TenantContextMiddleware,
        internal_hmac_secret=uuid4().hex,
        mvp_tenant_id=tenant,
    )
    called: list[bool] = []

    @app.get("/probe")
    async def probe() -> dict[str, bool]:
        called.append(True)
        return {"ok": True}

    with TestClient(app) as client:
        response = client.get(
            "/probe",
            headers={
                "x-user-id": str(uuid4()),
                "x-session-id": str(uuid4()),
                "x-tenant-id": str(tenant),
                "x-internal-signature": "0" * 64,
            },
        )
    assert response.status_code == 401
    assert not called


def test_mvp_bearer_token_validates_payload_and_checks_tenant_claim(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant = uuid4()
    other_tenant = uuid4()
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=tenant)

    @app.get("/probe")
    async def probe(request: Request) -> dict[str, str]:
        return {"tenant": request.state.tenant_id}

    monkeypatch.setattr(
        "app.services.auth.token_service.decode_token",
        lambda token: {
            "sub": str(uuid4()),
            "jti": str(uuid4()),
            "tenant_id": str(tenant if token == "matching" else other_tenant),
        },
    )

    with TestClient(app) as client:
        ok = client.get("/probe", headers={"authorization": "Bearer matching"})
        denied = client.get("/probe", headers={"authorization": "Bearer foreign"})
    assert ok.status_code == 200
    assert ok.json() == {"tenant": str(tenant)}
    assert denied.status_code == 401


async def _add_tenant(db, *, active: bool = True) -> UUID:
    tenant = Tenant(
        id=uuid4(),
        name=uuid4().hex,
        slug=uuid4().hex,
        domain=f"{uuid4().hex}.test",
        is_active=active,
    )
    db.add(tenant)
    await db.commit()
    return tenant.id


@pytest.fixture
def operator(monkeypatch: pytest.MonkeyPatch) -> Iterator[Callable[[UUID], None]]:
    """Configure one tenant as the operator tenant of the running request."""

    def use(tenant_id: UUID) -> None:
        monkeypatch.setattr(settings, "mvp_tenant_id", tenant_id)
        # The test runs in a context of its own, so the scope dies with it.
        tenant_id_ctx.set(str(tenant_id))

    invalidate_mvp_tenant_cache()
    yield use
    invalidate_mvp_tenant_cache()


class _Database:
    """A real session's answers, seen through another engine binding."""

    def __init__(self, session, **bind) -> None:
        self._session = session
        self.queries = 0
        if bind:
            self.bind = SimpleNamespace(**bind)

    async def execute(self, statement):
        self.queries += 1
        return await self._session.execute(statement)


def _refused_as_unavailable(refused: pytest.ExceptionInfo[HTTPException]) -> None:
    assert refused.value.status_code == 503
    assert refused.value.detail == "Tenant service unavailable"


@pytest.mark.asyncio
async def test_only_an_active_stored_tenant_serves_requests(
    db_session, operator
) -> None:
    active = await _add_tenant(db_session)
    disabled = await _add_tenant(db_session, active=False)

    operator(active)
    assert await require_mvp_tenant(db_session, use_cache=False) == active

    for unusable in (disabled, uuid4()):
        operator(unusable)
        with pytest.raises(HTTPException) as refused:
            await require_mvp_tenant(db_session, use_cache=False)
        _refused_as_unavailable(refused)


@pytest.mark.asyncio
async def test_a_foreign_request_scope_is_told_the_service_is_unavailable(
    db_session, operator
) -> None:
    operator(await _add_tenant(db_session))
    token = tenant_id_ctx.set(str(uuid4()))
    try:
        with pytest.raises(HTTPException) as refused:
            await require_mvp_tenant(db_session)
    finally:
        tenant_id_ctx.reset(token)

    _refused_as_unavailable(refused)


@pytest.mark.asyncio
async def test_a_validated_tenant_is_cached_for_half_a_minute(
    db_session, operator, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = [1000.0]
    monkeypatch.setattr(
        tenant_module, "time", SimpleNamespace(monotonic=lambda: clock[0])
    )
    operator(await _add_tenant(db_session))
    database = _Database(db_session)

    queries = []
    for now in (1000.0, 1029.5, 1030.0, 1030.5):
        clock[0] = now
        await require_mvp_tenant(database, use_cache=True)
        queries.append(database.queries)

    assert queries == [1, 1, 2, 2]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("environment", "queries"), [("testing", 2), ("production", 1)]
)
async def test_the_cache_is_off_in_tests_unless_asked_for(
    db_session, operator, monkeypatch: pytest.MonkeyPatch, environment, queries
) -> None:
    operator(await _add_tenant(db_session))
    database = _Database(db_session)
    monkeypatch.setattr(settings, "environment", environment)

    await require_mvp_tenant(database)
    await require_mvp_tenant(database)

    assert database.queries == queries


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("first", "second", "shared"),
    [
        ({"url": "db://one"}, {"url": "db://one"}, True),
        ({"url": "db://one"}, {"url": "db://two"}, False),
        ({"url": None}, {"url": None}, False),
        ({"name": "one"}, {"name": "two"}, False),
        ({}, {}, True),
    ],
    ids=["same-url", "other-url", "empty-urls", "no-url-at-all", "unbound"],
)
async def test_one_database_never_vouches_for_another(
    db_session, operator, first, second, shared
) -> None:
    operator(await _add_tenant(db_session))
    databases = [_Database(db_session, **first), _Database(db_session, **second)]

    for database in databases:
        await require_mvp_tenant(database, use_cache=True)

    assert [database.queries for database in databases] == [1, 0 if shared else 1]


@pytest.mark.asyncio
async def test_a_tenant_that_disappears_is_forgotten_alone(
    db_session, operator
) -> None:
    kept = await _add_tenant(db_session)
    lost = await _add_tenant(db_session)
    database = _Database(db_session)
    for tenant_id in (kept, lost):
        operator(tenant_id)
        await require_mvp_tenant(database, use_cache=True)
    await db_session.execute(
        update(Tenant).where(Tenant.id == lost).values(is_active=False)
    )
    with pytest.raises(HTTPException):
        await require_mvp_tenant(database, use_cache=False)
    asked = database.queries

    with pytest.raises(HTTPException):
        await require_mvp_tenant(database, use_cache=True)
    assert database.queries == asked + 1
    operator(kept)
    await require_mvp_tenant(database, use_cache=True)
    assert database.queries == asked + 1


@pytest.mark.asyncio
async def test_the_whole_cache_can_be_dropped(db_session, operator) -> None:
    operator(await _add_tenant(db_session))
    database = _Database(db_session)
    await require_mvp_tenant(database, use_cache=True)

    invalidate_mvp_tenant_cache()
    await require_mvp_tenant(database, use_cache=True)

    assert database.queries == 2


@pytest.mark.parametrize("value", ["not-a-uuid", "", None])
def test_an_unusable_tenant_identity_is_named_as_such(value) -> None:
    with pytest.raises(ValueError, match=r"^Invalid tenant identity$"):
        canonical_tenant_id(value)


def test_mvp_accepts_valid_gateway_signed_headers() -> None:
    tenant, user, session = uuid4(), uuid4(), uuid4()
    signing_key = uuid4().hex
    app = FastAPI()
    app.add_middleware(
        TenantContextMiddleware, internal_hmac_secret=signing_key, mvp_tenant_id=tenant
    )

    @app.get("/probe")
    async def probe(request: Request) -> dict[str, str]:
        return {"tenant": request.state.tenant_id}

    signature = hmac.new(
        signing_key.encode(), f"{user}:{session}:{tenant}".encode(), hashlib.sha256
    ).hexdigest()
    with TestClient(app) as client:
        response = client.get(
            "/probe",
            headers={
                "x-user-id": str(user),
                "x-session-id": str(session),
                "x-tenant-id": str(tenant),
                "x-internal-signature": signature,
            },
        )
    assert response.status_code == 200
    assert response.json() == {"tenant": str(tenant)}
    assert response.headers["x-tenant-id"] == str(tenant)


def test_mvp_cookie_precedence_and_clearing_rules(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant = uuid4()
    other_tenant = uuid4()
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=tenant)

    @app.get("/probe")
    async def probe(request: Request) -> dict[str, str]:
        return {"tenant": request.state.tenant_id}

    tokens = {
        "good-cookie": {
            "sub": str(uuid4()),
            "jti": str(uuid4()),
            "tenant_id": str(tenant),
        },
        "good-bearer": {
            "sub": str(uuid4()),
            "jti": str(uuid4()),
            "tenant_id": str(tenant),
        },
        "foreign-cookie": {
            "sub": str(uuid4()),
            "jti": str(uuid4()),
            "tenant_id": str(other_tenant),
        },
    }
    monkeypatch.setattr(
        "app.services.auth.token_service.decode_token",
        lambda token: tokens.get(token),
    )

    with TestClient(app) as client:
        cookie_wins = client.get(
            "/probe",
            headers={
                "cookie": "access_token_v2=good-cookie",
                "authorization": "Bearer invalid",
            },
        )
        assert cookie_wins.status_code == 200
        assert cookie_wins.json() == {"tenant": str(tenant)}

        bad_cookie = client.get(
            "/probe",
            headers={
                "cookie": "access_token_v2=foreign-cookie",
                "authorization": "Bearer good-bearer",
            },
        )
        assert bad_cookie.status_code == 401
        assert bad_cookie.json() == {"detail": "credentials_invalid"}
        assert "Max-Age=0" in bad_cookie.headers["set-cookie"]

        no_cookie = client.get("/probe", headers={"authorization": "Bearer invalid"})
        assert no_cookie.status_code == 401
        assert no_cookie.json() == {"detail": "credentials_invalid"}
        assert "set-cookie" not in no_cookie.headers

        empty_cookie_only = client.get("/probe", headers={"cookie": "access_token_v2="})
        assert empty_cookie_only.status_code == 401
        assert "Max-Age=0" in empty_cookie_only.headers["set-cookie"]

        empty_cookie_with_bearer = client.get(
            "/probe",
            headers={
                "cookie": "access_token_v2=",
                "authorization": "Bearer good-bearer",
            },
        )
        assert empty_cookie_with_bearer.status_code == 200
        assert empty_cookie_with_bearer.json() == {"tenant": str(tenant)}


@pytest.mark.parametrize(
    ("header", "expected_status"),
    [
        ("Bearer", 401),
        ("Bearer    ", 401),
        ("Token good-bearer", 401),
        ("bearer   good-bearer  ", 200),
    ],
)
def test_mvp_authorization_scheme_and_whitespace_rules(
    monkeypatch: pytest.MonkeyPatch,
    header: str,
    expected_status: int,
) -> None:
    tenant = uuid4()
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=tenant)

    @app.get("/probe")
    async def probe() -> dict[str, bool]:
        return {"ok": True}

    monkeypatch.setattr(
        "app.services.auth.token_service.decode_token",
        lambda token: (
            {"sub": str(uuid4()), "jti": str(uuid4()), "tenant_id": str(tenant)}
            if token == "good-bearer"
            else None
        ),
    )

    with TestClient(app) as client:
        response = client.get("/probe", headers={"authorization": header})
    assert response.status_code == expected_status


@pytest.mark.parametrize(
    ("method", "path", "extra_headers"),
    [
        ("POST", "/metrics", {}),
        ("GET", "/metrics/sub", {}),
        ("GET", "/probe", {}),
        ("GET", "/metrics", {"cookie": "access_token_v2=bad"}),
    ],
)
def test_mvp_metrics_basic_auth_exemption_is_strictly_scoped(
    method: str,
    path: str,
    extra_headers: dict[str, str],
) -> None:
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=uuid4())

    @app.api_route("/{full_path:path}", methods=["GET", "POST"])
    async def catch_all() -> dict[str, bool]:
        return {"ok": True}

    headers = {"authorization": "Basic dXNlcjpwYXNz", **extra_headers}
    with TestClient(app) as client:
        response = client.request(method, path, headers=headers)
    assert response.status_code == 401
    if "cookie" in extra_headers:
        assert "Max-Age=0" in response.headers["set-cookie"]


@pytest.mark.parametrize(
    "decoded_payload",
    [
        None,
        {"jti": "jti-only"},
        {"sub": "11111111-1111-1111-1111-111111111111"},
        {"sub": "not-a-uuid", "jti": "jti-1"},
    ],
)
def test_mvp_bearer_token_rejects_missing_or_invalid_claims(
    monkeypatch: pytest.MonkeyPatch,
    decoded_payload: dict[str, str] | None,
) -> None:
    tenant = uuid4()
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware, mvp_tenant_id=tenant)

    @app.get("/probe")
    async def probe() -> dict[str, bool]:
        return {"ok": True}

    payload = (
        None
        if decoded_payload is None
        else {**decoded_payload, "tenant_id": str(tenant)}
    )
    monkeypatch.setattr(
        "app.services.auth.token_service.decode_token",
        lambda _token: payload,
    )

    with TestClient(app) as client:
        response = client.get("/probe", headers={"authorization": "Bearer supplied"})
    assert response.status_code == 401
    assert response.json() == {"detail": "credentials_invalid"}
