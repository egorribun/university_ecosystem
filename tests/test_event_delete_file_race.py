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
    get_urls_spy = AsyncMock(side_effect=service.repo.get_event_file_urls)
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
    monkeypatch.setattr(service.repo, "get_event_file_urls", get_urls_spy)
    monkeypatch.setattr(service.repo, "delete_event_files", tracked_delete_event_files)
    monkeypatch.setattr("app.utils.files.delete_static_file", record_delete)
    monkeypatch.setattr(
        "app.services.event_service.delete_unreferenced_owned_event_image",
        AsyncMock(),
    )

    assert await service.delete_event(event.id) is True
    assert uow.get_for_edit_depths == [1]
    get_spy.assert_not_awaited()
    get_urls_spy.assert_not_awaited()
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
