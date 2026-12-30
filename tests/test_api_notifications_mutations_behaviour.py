"""Behaviour tests for the schedule reminder deduplication window boundary."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from fastapi import Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api import notifications as api
from app.models import Group, Notification, Schedule
from tests.conftest import call_injected
from tests.test_check_schedule_dedupe_and_locks import _freeze_clock


def _english_request() -> Request:
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/v1/notifications/check-schedule",
            "headers": [(b"accept-language", b"en")],
            "query_string": b"",
        }
    )


async def _load_user_notifications(
    db_session: AsyncSession, user_id: uuid.UUID
) -> list[Notification]:
    result = await db_session.execute(
        select(Notification).where(Notification.user_id == user_id)
    )
    return list(result.scalars().all())


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("age", "expected_total"),
    [
        (timedelta(hours=3, minutes=59), 1),
        (timedelta(hours=4, minutes=1), 2),
    ],
    ids=["inside-four-hour-window", "past-four-hour-window"],
)
async def test_check_schedule_dedupe_window_uses_exact_four_hour_boundary(
    db_session: AsyncSession,
    user_factory: Any,
    monkeypatch: pytest.MonkeyPatch,
    age: timedelta,
    expected_total: int,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 0, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    group = Group(name=f"Linear Algebra Boundary {int(age.total_seconds())}")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)

    lesson = Schedule(
        group_id=group.id,
        subject="Linear Algebra",
        lesson_type="lecture",
        room="105",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 50, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 11, 20, tzinfo=UTC),
    )
    db_session.add(lesson)
    await db_session.flush()

    matched_lesson, occurrence = api.schedule_occurrences_in_window(
        [lesson],
        now_utc=fixed_now,
        window_end_utc=fixed_now + timedelta(minutes=120),
        campus_timezone=ZoneInfo("UTC"),
    )[0]
    title, _body, tag, _payload, _tt, _bt, dedupe_key = (
        api.build_schedule_reminder_message(
            matched_lesson, locale="en", occurrence_at=occurrence
        )
    )
    db_session.add(
        Notification(
            user_id=user.id,
            title=title,
            url="/schedule",
            dedupe_key=dedupe_key or tag or None,
            type="schedule.reminder",
            created_at=fixed_now - age,
        )
    )
    await db_session.commit()

    await call_injected(
        api.check_schedule_and_generate,
        _english_request(),
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )

    rows_after = await _load_user_notifications(db_session, user.id)
    assert len(rows_after) == expected_total
