"""Abandoned ``tmp/event_images`` uploads are reaped; referenced ones never are."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.core.config import settings
from app.core.tenant import get_bypass_rls, get_current_tenant
from app.models import Event
from app.services import event_image_cleanup
from app.services.event_image_cleanup import (
    EVENT_IMAGE_PREFIX,
    cleanup_orphan_event_images,
)
from app.services.storage import StoredObject
from tests.helpers.log_events import captured_log_events

NOW = datetime(2030, 1, 10, 12, 0, tzinfo=UTC)
OLD = NOW - timedelta(hours=30)


def _key(extension: str = "jpg") -> str:
    return f"{EVENT_IMAGE_PREFIX}event_{uuid.uuid4()}_{uuid.uuid4().hex}.{extension}"


class _Backend:
    def __init__(self, objects: list[StoredObject]) -> None:
        self.objects = objects
        self.deleted: list[str] = []
        self.listed: list[tuple[str, int]] = []

    async def list_objects(self, prefix: str, *, limit: int) -> list[StoredObject]:
        self.listed.append((prefix, limit))
        return self.objects

    async def delete_file(self, file_url: str) -> None:
        self.deleted.append(file_url)


def _event(image_url: str | None) -> Event:
    return Event(
        title="Open day",
        starts_at=NOW + timedelta(days=3),
        ends_at=NOW + timedelta(days=3, hours=1),
        image_url=image_url,
    )


def _visible_session(execute: AsyncMock) -> MagicMock:
    """A SQLite-like session double in which one event is visible."""
    session = MagicMock()
    session.execute = execute
    session.get_bind.return_value.dialect.name = "sqlite"
    session.scalar = AsyncMock(return_value=uuid.uuid4())
    return session


@pytest.mark.asyncio
async def test_only_old_unreferenced_event_images_are_deleted(db_session) -> None:
    orphan, attached, attached_by_url, recent = (
        _key(),
        _key("png"),
        _key("webp"),
        _key(),
    )
    foreign = f"{EVENT_IMAGE_PREFIX}notes.txt"
    unowned = f"{EVENT_IMAGE_PREFIX}event_{uuid.uuid4().hex}.jpg"
    backend = _Backend(
        [
            StoredObject(orphan, OLD),
            StoredObject(attached, OLD),
            StoredObject(attached_by_url, OLD),
            StoredObject(recent, NOW - timedelta(hours=1)),
            StoredObject(foreign, OLD),
            StoredObject(unowned, OLD),
        ]
    )
    db_session.add_all(
        [
            _event(f"/api/v1/img/{attached}"),
            _event(f"https://CDN.example.test/{attached_by_url.upper()}?v=2"),
            _event(None),
        ]
    )
    await db_session.commit()

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 1
    assert backend.deleted == [orphan]
    assert backend.listed == [(EVENT_IMAGE_PREFIX, 5000)]


@pytest.mark.asyncio
async def test_hidden_events_still_count_as_references(db_session) -> None:
    key = _key()
    hidden = _event(f"/api/v1/img/{key}")
    hidden.is_active = False
    db_session.add(hidden)
    await db_session.commit()
    backend = _Backend([StoredObject(key, OLD)])

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 0
    assert backend.deleted == []


@pytest.mark.asyncio
async def test_nothing_is_queried_without_an_old_canonical_candidate() -> None:
    db = MagicMock()
    db.execute = AsyncMock()
    backend = _Backend(
        [StoredObject(_key(), NOW - timedelta(hours=2)), StoredObject("x/y.jpg", OLD)]
    )

    deleted = await cleanup_orphan_event_images(
        db=db, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 0
    db.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_default_retention_comes_from_settings(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = _key()
    backend = _Backend([StoredObject(key, NOW - timedelta(hours=5))])
    monkeypatch.setattr(settings, "event_image_orphan_retention_hours", 4)
    db_session.add(_event(None))
    await db_session.commit()

    deleted = await cleanup_orphan_event_images(
        db=db_session, backend=backend, now=NOW.replace(tzinfo=None)
    )

    assert deleted == 1
    assert backend.deleted == [key]


@pytest.mark.asyncio
async def test_current_time_and_configured_backend_are_the_defaults(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    key = _key()
    backend = _Backend([StoredObject(key, datetime.now(UTC) - timedelta(days=3))])
    monkeypatch.setattr(event_image_cleanup, "_get_storage_backend", lambda: backend)
    db_session.add(_event(None))
    await db_session.commit()

    deleted = await cleanup_orphan_event_images(db=db_session)

    assert deleted == 1
    assert backend.deleted == [key]


@pytest.mark.asyncio
@pytest.mark.parametrize("tenant", [uuid.uuid4(), None])
async def test_owned_session_binds_the_tenant_or_bypass_for_the_scan(
    tenant: uuid.UUID | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[tuple[str, bool]] = []
    session = _visible_session(
        AsyncMock(
            side_effect=lambda *_a, **_k: seen.append(
                (get_current_tenant(), get_bypass_rls())
            )
            or MagicMock(scalars=MagicMock(return_value=[]))
        )
    )
    backend = _Backend([StoredObject(_key(), OLD)])
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant)

    with patch.object(event_image_cleanup, "async_session") as factory:
        factory.return_value.__aenter__.return_value = session
        deleted = await cleanup_orphan_event_images(
            backend=backend, now=NOW, retention=timedelta(hours=24)
        )

    assert deleted == 1
    expected = (str(tenant), False) if tenant is not None else ("", True)
    assert seen == [expected]
    assert (get_current_tenant(), get_bypass_rls()) == ("", False)


@pytest.mark.asyncio
async def test_existing_tenant_context_is_left_untouched(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core.tenant import set_current_tenant, tenant_id_ctx

    tenant = uuid.uuid4()
    token = set_current_tenant(tenant)
    try:
        session = _visible_session(
            AsyncMock(return_value=MagicMock(scalars=MagicMock(return_value=[])))
        )
        with patch.object(event_image_cleanup, "async_session") as factory:
            factory.return_value.__aenter__.return_value = session
            await cleanup_orphan_event_images(
                backend=_Backend([StoredObject(_key(), OLD)]), now=NOW
            )
        assert get_current_tenant() == str(tenant)
    finally:
        tenant_id_ctx.reset(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [True, False])
async def test_scheduled_task_honours_the_enable_switch(
    enabled: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.tasks import cleanups

    cleanup = AsyncMock(return_value=0)
    monkeypatch.setattr(cleanups, "cleanup_orphan_event_images", cleanup)
    monkeypatch.setattr(settings, "event_image_cleanup_enabled", enabled)

    await cleanups.cleanup_event_images_task()

    assert cleanup.await_count == int(enabled)


def _errors_counted() -> float:
    return event_image_cleanup._METRICS.errors_total._value.get()


async def _refused_run(db: object) -> tuple[list[str], list[dict[str, object]]]:
    backend = _Backend([StoredObject(_key(), OLD), StoredObject(_key(), OLD)])
    before = _errors_counted()
    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_orphan_event_images(
            db=db, backend=backend, now=NOW, retention=timedelta(hours=24)
        )
    assert deleted == 0
    assert _errors_counted() == before + 1
    return backend.deleted, events


@pytest.mark.asyncio
async def test_nothing_is_deleted_while_no_event_is_visible(db_session) -> None:
    deleted, events = await _refused_run(db_session)

    assert deleted == []
    assert [
        (e["event"], e["log_level"], e["reason"], e["candidates"]) for e in events
    ] == [("event_image_cleanup_refused", "warning", "no_visible_events", 2)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("dialect", "row_security", "reason"),
    (
        ("postgresql", True, "row_security_active"),
        ("postgresql", None, "row_security_active"),
        ("mysql", False, "unsupported_dialect"),
    ),
)
async def test_nothing_is_deleted_without_proof_of_complete_visibility(
    dialect: str, row_security: bool | None, reason: str
) -> None:
    session = _visible_session(AsyncMock())
    session.get_bind.return_value.dialect.name = dialect
    session.scalar = AsyncMock(return_value=row_security)

    deleted, events = await _refused_run(session)

    assert deleted == []
    assert [e["reason"] for e in events] == [reason]
    session.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_an_unfiltered_postgresql_session_still_reclaims() -> None:
    session = _visible_session(
        AsyncMock(return_value=MagicMock(scalars=MagicMock(return_value=[])))
    )
    session.get_bind.return_value.dialect.name = "postgresql"
    session.scalar = AsyncMock(side_effect=[False, uuid.uuid4()])
    key = _key()
    backend = _Backend([StoredObject(key, OLD)])

    deleted = await cleanup_orphan_event_images(
        db=session, backend=backend, now=NOW, retention=timedelta(hours=24)
    )

    assert deleted == 1
    assert backend.deleted == [key]
