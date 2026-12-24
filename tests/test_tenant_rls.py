"""Unit and integration tests for Multi-Tenant RLS, TenantContextMiddleware, and SpiceDB ReBAC."""

from __future__ import annotations

import hashlib
import hmac
import uuid
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from authzed.api.v1 import CheckPermissionResponse
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
from structlog.contextvars import clear_contextvars, get_contextvars

from app.auth.rbac import PermissionChecker
from app.core.db.listeners import set_pg_tenant_context
from app.core.middleware.tenant import TenantContextMiddleware
from app.core.tenant import (
    bypass_rls_ctx,
    get_bypass_rls,
    get_current_tenant,
    set_bypass_rls,
    set_current_tenant,
    tenant_id_ctx,
)
from app.models.tenant import Tenant


def test_tenant_context_vars() -> None:
    """Test tenant_id_ctx and bypass_rls_ctx setting and getting."""
    set_current_tenant("tenant-123")
    assert get_current_tenant() == "tenant-123"

    set_bypass_rls(True)
    assert get_bypass_rls() is True

    set_bypass_rls(False)
    assert get_bypass_rls() is False

    set_current_tenant(None)


def test_tenant_context_middleware() -> None:
    """Only gateway-signed tenant identity may populate RLS context."""
    internal_secret = "tenant-middleware-test-secret"  # pragma: allowlist secret
    app = FastAPI()
    app.add_middleware(
        TenantContextMiddleware,
        internal_hmac_secret=internal_secret,
    )

    @app.get("/test-tenant")
    async def sample_endpoint(request: Request) -> dict[str, str]:
        return {
            "tenant_id": get_current_tenant(),
            "state_tenant_id": request.state.tenant_id,
        }

    client = TestClient(app)
    valid_uuid = str(uuid.uuid4())
    unsigned_response = client.get("/test-tenant", headers={"X-Tenant-ID": valid_uuid})

    assert unsigned_response.status_code == 200
    assert unsigned_response.json()["tenant_id"] == ""
    assert unsigned_response.json()["state_tenant_id"] == ""
    assert unsigned_response.headers.get("x-tenant-id") is None

    user_id = str(uuid.uuid4())
    session_id = str(uuid.uuid4())
    signature = hmac.new(
        internal_secret.encode(),
        f"{user_id}:{session_id}:{valid_uuid}".encode(),
        hashlib.sha256,
    ).hexdigest()
    response = client.get(
        "/test-tenant",
        headers={
            "X-User-ID": user_id,
            "X-Session-ID": session_id,
            "X-Tenant-ID": valid_uuid,
            "X-Internal-Signature": signature,
        },
    )

    assert response.status_code == 200
    assert response.json()["tenant_id"] == valid_uuid
    assert response.json()["state_tenant_id"] == valid_uuid
    assert response.headers.get("x-tenant-id") == valid_uuid

    forged_response = client.get(
        "/test-tenant",
        headers={
            "X-User-ID": user_id,
            "X-Session-ID": session_id,
            "X-Tenant-ID": valid_uuid,
            "X-Internal-Signature": "forged-signature",
        },
    )
    assert forged_response.status_code == 200
    assert forged_response.json()["tenant_id"] == ""
    assert forged_response.json()["state_tenant_id"] == ""
    assert forged_response.headers.get("x-tenant-id") is None

    response_invalid = client.get(
        "/test-tenant", headers={"X-Tenant-ID": "non-uuid-tenant-slug"}
    )
    assert response_invalid.status_code == 200
    assert response_invalid.json()["tenant_id"] == ""
    assert response_invalid.json()["state_tenant_id"] == ""
    assert response_invalid.headers.get("x-tenant-id") is None


def test_tenant_context_middleware_without_secret_fails_closed() -> None:
    app = FastAPI()
    app.add_middleware(TenantContextMiddleware)

    @app.get("/test-tenant")
    async def sample_endpoint(request: Request) -> dict[str, str]:
        return {
            "tenant_id": get_current_tenant(),
            "state_tenant_id": request.state.tenant_id,
        }

    client = TestClient(app)
    assert client.get("/test-tenant").json()["tenant_id"] == ""

    response = client.get(
        "/test-tenant",
        headers={
            "X-User-ID": str(uuid.uuid4()),
            "X-Session-ID": str(uuid.uuid4()),
            "X-Tenant-ID": str(uuid.uuid4()),
            "X-Internal-Signature": "synthetic-signature",
        },
    )
    assert response.status_code == 200
    assert response.json() == {"tenant_id": "", "state_tenant_id": ""}
    assert response.headers.get("x-tenant-id") is None


def test_pg_tenant_context_listener_sqlite() -> None:
    """Test set_pg_tenant_context listener skips non-PostgreSQL dialects safely."""
    mock_conn = MagicMock()
    mock_conn.dialect.name = "sqlite"

    # Should exit immediately without executing SQL for SQLite
    set_pg_tenant_context(None, None, mock_conn)
    mock_conn.execute.assert_not_called()


def test_pg_tenant_context_listener_postgresql() -> None:
    """Test set_pg_tenant_context listener executes valid PostgreSQL SQL statements."""
    mock_conn = MagicMock()
    mock_conn.dialect.name = "postgresql"

    # 1. Test default empty tenant context
    set_current_tenant(None)
    set_bypass_rls(False)
    set_pg_tenant_context(None, None, mock_conn)

    assert mock_conn.execute.call_count == 1
    executed_sqls = [str(call.args[0]) for call in mock_conn.execute.call_args_list]
    assert executed_sqls == ["SELECT set_config('app.current_tenant', '', true);"]
    for sql in executed_sqls:
        assert "RESET LOCAL" not in sql

    # 2. Test active tenant ID context
    mock_conn.reset_mock()
    set_current_tenant("tenant-guu-789")
    try:
        set_pg_tenant_context(None, None, mock_conn)
        assert mock_conn.execute.call_count == 1
        call_args = mock_conn.execute.call_args
        assert "SELECT set_config('app.current_tenant', :tenant_id, true);" in str(
            call_args[0][0]
        )
        assert call_args[0][1] == {"tenant_id": "tenant-guu-789"}
    finally:
        set_current_tenant(None)

    # 3. A bypass-scoped session writes nothing: the flag is not a database privilege,
    # and privileged access comes only from ue_rls_bypass membership.
    mock_conn.reset_mock()
    set_bypass_rls(True)
    try:
        set_pg_tenant_context(None, None, mock_conn)
        mock_conn.execute.assert_not_called()
    finally:
        set_bypass_rls(False)


def test_pg_tenant_context_listener_never_writes_the_bypass_guc() -> None:
    """No scope, tenant or bypass, makes the listener set app.bypass_rls."""
    mock_conn = MagicMock()
    mock_conn.dialect.name = "postgresql"
    scopes = (
        (None, False),
        ("tenant-guu-789", False),
        (None, True),
        ("tenant-guu-789", True),
    )
    try:
        for tenant, bypass in scopes:
            mock_conn.reset_mock()
            set_current_tenant(tenant)
            set_bypass_rls(bypass)
            set_pg_tenant_context(None, None, mock_conn)
            for call in mock_conn.execute.call_args_list:
                assert "app.bypass_rls" not in str(call.args[0])
    finally:
        set_current_tenant(None)
        set_bypass_rls(False)


def test_tenant_model_creation() -> None:
    """Test Tenant model initialization."""
    tenant = Tenant(
        name="State University of Management",
        slug="guu",
        domain="guu.ru",
        is_active=True,
    )
    assert tenant.name == "State University of Management"
    assert tenant.slug == "guu"
    assert tenant.domain == "guu.ru"
    assert tenant.is_active is True


@pytest.mark.asyncio
async def test_spicedb_permission_checker_tenant_campus() -> None:
    """Test SpiceDB PermissionChecker check_tenant_permission and check_campus_permission with genuine mocks."""
    from app.auth.rbac import _spicedb_breaker

    await _spicedb_breaker.reset()
    mock_channel = MagicMock()
    checker = PermissionChecker(mock_channel)

    user_id = str(uuid.uuid4())
    tenant_id = str(uuid.uuid4())
    campus_id = str(uuid.uuid4())

    with patch("authzed.api.v1.PermissionsServiceStub") as mock_stub_cls:
        mock_stub = mock_stub_cls.return_value
        # Case A: Permission Granted
        mock_stub.CheckPermission = AsyncMock(
            return_value=CheckPermissionResponse(
                permissionship=CheckPermissionResponse.PERMISSIONSHIP_HAS_PERMISSION
            )
        )

        has_tenant_perm = await checker.check_tenant_permission(
            tenant_id, "view", user_id
        )
        assert has_tenant_perm is True
        mock_stub.CheckPermission.assert_called_once()
        req = mock_stub.CheckPermission.call_args[0][0]
        assert req.resource.object_type == "tenant"
        assert req.resource.object_id == tenant_id
        assert req.permission == "view"
        assert req.subject.object.object_type == "user"
        assert req.subject.object.object_id == user_id

        mock_stub.CheckPermission.reset_mock()

        has_campus_perm = await checker.check_campus_permission(
            campus_id, "view", user_id, tenant_id=tenant_id
        )
        assert has_campus_perm is True
        mock_stub.CheckPermission.assert_called_once()
        req_campus = mock_stub.CheckPermission.call_args[0][0]
        assert req_campus.resource.object_type == "campus"
        assert req_campus.resource.object_id == campus_id
        assert req_campus.permission == "view"

        # Case B: Permission Denied
        mock_stub.CheckPermission = AsyncMock(
            return_value=CheckPermissionResponse(
                permissionship=CheckPermissionResponse.PERMISSIONSHIP_NO_PERMISSION
            )
        )

        has_tenant_perm_denied = await checker.check_tenant_permission(
            tenant_id, "edit", user_id
        )
        assert has_tenant_perm_denied is False

        has_campus_perm_denied = await checker.check_campus_permission(
            campus_id, "edit", user_id
        )
        assert has_campus_perm_denied is False


@pytest.mark.asyncio
async def test_tenant_middleware_passes_non_http_scope_through_unchanged() -> None:
    seen: list[tuple[dict[str, object], object, object]] = []

    async def inner(scope, receive, send) -> None:
        seen.append((scope, receive, send))

    async def receive() -> dict[str, object]:
        return {"type": "lifespan.startup"}

    async def send(_message: dict[str, object]) -> None:
        return None

    middleware = TenantContextMiddleware(inner, mvp_tenant_id=uuid.uuid4())
    scope: dict[str, object] = {"type": "lifespan"}
    t_token = tenant_id_ctx.set("outer-tenant")
    b_token = bypass_rls_ctx.set(True)
    try:
        await middleware(scope, receive, send)
        assert seen == [(scope, receive, send)]
        assert "state" not in scope
        assert tenant_id_ctx.get() == "outer-tenant"
        assert bypass_rls_ctx.get() is True
    finally:
        bypass_rls_ctx.reset(b_token)
        tenant_id_ctx.reset(t_token)


@pytest.mark.asyncio
@pytest.mark.parametrize("use_mvp", [False, True])
@pytest.mark.parametrize("include_headers_key", [True, False])
@pytest.mark.parametrize("fail_downstream", [False, True])
async def test_tenant_middleware_forwards_receive_sets_response_header_and_restores_context(
    use_mvp: bool,
    include_headers_key: bool,
    fail_downstream: bool,
) -> None:
    signing_key = uuid.uuid4().hex
    tenant_id = str(uuid.uuid4())
    user_id = str(uuid.uuid4())
    session_id = str(uuid.uuid4())
    signature = hmac.new(
        signing_key.encode(),
        f"{user_id}:{session_id}:{tenant_id}".encode(),
        hashlib.sha256,
    ).hexdigest()

    sent: list[dict[str, object]] = []
    received: list[dict[str, object]] = []
    observed_inside: dict[str, object] = {}

    async def inner(scope, receive, send) -> None:
        received.append(await receive())
        observed_inside["state_tenant"] = scope["state"]["tenant_id"]
        observed_inside["ctx_tenant"] = get_current_tenant()
        observed_inside["ctx_bypass"] = get_bypass_rls()
        observed_inside["log_tenant"] = get_contextvars().get("tenant_id")
        start_msg: dict[str, object] = {
            "type": "http.response.start",
            "status": 200,
        }
        if include_headers_key:
            start_msg["headers"] = [(b"x-keep", b"1")]
        await send(start_msg)
        await send(
            {
                "type": "http.response.body",
                "body": b"ok",
                "more_body": False,
            }
        )
        if fail_downstream:
            raise RuntimeError("downstream failure")

    async def receive() -> dict[str, object]:
        return {"type": "http.request", "body": b"payload", "more_body": False}

    async def send(message: dict[str, object]) -> None:
        sent.append(message)

    middleware = TenantContextMiddleware(
        inner,
        internal_hmac_secret=signing_key,
        mvp_tenant_id=uuid.UUID(tenant_id) if use_mvp else None,
    )
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/probe",
        "query_string": b"",
        "headers": [
            (b"x-user-id", user_id.encode("ascii")),
            (b"x-session-id", session_id.encode("ascii")),
            (b"x-tenant-id", tenant_id.encode("ascii")),
            (b"x-internal-signature", signature.encode("ascii")),
        ],
    }

    clear_contextvars()
    t_token = tenant_id_ctx.set("previous-tenant")
    b_token = bypass_rls_ctx.set(True)
    try:
        if fail_downstream:
            with pytest.raises(RuntimeError, match="downstream failure"):
                await middleware(scope, receive, send)
        else:
            await middleware(scope, receive, send)

        assert received == [
            {"type": "http.request", "body": b"payload", "more_body": False}
        ]
        assert observed_inside == {
            "state_tenant": tenant_id,
            "ctx_tenant": tenant_id,
            "ctx_bypass": False,
            "log_tenant": tenant_id,
        }
        expected_headers = [(b"x-tenant-id", tenant_id.encode("ascii"))]
        if include_headers_key:
            expected_headers = [
                (b"x-keep", b"1"),
                (b"x-tenant-id", tenant_id.encode("ascii")),
            ]
        assert sent == [
            {
                "type": "http.response.start",
                "status": 200,
                "headers": expected_headers,
            },
            {
                "type": "http.response.body",
                "body": b"ok",
                "more_body": False,
            },
        ]
        assert tenant_id_ctx.get() == "previous-tenant"
        assert bypass_rls_ctx.get() is True
        assert "tenant_id" not in get_contextvars()
    finally:
        bypass_rls_ctx.reset(b_token)
        tenant_id_ctx.reset(t_token)
        clear_contextvars()


@pytest.mark.asyncio
async def test_tenant_middleware_rejects_malformed_identity_and_signature_boundaries() -> (
    None
):
    signing_key = uuid.uuid4().hex
    tenant_id = str(uuid.uuid4())
    user_id = str(uuid.uuid4())
    session_id = str(uuid.uuid4())

    def sign(u: str, s: str, t: str) -> str:
        return hmac.new(
            signing_key.encode(), f"{u}:{s}:{t}".encode(), hashlib.sha256
        ).hexdigest()

    cases: list[tuple[str, list[tuple[bytes, bytes]], str]] = [
        (
            "missing-user-id",
            [
                (b"x-session-id", session_id.encode("ascii")),
                (b"x-tenant-id", tenant_id.encode("ascii")),
                (
                    b"x-internal-signature",
                    sign("", session_id, tenant_id).encode("ascii"),
                ),
            ],
            "",
        ),
        (
            "missing-session-id",
            [
                (b"x-user-id", user_id.encode("ascii")),
                (b"x-tenant-id", tenant_id.encode("ascii")),
                (b"x-internal-signature", sign(user_id, "", tenant_id).encode("ascii")),
            ],
            "",
        ),
        (
            "colon-in-user-id",
            [
                (b"x-user-id", b"user:extra"),
                (b"x-session-id", session_id.encode("ascii")),
                (b"x-tenant-id", tenant_id.encode("ascii")),
                (
                    b"x-internal-signature",
                    sign("user:extra", session_id, tenant_id).encode("ascii"),
                ),
            ],
            "",
        ),
        (
            "colon-in-session-id",
            [
                (b"x-user-id", user_id.encode("ascii")),
                (b"x-session-id", b"sess:extra"),
                (b"x-tenant-id", tenant_id.encode("ascii")),
                (
                    b"x-internal-signature",
                    sign(user_id, "sess:extra", tenant_id).encode("ascii"),
                ),
            ],
            "",
        ),
        (
            "sig-len-63",
            [
                (b"x-user-id", user_id.encode("ascii")),
                (b"x-session-id", session_id.encode("ascii")),
                (b"x-tenant-id", tenant_id.encode("ascii")),
                (
                    b"x-internal-signature",
                    sign(user_id, session_id, tenant_id)[:63].encode("ascii"),
                ),
            ],
            "",
        ),
        (
            "sig-len-65",
            [
                (b"x-user-id", user_id.encode("ascii")),
                (b"x-session-id", session_id.encode("ascii")),
                (b"x-tenant-id", tenant_id.encode("ascii")),
                (
                    b"x-internal-signature",
                    (sign(user_id, session_id, tenant_id) + "0").encode("ascii"),
                ),
            ],
            "",
        ),
        (
            "sig-non-ascii-64",
            [
                (b"x-user-id", user_id.encode("ascii")),
                (b"x-session-id", session_id.encode("ascii")),
                (b"x-tenant-id", tenant_id.encode("ascii")),
                (b"x-internal-signature", b"\xe9" * 64),
            ],
            "",
        ),
        (
            "tenant-truncated-over-64",
            [
                (b"x-user-id", user_id.encode("ascii")),
                (b"x-session-id", session_id.encode("ascii")),
                (b"x-tenant-id", (tenant_id + ("a" * 40)).encode("ascii")),
                (
                    b"x-internal-signature",
                    sign(user_id, session_id, tenant_id).encode("ascii"),
                ),
            ],
            "",
        ),
        (
            "tenant-strips-unsafe-chars",
            [
                (b"x-user-id", user_id.encode("ascii")),
                (b"x-session-id", session_id.encode("ascii")),
                (b"x-tenant-id", f"!{tenant_id}$".encode("ascii")),
                (
                    b"x-internal-signature",
                    sign(user_id, session_id, tenant_id).encode("ascii"),
                ),
            ],
            tenant_id,
        ),
        (
            "empty-tenant-header",
            [
                (b"x-user-id", user_id.encode("ascii")),
                (b"x-session-id", session_id.encode("ascii")),
                (
                    b"x-internal-signature",
                    sign(user_id, session_id, "").encode("ascii"),
                ),
            ],
            "",
        ),
    ]

    observed: dict[str, str] = {}

    async def inner(scope, _receive, _send) -> None:
        observed["state"] = scope["state"]["tenant_id"]
        observed["ctx"] = get_current_tenant()

    async def receive() -> dict[str, object]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(_message: dict[str, object]) -> None:
        return None

    middleware = TenantContextMiddleware(inner, internal_hmac_secret=signing_key)
    for label, headers, expected in cases:
        observed.clear()
        scope = {
            "type": "http",
            "method": "GET",
            "path": "/probe",
            "query_string": b"",
            "headers": headers,
        }
        await middleware(scope, receive, send)
        assert observed == {"state": expected, "ctx": expected}, label
