"""Tests verifying attached files appear across event detail and list paths."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest
from sqlalchemy import event as sqlalchemy_event

import app.models as models
from app.repositories.unit_of_work import uow_from_session
from app.schemas import schemas
from app.services import attendance_tokens
from app.services.event_service import EventService


@dataclass(frozen=True)
class _SeededEventWithFile:
    user_id: UUID
    event_id: UUID
    file_id: UUID
    file_url: str
    description: str


async def _seed_event_with_file_service(
    db_session, user_factory
) -> tuple[EventService, _SeededEventWithFile]:
    user = await user_factory(role="student")
    now = datetime.now(UTC)
    event = models.Event(
        title="RU Event",
        title_en="EN Event",
        description="RU desc",
        description_en="EN desc",
        location="Main Hall",
        event_type="workshop",
        starts_at=now + timedelta(hours=1),
        ends_at=now + timedelta(hours=2),
        created_by=user.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.flush()

    filename = f"event_{event.id}_{'a' * 32}.pdf"
    event_file = models.EventFile(
        event_id=event.id,
        file_url=f"/static/event_files/{filename}",
        description="Event slides",
    )
    secret = attendance_tokens.generate_secret()
    attendance = models.EventAttendance(
        event_id=event.id,
        user_id=user.id,
        qr_secret=secret,
        qr_hmac=attendance_tokens.compute_secret_hmac(secret),
    )
    db_session.add_all([event_file, attendance])
    await db_session.commit()

    seeded = _SeededEventWithFile(
        user_id=user.id,
        event_id=event.id,
        file_id=event_file.id,
        file_url=f"/api/v1/events/{event.id}/files/{filename}",
        description="Event slides",
    )
    db_session.expire_all()
    return EventService(uow_from_session(db_session)), seeded


def _assert_single_event_file(
    item: schemas.EventOut, seeded: _SeededEventWithFile
) -> None:
    assert len(item.files) == 1
    attached = item.files[0]
    assert attached.id == seeded.file_id
    assert attached.event_id == seeded.event_id
    assert attached.file_url == seeded.file_url
    assert attached.description == seeded.description


@pytest.mark.asyncio
async def test_get_event_detail_includes_attached_files(db_session, user_factory):
    service, seeded = await _seed_event_with_file_service(db_session, user_factory)

    result = await service.get_event_detail(
        seeded.event_id, seeded.user_id, locale="en"
    )

    assert result is not None
    assert result.id == seeded.event_id
    _assert_single_event_file(result, seeded)


@pytest.mark.asyncio
async def test_get_events_includes_attached_files(db_session, user_factory):
    service, seeded = await _seed_event_with_file_service(db_session, user_factory)

    page = await service.get_events(user_id=seeded.user_id, locale="en", is_active=True)

    assert len(page.items) == 1
    assert page.items[0].id == seeded.event_id
    _assert_single_event_file(page.items[0], seeded)


@pytest.mark.asyncio
async def test_get_my_events_includes_attached_files(db_session, user_factory):
    service, seeded = await _seed_event_with_file_service(db_session, user_factory)

    items = await service.get_my_events(seeded.user_id, locale="en")

    assert len(items) == 1
    assert items[0].id == seeded.event_id
    _assert_single_event_file(items[0], seeded)


@pytest.mark.asyncio
async def test_get_my_events_page_includes_attached_files(db_session, user_factory):
    service, seeded = await _seed_event_with_file_service(db_session, user_factory)

    page = await service.get_my_events_page(seeded.user_id, locale="en", limit=10)

    assert len(page.items) == 1
    assert page.items[0].id == seeded.event_id
    _assert_single_event_file(page.items[0], seeded)


@pytest.mark.asyncio
async def test_get_attendance_ticket_does_not_load_event_files(
    db_session, user_factory
):
    service, seeded = await _seed_event_with_file_service(db_session, user_factory)
    sync_engine = db_session.bind.sync_engine
    file_selects: list[str] = []

    def _record_file_select(
        _conn, _cursor, statement, _parameters, _context, _executemany
    ) -> None:
        normalized = " ".join(statement.lower().split())
        if normalized.startswith("select") and "event_files" in normalized:
            file_selects.append(normalized)

    sqlalchemy_event.listen(sync_engine, "before_cursor_execute", _record_file_select)
    try:
        ticket = await service.get_attendance_ticket(seeded.event_id, seeded.user_id)
    finally:
        sqlalchemy_event.remove(
            sync_engine, "before_cursor_execute", _record_file_select
        )

    assert ticket is not None
    assert ticket.event_id == seeded.event_id
    assert file_selects == []


@pytest.mark.asyncio
async def test_event_attachments_are_ordered_by_id(db_session, user_factory):
    user = await user_factory(role="student")
    now = datetime.now(UTC)
    event = models.Event(
        title="RU Event",
        title_en="EN Event",
        description="RU desc",
        description_en="EN desc",
        location="Main Hall",
        event_type="workshop",
        starts_at=now + timedelta(hours=1),
        ends_at=now + timedelta(hours=2),
        created_by=user.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.flush()

    secret = attendance_tokens.generate_secret()
    attendance = models.EventAttendance(
        event_id=event.id,
        user_id=user.id,
        qr_secret=secret,
        qr_hmac=attendance_tokens.compute_secret_hmac(secret),
    )
    higher_id = UUID("00000000-0000-0000-0000-000000000020")
    lower_id = UUID("00000000-0000-0000-0000-000000000010")
    higher_file = models.EventFile(
        id=higher_id,
        event_id=event.id,
        file_url=f"/static/event_files/event_{event.id}_{'b' * 32}.pdf",
        description="Second file",
    )
    lower_file = models.EventFile(
        id=lower_id,
        event_id=event.id,
        file_url=f"/static/event_files/event_{event.id}_{'a' * 32}.pdf",
        description="First file",
    )
    db_session.add_all([attendance, higher_file])
    await db_session.flush()
    db_session.add(lower_file)
    await db_session.commit()

    event_id = event.id
    user_id = user.id
    db_session.expire_all()
    service = EventService(uow_from_session(db_session))
    expected_order = [lower_id, higher_id]

    detail = await service.get_event_detail(event_id, user_id, locale="en")
    assert detail is not None
    assert [f.id for f in detail.files] == expected_order

    events_page = await service.get_events(user_id=user_id, locale="en", is_active=True)
    assert [f.id for f in events_page.items[0].files] == expected_order

    my_events = await service.get_my_events(user_id, locale="en")
    assert [f.id for f in my_events[0].files] == expected_order

    my_page = await service.get_my_events_page(user_id, locale="en", limit=10)
    assert [f.id for f in my_page.items[0].files] == expected_order
