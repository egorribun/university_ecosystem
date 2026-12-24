from __future__ import annotations

from types import TracebackType
from unittest.mock import AsyncMock, MagicMock, call
from uuid import UUID

import pytest
from sqlalchemy.exc import IntegrityError, OperationalError

from app.models.tenant import Tenant
from app.services import tenant_bootstrap as bootstrap
from app.services.tenant_bootstrap import (
    TenantBootstrapError,
    _requested_identity,
    ensure_mvp_tenant,
    run_bootstrap,
)
from tests.helpers.log_events import captured_log_events

TENANT_ID = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
OTHER_ID = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")


class _SessionContext:
    def __init__(self, db: AsyncMock) -> None:
        self._db = db

    async def __aenter__(self) -> AsyncMock:
        return self._db

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False


def _make_session(
    *,
    existing: Tenant | None = None,
    slug_owner: UUID | None = None,
    commit_error: Exception | None = None,
    after_conflict: Tenant | None = None,
) -> AsyncMock:
    db = AsyncMock()
    db.add = MagicMock()
    db.get = AsyncMock(side_effect=[existing, after_conflict])
    db.scalar = AsyncMock(return_value=slug_owner)
    db.commit = AsyncMock(side_effect=commit_error)
    db.rollback = AsyncMock()
    return db


def _configure(
    monkeypatch: pytest.MonkeyPatch,
    *,
    tenant_id: UUID | None = TENANT_ID,
    name: str = "Campus",
    slug: str = "campus",
) -> None:
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_id", tenant_id)
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_name", name)
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_slug", slug)


def test_requested_identity_accepts_256_chars_and_uses_exact_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    max_name = "N" * 256
    _configure(monkeypatch, name=max_name, slug="campus")
    assert _requested_identity() == (max_name, "campus")

    _configure(monkeypatch, name="Campus", slug="")
    with pytest.raises(TenantBootstrapError) as missing_slug:
        _requested_identity()
    assert str(missing_slug.value) == "MVP_TENANT_NAME and MVP_TENANT_SLUG go together"

    _configure(monkeypatch, name="N" * 257, slug="campus")
    with pytest.raises(TenantBootstrapError) as too_long:
        _requested_identity()
    assert str(too_long.value) == "MVP_TENANT_NAME is longer than 256 characters"

    _configure(monkeypatch, name="Campus", slug="BadSlug")
    with pytest.raises(TenantBootstrapError) as bad_slug:
        _requested_identity()
    assert str(bad_slug.value) == (
        "MVP_TENANT_SLUG must be 1-64 lowercase letters, digits or hyphens, "
        "starting and ending with a letter or digit"
    )


@pytest.mark.asyncio
async def test_ensure_mvp_tenant_reports_skip_present_and_created(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure(monkeypatch, tenant_id=None)
    assert await ensure_mvp_tenant() is False

    _configure(monkeypatch, name="", slug="")
    assert await ensure_mvp_tenant() is False

    _configure(monkeypatch)
    existing_db = _make_session(
        existing=Tenant(id=TENANT_ID, name="Campus", slug="campus", is_active=True)
    )
    monkeypatch.setattr(
        bootstrap, "async_session", lambda: _SessionContext(existing_db)
    )
    assert await ensure_mvp_tenant() is False

    create_db = _make_session()
    monkeypatch.setattr(bootstrap, "async_session", lambda: _SessionContext(create_db))
    assert await ensure_mvp_tenant() is True


@pytest.mark.asyncio
async def test_ensure_mvp_tenant_reports_exact_errors_and_rechecks_integrity_conflict(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure(monkeypatch)

    inactive_db = _make_session(
        existing=Tenant(id=TENANT_ID, name="Campus", slug="campus", is_active=False)
    )
    monkeypatch.setattr(
        bootstrap, "async_session", lambda: _SessionContext(inactive_db)
    )
    with pytest.raises(TenantBootstrapError) as inactive_error:
        await ensure_mvp_tenant()
    assert (
        str(inactive_error.value) == "the configured MVP tenant exists but is inactive"
    )

    slug_db = _make_session(slug_owner=OTHER_ID)
    monkeypatch.setattr(bootstrap, "async_session", lambda: _SessionContext(slug_db))
    with pytest.raises(TenantBootstrapError) as slug_error:
        await ensure_mvp_tenant()
    assert str(slug_error.value) == "MVP_TENANT_SLUG belongs to a different tenant row"

    conflict = IntegrityError("INSERT", {}, Exception("duplicate"))
    conflict_db = _make_session(commit_error=conflict, after_conflict=None)
    monkeypatch.setattr(
        bootstrap, "async_session", lambda: _SessionContext(conflict_db)
    )
    with pytest.raises(TenantBootstrapError) as conflict_error:
        await ensure_mvp_tenant()
    assert (
        str(conflict_error.value)
        == "the MVP tenant row conflicts with an existing tenant"
    )
    conflict_db.rollback.assert_awaited_once_with()
    assert conflict_db.get.await_args_list == [
        call(Tenant, TENANT_ID),
        call(Tenant, TENANT_ID),
    ]


@pytest.mark.asyncio
async def test_run_bootstrap_logs_exact_error_event_without_driver_reason(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure(monkeypatch)
    engine = MagicMock()
    engine.dispose = AsyncMock()
    monkeypatch.setattr(bootstrap, "engine", engine)

    failing_db = _make_session()
    failing_db.get = AsyncMock(
        side_effect=OperationalError("SELECT 1", {}, Exception("db-detail"))
    )
    monkeypatch.setattr(bootstrap, "async_session", lambda: _SessionContext(failing_db))

    with captured_log_events(bootstrap) as events:
        assert await run_bootstrap() == 1
    assert [
        (e["event"], e["log_level"], e["error_type"], e["reason"]) for e in events
    ] == [("Tenant bootstrap failed", "error", "OperationalError", "")]
    engine.dispose.assert_awaited_once_with()
