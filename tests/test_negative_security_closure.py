"""Behaviour-level regressions for fail-closed security boundaries."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import jwt
import pytest

from app.api.ws import auth as ws_auth
from app.auth.security import decode_token
from app.core.cache_versioning import CacheVersionManager
from app.core.config import settings
from app.core.csrf import _build_signed_token, _verify_signed_token
from app.core.tenant import set_current_tenant, tenant_id_ctx
from app.repositories.news_repository import build_news_cache_key


@pytest.mark.security
@pytest.mark.asyncio
async def test_forged_admin_role_claim_cannot_elevate_student(
    root_client, user_factory
) -> None:
    """The server-side role/permission source must defeat a forged JWT role."""

    password = "NegativeSecurityPass123!"  # pragma: allowlist secret
    from app.auth.security import get_password_hash

    student = await user_factory(
        role="student",
        email="negative-security-student@example.com",
        hashed_password=await get_password_hash(password),
    )
    login = await root_client.post(
        "/api/v1/auth/login",
        data={"username": student.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert login.status_code == 200

    issued_token = login.cookies.get("access_token_v2")
    assert issued_token
    payload = decode_token(issued_token)
    assert payload is not None

    forged_payload = {**payload, "role": "admin"}
    forged_token = jwt.encode(
        forged_payload,
        settings.jwt_signing_active_secret,
        algorithm=settings.algorithm,
        headers={"kid": settings.jwt_signing_active_kid},
    )
    response = await root_client.get(
        "/admin/audit",
        headers={"Authorization": f"Bearer {forged_token}"},
    )

    assert response.status_code == 403


@pytest.mark.security
def test_cache_version_key_separates_tenants() -> None:
    """Tenant context must participate in cache identity, preventing poisoning."""

    manager = CacheVersionManager(prefix="events:list")
    tenant_a_key = manager.build_cache_key(
        locale="en", version="1", tenant_id="tenant-a", page=1
    )
    tenant_b_key = manager.build_cache_key(
        locale="en", version="1", tenant_id="tenant-b", page=1
    )

    assert tenant_a_key != tenant_b_key


@pytest.mark.security
def test_news_repository_cache_key_separates_tenants() -> None:
    """The repository-level news cache must not cross RLS tenant boundaries."""
    tenant_a = set_current_tenant("tenant-a")
    try:
        tenant_a_key = build_news_cache_key(None, skip=0, limit=20)
    finally:
        tenant_id_ctx.reset(tenant_a)

    tenant_b = set_current_tenant("tenant-b")
    try:
        tenant_b_key = build_news_cache_key(None, skip=0, limit=20)
    finally:
        tenant_id_ctx.reset(tenant_b)

    assert tenant_a_key != tenant_b_key


@pytest.mark.security
def test_csrf_token_is_bound_to_the_issuing_session() -> None:
    """A valid token for one session cannot be replayed by another session."""

    secret = b"negative-security-csrf-secret"
    token = _build_signed_token("session-a", secret)

    assert _verify_signed_token(token, "session-a", secret) is True
    assert _verify_signed_token(token, "session-b", secret) is False
    nonce, received_mac = token.rsplit(".", maxsplit=1)
    tampered_first_char = "0" if received_mac[0] != "0" else "1"
    tampered_token = f"{nonce}.{tampered_first_char}{received_mac[1:]}"
    assert _verify_signed_token(tampered_token, "session-a", secret) is False


@pytest.mark.security
@pytest.mark.asyncio
async def test_ws_ticket_replay_is_rejected_after_atomic_consumption(
    monkeypatch,
) -> None:
    """The second validation attempt must fail after the first GETDEL."""

    ticket = "a" * 64
    user_id = str(uuid4())
    expires_at = int((datetime.now(UTC) + timedelta(minutes=1)).timestamp())
    redis = SimpleNamespace(
        getdel=AsyncMock(side_effect=[f"{user_id}:session-jti:{expires_at}", None])
    )
    get_revocation_client = AsyncMock(return_value=redis)
    resolve_user = AsyncMock(return_value=(object(), "session-jti"))
    monkeypatch.setattr(ws_auth, "get_revocation_redis_client", get_revocation_client)
    monkeypatch.setattr(ws_auth, "_resolve_user_from_ids", resolve_user)

    first = await ws_auth.get_user_from_ticket(ticket)
    second = await ws_auth.get_user_from_ticket(ticket)

    assert first[0] is not None
    assert first[1] == "session-jti"
    assert second == (None, None)
    assert redis.getdel.await_count == 2
    resolve_user.assert_awaited_once_with(user_id, "session-jti")
