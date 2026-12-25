"""The migrations step that provisions the configured single-organization tenant."""

from __future__ import annotations

import runpy
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch
from uuid import UUID

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core import database
from app.models.tenant import Tenant
from app.services import tenant_bootstrap as bootstrap
from app.services.tenant_bootstrap import (
    TenantBootstrapError,
    ensure_mvp_tenant,
    run_bootstrap,
)
from tests.helpers.log_events import captured_log_events

TENANT_ID = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
OTHER_ID = UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
_TOGETHER = "MVP_TENANT_NAME and MVP_TENANT_SLUG go together"
_TOO_LONG = "MVP_TENANT_NAME is longer than 256 characters"
_BAD_SLUG = (
    "MVP_TENANT_SLUG must be 1-64 lowercase letters, digits or hyphens, "
    "starting and ending with a letter or digit"
)


@pytest.fixture
def configured(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_id", TENANT_ID)
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_name", "Campus")
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_slug", "campus")


def _session(
    *,
    existing: object | None = None,
    slug_owner: object | None = None,
    commit_error: Exception | None = None,
    after_conflict: object | None = None,
) -> MagicMock:
    db = AsyncMock()
    db.add = MagicMock()
    db.get = AsyncMock(side_effect=[existing, after_conflict])
    db.scalar = AsyncMock(return_value=slug_owner)
    db.commit = AsyncMock(side_effect=commit_error)
    factory = MagicMock()
    factory.return_value.__aenter__ = AsyncMock(return_value=db)
    factory.return_value.__aexit__ = AsyncMock(return_value=False)
    factory.db = db
    return factory


def _conflict() -> IntegrityError:
    return IntegrityError("INSERT", {}, Exception("duplicate"))


@pytest.mark.asyncio
async def test_missing_tenant_id_is_a_no_op(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_id", None)
    factory = _session()
    with patch.object(bootstrap, "async_session", factory):
        assert await ensure_mvp_tenant() is False
    factory.assert_not_called()


@pytest.mark.asyncio
async def test_unrequested_provisioning_is_a_no_op(
    configured: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_name", " ")
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_slug", "")
    factory = _session()
    with patch.object(bootstrap, "async_session", factory):
        assert await ensure_mvp_tenant() is False
    factory.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "slug", "message"),
    [
        ("Campus", "", _TOGETHER),
        ("", "campus", _TOGETHER),
        ("x" * 257, "campus", _TOO_LONG),
        ("Campus", "Campus", _BAD_SLUG),
        ("Campus", "-campus", _BAD_SLUG),
        ("Campus", "campus-", _BAD_SLUG),
        ("Campus", "a" * 65, _BAD_SLUG),
    ],
)
async def test_invalid_identity_is_rejected_before_any_database_access(
    configured: None,
    monkeypatch: pytest.MonkeyPatch,
    name: str,
    slug: str,
    message: str,
) -> None:
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_name", name)
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_slug", slug)
    factory = _session()
    with patch.object(bootstrap, "async_session", factory):
        with pytest.raises(TenantBootstrapError) as raised:
            await ensure_mvp_tenant()
    assert str(raised.value) == message
    factory.assert_not_called()


@pytest.mark.asyncio
async def test_a_name_of_exactly_256_characters_is_accepted(
    configured: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(bootstrap.settings, "mvp_tenant_name", "x" * 256)
    factory = _session()
    with patch.object(bootstrap, "async_session", factory):
        assert await ensure_mvp_tenant() is True


@pytest.mark.asyncio
async def test_missing_row_is_created_active(configured: None) -> None:
    factory = _session()
    with patch.object(bootstrap, "async_session", factory):
        assert await ensure_mvp_tenant() is True
    (tenant,) = factory.db.add.call_args.args
    assert (tenant.id, tenant.name, tenant.slug, tenant.is_active) == (
        TENANT_ID,
        "Campus",
        "campus",
        True,
    )
    factory.db.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_existing_active_row_is_left_untouched(configured: None) -> None:
    factory = _session(existing=SimpleNamespace(is_active=True))
    with patch.object(bootstrap, "async_session", factory):
        assert await ensure_mvp_tenant() is False
    factory.db.add.assert_not_called()
    factory.db.commit.assert_not_awaited()


@pytest.mark.asyncio
async def test_existing_inactive_row_is_never_reactivated(configured: None) -> None:
    factory = _session(existing=SimpleNamespace(is_active=False))
    with patch.object(bootstrap, "async_session", factory):
        with pytest.raises(
            TenantBootstrapError,
            match=r"^the configured MVP tenant exists but is inactive$",
        ):
            await ensure_mvp_tenant()
    factory.db.add.assert_not_called()


@pytest.mark.asyncio
async def test_slug_owned_by_another_tenant_is_rejected(configured: None) -> None:
    factory = _session(slug_owner=OTHER_ID)
    with patch.object(bootstrap, "async_session", factory):
        with pytest.raises(
            TenantBootstrapError,
            match=r"^MVP_TENANT_SLUG belongs to a different tenant row$",
        ):
            await ensure_mvp_tenant()
    factory.db.add.assert_not_called()


@pytest.mark.asyncio
async def test_concurrent_insert_of_the_same_row_counts_as_provisioned(
    configured: None,
) -> None:
    factory = _session(commit_error=_conflict(), after_conflict=object())
    with patch.object(bootstrap, "async_session", factory):
        assert await ensure_mvp_tenant() is False
    factory.db.rollback.assert_awaited_once()
    assert factory.db.get.await_args_list == [call(Tenant, TENANT_ID)] * 2


@pytest.mark.asyncio
async def test_unexplained_integrity_error_is_a_conflict(configured: None) -> None:
    factory = _session(commit_error=_conflict(), after_conflict=None)
    with patch.object(bootstrap, "async_session", factory):
        with pytest.raises(
            TenantBootstrapError,
            match=r"^the MVP tenant row conflicts with an existing tenant$",
        ):
            await ensure_mvp_tenant()
    factory.db.rollback.assert_awaited_once()


@asynccontextmanager
async def _sqlite_sessions() -> AsyncIterator[async_sessionmaker]:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Tenant.__table__.create)
    try:
        yield async_sessionmaker(engine, expire_on_commit=False)
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_real_database_round_trip_is_idempotent(configured: None) -> None:
    async with _sqlite_sessions() as sessions:
        with patch.object(bootstrap, "async_session", sessions):
            assert await ensure_mvp_tenant() is True
            assert await ensure_mvp_tenant() is False
        async with sessions() as db:
            rows = (await db.execute(select(Tenant))).scalars().all()
    assert [(row.id, row.name, row.slug, row.is_active) for row in rows] == [
        (TENANT_ID, "Campus", "campus", True)
    ]


@pytest.mark.asyncio
async def test_real_database_slug_collision_leaves_one_row(
    configured: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _sqlite_sessions() as sessions:
        async with sessions() as db:
            db.add(Tenant(id=OTHER_ID, name="Other", slug="campus", is_active=True))
            await db.commit()
        with patch.object(bootstrap, "async_session", sessions):
            with pytest.raises(TenantBootstrapError, match="different tenant"):
                await ensure_mvp_tenant()
        async with sessions() as db:
            assert len((await db.execute(select(Tenant.id))).all()) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        TenantBootstrapError("the configured MVP tenant exists but is inactive"),
        OperationalError("SELECT 1", {}, Exception("password=hunter2")),
        OSError("connection refused"),
    ],
)
async def test_run_bootstrap_fails_closed_without_leaking_driver_text(
    failure: Exception,
) -> None:
    engine = MagicMock()
    engine.dispose = AsyncMock()
    with (
        patch.object(bootstrap, "engine", engine),
        patch.object(bootstrap, "ensure_mvp_tenant", AsyncMock(side_effect=failure)),
        captured_log_events(bootstrap) as events,
    ):
        assert await run_bootstrap() == 1
    reason = str(failure) if isinstance(failure, TenantBootstrapError) else ""
    assert [
        (e["event"], e["log_level"], e["error_type"], e["reason"]) for e in events
    ] == [("Tenant bootstrap failed", "error", type(failure).__name__, reason)]
    engine.dispose.assert_awaited_once()


@pytest.mark.asyncio
async def test_run_bootstrap_succeeds_and_disposes_the_engine() -> None:
    engine = MagicMock()
    engine.dispose = AsyncMock()
    with (
        patch.object(bootstrap, "engine", engine),
        patch.object(bootstrap, "ensure_mvp_tenant", AsyncMock(return_value=True)),
    ):
        assert await run_bootstrap() == 0
    engine.dispose.assert_awaited_once()


def test_main_returns_the_bootstrap_status() -> None:
    with patch.object(bootstrap, "run_bootstrap", AsyncMock(return_value=3)):
        assert bootstrap.main() == 3


def test_module_entrypoint_exits_with_the_bootstrap_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    engine = MagicMock()
    engine.dispose = AsyncMock()
    monkeypatch.setattr(database, "engine", engine)
    monkeypatch.setattr(database.settings, "mvp_tenant_id", None)
    # runpy executes a fresh copy; drop the cached module so it is not re-imported.
    monkeypatch.delitem(sys.modules, "app.services.tenant_bootstrap")
    with pytest.raises(SystemExit) as exit_info:
        runpy.run_module("app.services.tenant_bootstrap", run_name="__main__")
    assert exit_info.value.code == 0


@pytest.mark.parametrize("blank", ["", "   "])
def test_blank_tenant_id_from_an_env_example_line_is_unset(blank: str) -> None:
    from app.core.config import Settings

    assert Settings(_allow_missing=True, mvp_tenant_id=blank).mvp_tenant_id is None


def test_tenant_id_is_parsed_as_a_uuid() -> None:
    from app.core.config import Settings

    settings = Settings(_allow_missing=True, mvp_tenant_id=str(TENANT_ID))

    assert settings.mvp_tenant_id == TENANT_ID
    with pytest.raises(ValueError, match="UUID"):
        Settings(_allow_missing=True, mvp_tenant_id="not-a-uuid")


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        (
            {"mvp_tenant_id": None},
            "Tenant bootstrap skipped: MVP_TENANT_ID is not configured",
        ),
        (
            {"mvp_tenant_name": "", "mvp_tenant_slug": ""},
            "Tenant bootstrap skipped: MVP_TENANT_NAME/SLUG are not set",
        ),
        ({}, "MVP tenant already provisioned"),
    ],
    ids=["no_tenant_id", "no_identity", "existing_row"],
)
async def test_operator_is_told_why_nothing_was_created(
    configured: None,
    monkeypatch: pytest.MonkeyPatch,
    overrides: dict,
    message: str,
) -> None:
    for name, value in overrides.items():
        monkeypatch.setattr(bootstrap.settings, name, value)
    factory = _session(existing=SimpleNamespace(is_active=True))

    with (
        patch.object(bootstrap, "async_session", factory),
        captured_log_events(bootstrap) as events,
    ):
        assert await ensure_mvp_tenant() is False

    assert events == [{"event": message, "log_level": "info"}]


async def test_operator_is_told_that_the_tenant_was_created(configured: None) -> None:
    with (
        patch.object(bootstrap, "async_session", _session()),
        captured_log_events(bootstrap) as events,
    ):
        assert await ensure_mvp_tenant() is True

    assert events == [{"event": "MVP tenant provisioned", "log_level": "info"}]
