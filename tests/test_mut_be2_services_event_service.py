"""Behavioral tests for EventService attendance ticket secret repair."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.repositories.unit_of_work import uow_from_session
from app.services import attendance_tokens
from app.services.event_service import EventService
from app.services.vector_service import VectorService


@pytest.mark.asyncio
async def test_get_attendance_ticket_repairs_attendance_row_for_target_event(
    user_factory: Callable[..., Awaitable[models.User]],
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    signing_material = "campus-event-service-signing-alpha"
    monkeypatch.setattr(
        attendance_tokens.settings,
        "attendance_token_secret",
        signing_material,
    )
    frozen_moment = datetime(2026, 12, 7, 10, 2, 30, tzinfo=UTC)
    monkeypatch.setattr(attendance_tokens, "_now", lambda: frozen_moment)

    admin = await user_factory(role="admin")
    student = await user_factory()
    event = models.Event(
        title="Repair ticket event",
        starts_at=frozen_moment + timedelta(hours=1),
        ends_at=frozen_moment + timedelta(hours=2),
        created_by=admin.id,
        is_active=True,
    )
    db_session.add(event)
    await db_session.commit()
    await db_session.refresh(event)

    badge_material = "legacy-event-badge-material"
    stale_signature = attendance_tokens.compute_secret_hmac("retired-badge-material")
    db_session.add(
        models.EventAttendance(
            event_id=event.id,
            user_id=student.id,
            registered_at=frozen_moment,
            qr_secret=badge_material,
            qr_hmac=stale_signature,
        )
    )
    await db_session.commit()

    async with VectorService(db_session) as vector_service:
        service = EventService(uow_from_session(db_session), vector_service)
        ticket = await service.get_attendance_ticket(event.id, student.id)

    assert ticket is not None
    assert ticket.event_id == event.id

    persisted = (
        await db_session.execute(
            select(models.EventAttendance).where(
                models.EventAttendance.event_id == event.id,
                models.EventAttendance.user_id == student.id,
            )
        )
    ).scalar_one()
    await db_session.refresh(persisted)
    assert persisted.qr_secret == badge_material
    assert persisted.qr_hmac == attendance_tokens.compute_secret_hmac(badge_material)
    payload = attendance_tokens.verify_token(
        ticket.qr_token,
        persisted,
        now=frozen_moment,
    )
    assert str(payload.event_id) == str(event.id)
    assert str(payload.user_id) == str(student.id)
    assert ticket.short_code == attendance_tokens.issue_short_code(persisted)
