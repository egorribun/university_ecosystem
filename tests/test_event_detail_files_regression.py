"""Regression tests verifying event detail responses include attached files."""

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, patch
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


@pytest.mark.asyncio
async def test_get_attendance_ticket_does_not_load_event_files(
    db_session, user_factory
):
    from app.models import EventAttendance
    from app.services.event_service import attendance_tokens

    user = await user_factory()
    now = datetime.now(UTC)
    event = Event(
        title="Check-in briefing",
        starts_at=now,
        ends_at=now + timedelta(hours=1),
        created_by=user.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.flush()
    db_session.add(
        EventAttendance(
            event_id=event.id,
            user_id=user.id,
            qr_secret="s",
            qr_hmac="h",
        )
    )
    db_session.add(
        EventFile(
            event_id=event.id,
            file_url="https://example.com/map.pdf",
            description="Map",
        )
    )
    await db_session.commit()
    event_id = event.id
    user_id = user.id
    db_session.expire_all()

    uow = uow_from_session(db_session)
    service = EventService(uow)
    ticket_stub = attendance_tokens.AttendanceTicket(
        token="qr-token",
        short_code="12345-67890",
        refresh_at=now + timedelta(minutes=5),
    )
    with (
        patch.object(
            uow.events, "get_event_files", new_callable=AsyncMock
        ) as files_spy,
        patch(
            "app.services.event_service.attendance_tokens.secret_material_updates",
            return_value={},
        ),
        patch(
            "app.services.event_service.attendance_tokens.issue_ticket",
            return_value=ticket_stub,
        ),
    ):
        ticket = await service.get_attendance_ticket(event_id, user_id)

    assert ticket is not None
    assert ticket.event_id == event_id
    files_spy.assert_not_awaited()
