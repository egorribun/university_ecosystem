"""POST /notifications/check-schedule matches lessons stored on the reference week."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.auth.security import get_password_hash
from app.core.config import settings
from app.models import Group, Notification, Schedule
from app.services.notifications.schedule_reminders import (
    schedule_occurrences_in_window,
    schedule_window_weekdays,
)
from tests.helpers.schedule_lessons import reference_week_fields
from tests.helpers.synthetic_credentials import make_test_password

MOSCOW = ZoneInfo("Europe/Moscow")
# 2030-01-07 is a Monday and ISO week 2 (even).
MONDAY_0920 = datetime(2030, 1, 7, 9, 20, tzinfo=MOSCOW).astimezone(UTC)


def _lesson(weekday: str, hour: int, minute: int, parity: str | None = None):
    start = datetime(1970, 1, 5, hour, minute)
    return SimpleNamespace(
        id=uuid.uuid4(),
        weekday=weekday,
        parity=parity,
        start_time=start,
        end_time=start + timedelta(hours=1),
    )


def test_window_weekdays_cover_every_local_day_in_the_window() -> None:
    late = datetime(2030, 1, 7, 23, 50, tzinfo=MOSCOW).astimezone(UTC)

    values = schedule_window_weekdays(
        now_utc=late,
        window_end_utc=late + timedelta(minutes=30),
        campus_timezone=MOSCOW,
    )

    assert values == {"monday", "0", "tuesday", "1"}


def test_window_weekdays_follow_the_campus_zone_not_utc() -> None:
    # 22:30 UTC on Sunday is already Monday in Moscow.
    now = datetime(2030, 1, 6, 22, 30, tzinfo=UTC)

    values = schedule_window_weekdays(
        now_utc=now, window_end_utc=now + timedelta(minutes=15), campus_timezone=MOSCOW
    )

    assert values == {"monday", "0"}


def test_occurrences_match_the_wall_time_in_the_campus_zone_and_sort() -> None:
    later = _lesson("monday", 9, 35)
    sooner = _lesson("monday", 9, 30)
    too_late = _lesson("monday", 10, 5)
    other_day = _lesson("tuesday", 9, 30)

    found = schedule_occurrences_in_window(
        [later, sooner, too_late, other_day],
        now_utc=MONDAY_0920,
        window_end_utc=MONDAY_0920 + timedelta(minutes=20),
        campus_timezone=MOSCOW,
    )

    assert [lesson for lesson, _ in found] == [sooner, later]
    assert found[0][1] == datetime(2030, 1, 7, 9, 30, tzinfo=MOSCOW)


@pytest.mark.parametrize(
    ("parity", "matches"),
    [("even", True), ("odd", False), ("both", True), (None, True)],
)
def test_parity_is_checked_against_the_iso_week(
    parity: str | None, matches: bool
) -> None:
    lesson = _lesson("monday", 9, 30, parity)

    found = schedule_occurrences_in_window(
        [lesson],
        now_utc=MONDAY_0920,
        window_end_utc=MONDAY_0920 + timedelta(minutes=20),
        campus_timezone=MOSCOW,
    )

    assert bool(found) is matches


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("minutes", "expected"), [(10, True), (180, False)], ids=["inside", "outside"]
)
async def test_route_reminds_only_for_lessons_inside_the_window(
    async_client: AsyncClient,
    user_factory,
    db_session,
    monkeypatch: pytest.MonkeyPatch,
    minutes: int,
    expected: bool,
) -> None:
    monkeypatch.setattr(settings, "campus_timezone", "Europe/Moscow")
    group = Group(id=uuid.uuid4(), name="Window Group", course=1, faculty="CS")
    db_session.add(group)
    await db_session.commit()
    password = make_test_password()
    user = await user_factory(
        hashed_password=await get_password_hash(password),
        is_active=True,
        group_id=group.id,
    )
    login = await async_client.post(
        "/auth/login",
        data={"username": user.email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    token = login.cookies.get("access_token_v2")
    async_client.cookies.delete("access_token_v2")
    await async_client.get("/auth/csrf-cookie")
    db_session.add(
        Schedule(
            group_id=group.id,
            subject="Algebra",
            **reference_week_fields(datetime.now(UTC) + timedelta(minutes=minutes)),
        )
    )
    await db_session.commit()

    response = await async_client.post(
        "/notifications/check-schedule",
        params={"lookahead_minutes": 30},
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 200, response.text
    stored = (
        (
            await db_session.execute(
                select(Notification).where(
                    Notification.user_id == user.id,
                    Notification.type == "schedule.reminder",
                )
            )
        )
        .scalars()
        .all()
    )
    assert bool(stored) is expected
