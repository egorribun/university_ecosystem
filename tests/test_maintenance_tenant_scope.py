"""Background jobs run under the MVP tenant, or RLS bypass when none is set.

``notifications`` and ``users`` use FORCE ROW LEVEL SECURITY, so a session that
carries no tenant sees no rows: retention deleted nothing.
"""

from __future__ import annotations

import datetime as dt
import uuid
from unittest.mock import AsyncMock, MagicMock

import pytest

from app.core.config import settings
from app.core.tenant import (
    bypass_rls_ctx,
    get_bypass_rls,
    get_current_tenant,
    maintenance_tenant_scope,
    set_bypass_rls,
    set_current_tenant,
    tenant_id_ctx,
)
from app.services.notifications import cleanup as notification_cleanup


@pytest.fixture
def configured_tenant(monkeypatch: pytest.MonkeyPatch) -> uuid.UUID:
    tenant_id = uuid.uuid4()
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant_id, raising=False)
    return tenant_id


@pytest.fixture
def no_configured_tenant(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "mvp_tenant_id", None, raising=False)


def test_scope_binds_the_configured_tenant_and_restores_the_context(
    configured_tenant: uuid.UUID,
) -> None:
    assert get_current_tenant() == ""

    with maintenance_tenant_scope():
        assert get_current_tenant() == str(configured_tenant)
        assert get_bypass_rls() is False

    assert get_current_tenant() == ""
    assert get_bypass_rls() is False


@pytest.mark.usefixtures("no_configured_tenant")
def test_scope_falls_back_to_rls_bypass_without_a_configured_tenant() -> None:
    with maintenance_tenant_scope():
        assert get_current_tenant() == ""
        assert get_bypass_rls() is True

    assert get_bypass_rls() is False


@pytest.mark.usefixtures("configured_tenant")
def test_scope_keeps_a_tenant_the_caller_already_set() -> None:
    existing = uuid.uuid4()
    token = set_current_tenant(existing)
    try:
        with maintenance_tenant_scope():
            assert get_current_tenant() == str(existing)
            assert get_bypass_rls() is False
        assert get_current_tenant() == str(existing)
    finally:
        tenant_id_ctx.reset(token)


@pytest.mark.usefixtures("configured_tenant")
def test_scope_keeps_a_bypass_the_caller_already_set() -> None:
    token = set_bypass_rls(True)
    try:
        with maintenance_tenant_scope():
            assert get_current_tenant() == ""
            assert get_bypass_rls() is True
        assert get_bypass_rls() is True
    finally:
        bypass_rls_ctx.reset(token)


@pytest.mark.usefixtures("configured_tenant")
def test_scope_restores_the_context_when_the_job_fails() -> None:
    with pytest.raises(RuntimeError), maintenance_tenant_scope():
        raise RuntimeError("job failed")

    assert get_current_tenant() == ""


@pytest.mark.asyncio
async def test_notification_retention_opens_its_session_in_the_tenant_scope(
    monkeypatch: pytest.MonkeyPatch, configured_tenant: uuid.UUID
) -> None:
    observed: list[tuple[str, bool]] = []
    dialect = MagicMock()
    dialect.name = "sqlite"
    session = AsyncMock()
    session.get_bind = lambda: MagicMock(dialect=dialect)
    session.scalars = AsyncMock(return_value=MagicMock(all=lambda: []))

    class _Context:
        async def __aenter__(self_inner):
            observed.append((get_current_tenant(), get_bypass_rls()))
            return session

        async def __aexit__(self_inner, *_exc):
            return None

    monkeypatch.setattr(notification_cleanup, "_async_session", lambda: _Context())

    removed = await notification_cleanup.cleanup_stale_notifications(
        retention_days=90, now=dt.datetime(2026, 12, 13, tzinfo=dt.UTC)
    )

    assert removed == (0, 0)
    assert observed == [(str(configured_tenant), False)]
    assert get_current_tenant() == ""


@pytest.mark.asyncio
async def test_notification_retention_keeps_a_caller_supplied_session_untouched(
    configured_tenant: uuid.UUID,
) -> None:
    """Callers that pass a session already own its tenant context."""
    seen: list[str] = []
    dialect = MagicMock()
    dialect.name = "sqlite"
    session = AsyncMock()
    session.get_bind = lambda: MagicMock(dialect=dialect)

    async def scalars(*_args, **_kwargs):
        seen.append(get_current_tenant())
        return MagicMock(all=lambda: [])

    session.scalars = scalars

    await notification_cleanup.cleanup_stale_notifications(
        db=session, retention_days=90, now=dt.datetime(2026, 12, 13, tzinfo=dt.UTC)
    )

    assert set(seen) == {""}
