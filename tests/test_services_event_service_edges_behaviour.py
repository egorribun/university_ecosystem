"""Behavioural boundary checks for event service helpers and write paths."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from uuid import UUID

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models import Event, EventFile, User
from app.repositories.unit_of_work import uow_from_session
from app.services import event_service
from app.services.event_service import EventService
from tests.helpers.log_events import captured_log_events


async def _seed_event(
    db_session: AsyncSession,
    organizer_id: UUID,
    *,
    title: str,
    starts_at: datetime,
    ends_at: datetime,
    created_at: datetime,
) -> Event:
    event = Event(
        title=title,
        starts_at=starts_at,
        ends_at=ends_at,
        created_by=organizer_id,
        created_at=created_at,
        is_active=True,
    )
    db_session.add(event)
    await db_session.flush()
    return event


@pytest.mark.asyncio
async def test_delete_event_removes_records_and_owned_files_only(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    monkeypatch.setattr(settings, "storage_backend", "static")
    monkeypatch.setattr(settings, "storage_static_base_url", "/static")
    monkeypatch.setattr(settings, "static_dir", str(tmp_path))

    organizer = await user_factory(role="teacher")
    target = await _seed_event(
        db_session,
        organizer.id,
        title="Target Event",
        starts_at=datetime(2026, 9, 1, 10, 0, tzinfo=UTC),
        ends_at=datetime(2026, 9, 1, 12, 0, tzinfo=UTC),
        created_at=datetime(2026, 8, 20, 8, 0, tzinfo=UTC),
    )
    other = await _seed_event(
        db_session,
        organizer.id,
        title="Other Event",
        starts_at=datetime(2026, 9, 2, 10, 0, tzinfo=UTC),
        ends_at=datetime(2026, 9, 2, 12, 0, tzinfo=UTC),
        created_at=datetime(2026, 8, 20, 8, 5, tzinfo=UTC),
    )
    target_id = target.id
    other_id = other.id

    images_dir = tmp_path / "tmp" / "event_images"
    images_dir.mkdir(parents=True, exist_ok=True)
    target_image_name = f"event_{target_id}_{'a' * 32}.png"
    other_image_name = f"event_{other_id}_{'b' * 32}.png"
    target_image_path = images_dir / target_image_name
    other_image_path = images_dir / other_image_name
    target_image_path.write_bytes(b"target-image")
    other_image_path.write_bytes(b"other-image")
    target.image_url = f"/static/tmp/event_images/{target_image_name}"
    other.image_url = f"/static/tmp/event_images/{other_image_name}"

    files_dir = tmp_path / "event_files"
    files_dir.mkdir(parents=True, exist_ok=True)
    target_file_path = files_dir / "target_agenda.pdf"
    other_file_path = files_dir / "other_agenda.pdf"
    target_file_path.write_bytes(b"target-agenda")
    other_file_path.write_bytes(b"other-agenda")
    db_session.add(
        EventFile(
            event_id=target_id,
            file_url="/static/event_files/target_agenda.pdf",
            description="Target agenda",
        )
    )
    db_session.add(
        EventFile(
            event_id=other_id,
            file_url="/static/event_files/other_agenda.pdf",
            description="Other agenda",
        )
    )
    await db_session.commit()

    service = EventService(uow_from_session(db_session))

    with captured_log_events(event_service) as events:
        deleted = await service.delete_event(target_id)

    assert deleted is True
    assert events == []
    assert await db_session.get(Event, target_id) is None
    assert await db_session.get(Event, other_id) is not None
    remaining_file_owners = list(
        (await db_session.execute(select(EventFile.event_id))).scalars().all()
    )
    assert remaining_file_owners == [other_id]
    assert not target_image_path.exists()
    assert not target_file_path.exists()
    assert other_image_path.exists()
    assert other_file_path.exists()
