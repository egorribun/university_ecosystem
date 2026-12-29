"""Regression tests verifying event detail responses include attached files."""

from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest

from app.models import Event, EventFile
from app.repositories.unit_of_work import uow_from_session
from app.services.event_service import EventService


@pytest.mark.asyncio
async def test_get_event_detail_returns_attached_files_ordered_by_id(
    db_session, user_factory
):
    user = await user_factory()
    now = datetime.now(UTC)
    event = Event(
        title="Department briefing",
        starts_at=now,
        ends_at=now + timedelta(hours=1),
        created_by=user.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.flush()

    event_id = event.id
    user_id = user.id
    first_id = UUID("01900000-0000-7000-8000-000000000001")
    second_id = UUID("01900000-0000-7000-8000-000000000002")

    # Insert the higher id first so insertion order differs from id order.
    db_session.add(
        EventFile(
            id=second_id,
            event_id=event_id,
            file_url="https://example.com/slides.pdf",
            description="Slides",
        )
    )
    await db_session.flush()
    db_session.add(
        EventFile(
            id=first_id,
            event_id=event_id,
            file_url="https://example.com/agenda.pdf",
            description="Agenda",
        )
    )
    await db_session.commit()
    db_session.expire_all()

    service = EventService(uow_from_session(db_session))
    detail = await service.get_event_detail(event_id, user_id)

    assert detail is not None
    assert [
        (item.id, item.event_id, item.file_url, item.description)
        for item in detail.files
    ] == [
        (first_id, event_id, "https://example.com/agenda.pdf", "Agenda"),
        (second_id, event_id, "https://example.com/slides.pdf", "Slides"),
    ]


@pytest.mark.asyncio
async def test_get_event_detail_returns_empty_files_when_none_attached(
    db_session, user_factory
):
    user = await user_factory()
    now = datetime.now(UTC)
    event = Event(
        title="Open office hours",
        starts_at=now,
        ends_at=now + timedelta(hours=1),
        created_by=user.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.commit()

    event_id = event.id
    user_id = user.id
    db_session.expire_all()

    service = EventService(uow_from_session(db_session))
    detail = await service.get_event_detail(event_id, user_id)

    assert detail is not None
    assert detail.files == []
