"""Tenant context Management for Multi-Tenancy and Row Level Security (RLS)."""

from __future__ import annotations

import threading
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar, Token
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from app.core.protocols import AsyncDatabaseSession

tenant_id_ctx: ContextVar[str] = ContextVar("tenant_id_ctx", default="")
bypass_rls_ctx: ContextVar[bool] = ContextVar("bypass_rls_ctx", default=False)

_MVP_TENANT_CACHE_TTL_SECONDS: float = 30.0
_mvp_tenant_cache: dict[tuple[uuid.UUID, str], float] = {}
_mvp_tenant_cache_lock = threading.Lock()


def invalidate_mvp_tenant_cache(tenant_id: uuid.UUID | None = None) -> None:
    """Clear cached active MVP tenant validations (all or for one tenant_id)."""
    with _mvp_tenant_cache_lock:
        if tenant_id is None:
            _mvp_tenant_cache.clear()
            return
        for key in [k for k in _mvp_tenant_cache if k[0] == tenant_id]:
            _mvp_tenant_cache.pop(key, None)


def _tenant_cache_bind_key(db: AsyncDatabaseSession) -> str:
    bind = getattr(db, "bind", None)
    if bind is None:
        return "default"
    url = getattr(bind, "url", None)
    return str(url) if url is not None else str(id(bind))


def set_current_tenant(tenant_id: str | uuid.UUID | None) -> Token[str]:
    """Set current tenant ID for the asyncio task context."""
    val = str(tenant_id) if tenant_id is not None else ""
    return tenant_id_ctx.set(val)


def get_current_tenant() -> str:
    """Get current tenant ID from the asyncio task context."""
    return tenant_id_ctx.get()


def canonical_tenant_id(value: object) -> str:
    """Validate durable tenant authority without arbitrary string coercion."""
    if not isinstance(value, str) or not value:
        raise ValueError("Invalid tenant identity")
    try:
        return str(uuid.UUID(value))
    except ValueError:
        raise ValueError("Invalid tenant identity") from None


def capture_tenant_id() -> str | None:
    """Snapshot trusted scope only; RLS bypass is never transferable."""
    tenant_id = get_current_tenant()
    return None if tenant_id == "" else canonical_tenant_id(tenant_id)


def set_bypass_rls(bypass: bool) -> Token[bool]:
    """Set RLS bypass flag for super-admin or system tasks."""
    return bypass_rls_ctx.set(bypass)


def get_bypass_rls() -> bool:
    """Get RLS bypass flag from context."""
    return bypass_rls_ctx.get()


@contextmanager
def maintenance_tenant_scope() -> Iterator[None]:
    """Give a background job that opens its own session a row-level-security scope.

    A session without tenant context sees no rows of the FORCE ROW LEVEL SECURITY
    tables, so the job silently does nothing. Bind the configured MVP tenant; with
    none configured, run as an RLS bypass (the database role decides whether that
    grants access). A caller that already set a tenant or a bypass keeps it.
    """
    from app.core.config import settings

    tenant_token: Token[str] | None = None
    bypass_token: Token[bool] | None = None
    if not get_current_tenant() and not get_bypass_rls():
        if settings.mvp_tenant_id is not None:
            tenant_token = set_current_tenant(settings.mvp_tenant_id)
        else:
            bypass_token = set_bypass_rls(True)
    try:
        yield
    finally:
        if tenant_token is not None:
            tenant_id_ctx.reset(tenant_token)
        if bypass_token is not None:
            bypass_rls_ctx.reset(bypass_token)


async def require_mvp_tenant(
    db: AsyncDatabaseSession,
    *,
    use_cache: bool | None = None,
) -> uuid.UUID | None:
    """Validate operator routing scope without granting user authentication.

    Unconfigured deployments retain the existing fail-closed RLS behavior.
    Configured MVP requests must use an existing active tenant, including auth
    bootstrap and direct-backend requests. No bypass context is accepted.
    """
    from fastapi import HTTPException, status
    from sqlalchemy import select

    from app.core.config import settings
    from app.models.tenant import Tenant

    configured = settings.mvp_tenant_id
    if configured is None:
        return None
    if get_bypass_rls() or get_current_tenant() != str(configured):
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "Tenant service unavailable"
        )

    cache_enabled = (
        not settings.is_testing_environment if use_cache is None else use_cache
    )
    cache_key = (configured, _tenant_cache_bind_key(db))
    if cache_enabled:
        now = time.monotonic()
        with _mvp_tenant_cache_lock:
            expires_at = _mvp_tenant_cache.get(cache_key)
        if expires_at is not None and now < expires_at:
            return configured

    result = await db.execute(
        select(Tenant.id).where(Tenant.id == configured, Tenant.is_active.is_(True))
    )
    if result.scalar_one_or_none() != configured:
        invalidate_mvp_tenant_cache(configured)
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "Tenant service unavailable"
        )
    if cache_enabled:
        with _mvp_tenant_cache_lock:
            _mvp_tenant_cache[cache_key] = (
                time.monotonic() + _MVP_TENANT_CACHE_TTL_SECONDS
            )
    return configured
