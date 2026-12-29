"""Checks that event deletion locks the event row and cleans concurrently added files."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock

import pytest

import app.models as models
from app.repositories.unit_of_work import UnitOfWork
from app.services.event_service import EventService


class _TrackingUnitOfWork(UnitOfWork):
    def __init__(self, session) -> None:
        super().__init__(lambda: session)
        self._session = session
        self._bind_repositories(session)
        self.depth = 0
        self.get_for_edit_depths: list[int] = []

    async def __aenter__(self) -> _TrackingUnitOfWork:
        self.depth += 1
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb) -> None:
        try:
            await super().__aexit__(exc_type, exc_val, exc_tb)
        finally:
            self.depth -= 1


@pytest.mark.asyncio
async def test_delete_event_locks_row_and_cleans_concurrent_event_file(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    creator = await user_factory(role="admin")
    now = datetime.now(UTC)
    event = models.Event(
        title="Attachment Race Event",
        starts_at=now - timedelta(days=1),
        ends_at=now - timedelta(days=1) + timedelta(hours=2),
        created_by=creator.id,
        is_active=True,
        image_url=None,
    )
    db_session.add(event)
    await db_session.flush()

    old_url = "/static/event_files/original.pdf"
    concurrent_url = "/static/event_files/concurrent.pdf"
    db_session.add(models.EventFile(event_id=event.id, file_url=old_url))
    await db_session.commit()

    uow = _TrackingUnitOfWork(db_session)
    service = EventService(uow=uow)

    original_get_for_edit = service.repo.get_for_edit
    inserted = False

    async def tracked_get_for_edit(event_id):
        nonlocal inserted
        uow.get_for_edit_depths.append(uow.depth)
        locked = await original_get_for_edit(event_id)
        if not inserted:
            inserted = True
            db_session.add(models.EventFile(event_id=event.id, file_url=concurrent_url))
            await db_session.flush()
        return locked

    get_spy = AsyncMock(side_effect=service.repo.get)
    original_delete_event_files = service.repo.delete_event_files
    returned_urls: list[str] = []

    async def tracked_delete_event_files(event_id):
        urls = await original_delete_event_files(event_id)
        returned_urls.extend(urls)
        return urls

    deleted_urls: list[str] = []

    async def record_delete(url: str) -> None:
        deleted_urls.append(url)

    monkeypatch.setattr(service.repo, "get", get_spy)
    monkeypatch.setattr(service.repo, "get_for_edit", tracked_get_for_edit)
    monkeypatch.setattr(service.repo, "delete_event_files", tracked_delete_event_files)
    monkeypatch.setattr("app.utils.files.delete_static_file", record_delete)
    monkeypatch.setattr(
        "app.services.event_service.delete_unreferenced_owned_event_image",
        AsyncMock(),
    )

    assert await service.delete_event(event.id) is True
    assert uow.get_for_edit_depths == [1]
    get_spy.assert_not_awaited()
    assert set(returned_urls) == {old_url, concurrent_url}
    assert set(deleted_urls) == {old_url, concurrent_url}


@pytest.mark.asyncio
async def test_delete_event_returns_false_when_locked_row_is_missing() -> None:
    event_id = uuid.uuid4()
    repo = AsyncMock()
    repo.get.return_value = MagicMock(spec=models.Event, id=event_id, image_url=None)
    repo.get_for_edit.return_value = None

    uow = AsyncMock()
    uow.events = repo
    uow.session = MagicMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=None)
    uow.commit = AsyncMock()

    service = EventService(uow=uow)

    result = await service.delete_event(event_id)

    assert result is False
    repo.get.assert_not_awaited()
    repo.get_for_edit.assert_awaited_once_with(event_id)
    repo.delete_event_files.assert_not_awaited()
    repo.delete.assert_not_awaited()
    uow.commit.assert_not_awaited()


class _StubStorageBackend:
    def __init__(self, *, delete_file: AsyncMock, exists: AsyncMock) -> None:
        self.delete_file = delete_file
        self.exists = exists


def _patch_storage_backend(monkeypatch: pytest.MonkeyPatch, backend: object) -> None:
    from app.api import events
    from app.utils import files

    monkeypatch.setattr(events, "_get_storage_backend", lambda: backend)
    monkeypatch.setattr(files, "_get_storage_backend", lambda: backend)


async def _seed_event_file(
    db_session, user_factory
) -> tuple[models.User, uuid.UUID, str]:
    creator = await user_factory(role="admin")
    now = datetime.now(UTC)
    event = models.Event(
        title="Delete Event File Test",
        starts_at=now,
        ends_at=now + timedelta(hours=1),
        created_by=creator.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.flush()
    filename = f"event_{event.id}_{'a' * 32}.pdf"
    file_url = f"/static/event_files/{filename}"
    event_file = models.EventFile(event_id=event.id, file_url=file_url)
    db_session.add(event_file)
    await db_session.commit()
    return creator, event_file.id, file_url


def _granting_checker() -> object:
    return type(
        "MockChecker",
        (),
        {"check_permission": AsyncMock(return_value=True)},
    )()


@pytest.mark.asyncio
async def test_delete_event_file_returns_503_and_keeps_row_when_file_remains(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import HTTPException, status

    from app.api import events
    from app.core.localization import translate
    from tests.conftest import call_injected

    creator, file_id, file_url = await _seed_event_file(db_session, user_factory)
    backend = _StubStorageBackend(
        delete_file=AsyncMock(), exists=AsyncMock(return_value=True)
    )
    _patch_storage_backend(monkeypatch, backend)

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.delete_event_file,
            file_id,
            request=None,
            user=creator,
            checker=_granting_checker(),
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert excinfo.value.detail == translate(
        "errors.common.service_unavailable", locale="en"
    )
    backend.delete_file.assert_awaited_once_with(file_url)
    backend.exists.assert_awaited_once_with(file_url)
    assert (
        await db_session.get(models.EventFile, file_id, populate_existing=True)
        is not None
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "stat_error",
    [OSError("stat failed"), ValueError("bad path")],
    ids=["os-error", "value-error"],
)
async def test_delete_event_file_returns_503_and_keeps_row_when_exists_fails(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
    stat_error: Exception,
) -> None:
    from fastapi import HTTPException, status

    from app.api import events
    from app.core.localization import translate
    from tests.conftest import call_injected

    creator, file_id, file_url = await _seed_event_file(db_session, user_factory)
    backend = _StubStorageBackend(
        delete_file=AsyncMock(), exists=AsyncMock(side_effect=stat_error)
    )
    _patch_storage_backend(monkeypatch, backend)

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.delete_event_file,
            file_id,
            request=None,
            user=creator,
            checker=_granting_checker(),
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    assert excinfo.value.detail == translate(
        "errors.common.service_unavailable", locale="en"
    )
    backend.delete_file.assert_awaited_once_with(file_url)
    backend.exists.assert_awaited_once_with(file_url)
    assert (
        await db_session.get(models.EventFile, file_id, populate_existing=True)
        is not None
    )


@pytest.mark.asyncio
async def test_delete_event_file_returns_404_when_deleted_during_permission_check(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import HTTPException, status
    from sqlalchemy import delete

    from app.api import events
    from app.core import database
    from app.core.localization import translate
    from tests.conftest import call_injected

    creator, file_id, _file_url = await _seed_event_file(db_session, user_factory)
    backend = _StubStorageBackend(
        delete_file=AsyncMock(), exists=AsyncMock(return_value=False)
    )
    _patch_storage_backend(monkeypatch, backend)

    async def delete_row_during_permission_check(*_args, **_kwargs) -> None:
        async with database.async_session() as other_db:
            await other_db.execute(
                delete(models.EventFile).where(models.EventFile.id == file_id)
            )
            await other_db.commit()
        # Advance SQLite's deferred snapshot to match PostgreSQL Read Committed.
        await db_session.rollback()

    monkeypatch.setattr(
        events, "_require_event_permission", delete_row_during_permission_check
    )

    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.delete_event_file,
            file_id,
            request=None,
            user=creator,
            checker=_granting_checker(),
            provides={"AsyncDatabaseSession": db_session},
        )

    assert excinfo.value.status_code == status.HTTP_404_NOT_FOUND
    assert excinfo.value.detail == translate(
        "errors.events.file_not_found", locale="en"
    )
    assert (
        await db_session.get(models.EventFile, file_id, populate_existing=True) is None
    )


@pytest.mark.asyncio
async def test_delete_event_file_removes_storage_object_and_row(
    tmp_path, db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.api import events
    from app.services.storage import StaticFSStorage
    from tests.conftest import call_injected

    creator, file_id, file_url = await _seed_event_file(db_session, user_factory)
    filename = file_url.rsplit("/", 1)[-1]
    stored_path = tmp_path / "event_files" / filename
    stored_path.parent.mkdir(parents=True, exist_ok=True)
    stored_path.write_bytes(b"event bytes")

    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    _patch_storage_backend(monkeypatch, backend)

    result = await call_injected(
        events.delete_event_file,
        file_id,
        request=None,
        user=creator,
        checker=_granting_checker(),
        provides={"AsyncDatabaseSession": db_session},
    )

    assert result == {"ok": True}
    assert not stored_path.exists()
    assert (
        await db_session.get(models.EventFile, file_id, populate_existing=True) is None
    )


@pytest.mark.asyncio
async def test_delete_event_file_increments_events_cache_version_after_commit(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import HTTPException, status
    from sqlalchemy import delete

    from app.api import events
    from app.core import database
    from tests.conftest import call_injected

    creator, file_id, _file_url = await _seed_event_file(db_session, user_factory)
    bump_spy = AsyncMock()
    monkeypatch.setattr(events, "_increment_events_list_version", bump_spy)

    _patch_storage_backend(
        monkeypatch,
        _StubStorageBackend(
            delete_file=AsyncMock(), exists=AsyncMock(return_value=True)
        ),
    )
    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.delete_event_file,
            file_id,
            request=None,
            user=creator,
            checker=_granting_checker(),
            provides={"AsyncDatabaseSession": db_session},
        )
    assert excinfo.value.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
    bump_spy.assert_not_awaited()

    _patch_storage_backend(
        monkeypatch,
        _StubStorageBackend(
            delete_file=AsyncMock(), exists=AsyncMock(return_value=False)
        ),
    )
    result = await call_injected(
        events.delete_event_file,
        file_id,
        request=None,
        user=creator,
        checker=_granting_checker(),
        provides={"AsyncDatabaseSession": db_session},
    )
    assert result == {"ok": True}
    bump_spy.assert_awaited_once()

    creator2, file_id2, _file_url2 = await _seed_event_file(db_session, user_factory)
    bump_spy.reset_mock()

    async def delete_row_during_permission_check(*_args, **_kwargs) -> None:
        async with database.async_session() as other_db:
            await other_db.execute(
                delete(models.EventFile).where(models.EventFile.id == file_id2)
            )
            await other_db.commit()
        # Advance SQLite's deferred snapshot to match PostgreSQL Read Committed.
        await db_session.rollback()

    monkeypatch.setattr(
        events, "_require_event_permission", delete_row_during_permission_check
    )
    with pytest.raises(HTTPException) as excinfo:
        await call_injected(
            events.delete_event_file,
            file_id2,
            request=None,
            user=creator2,
            checker=_granting_checker(),
            provides={"AsyncDatabaseSession": db_session},
        )
    assert excinfo.value.status_code == status.HTTP_404_NOT_FOUND
    bump_spy.assert_not_awaited()
