"""Deduplication and lock ordering tests for schedule check reminders."""

from __future__ import annotations

import datetime as dt
import uuid
from datetime import UTC, datetime, timedelta, tzinfo
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import Request, Response
from sqlalchemy import select

from app.api import notifications as api
from app.models import Group, Notification, Schedule
from app.services.notifications import delivery as notification_delivery
from app.services.notifications import schedule_reminders
from tests.conftest import call_injected


def _make_frozen_clock(instant: datetime) -> tuple[type[datetime], SimpleNamespace]:
    class _DatetimeMeta(type):
        def __instancecheck__(cls, value: object) -> bool:
            return isinstance(value, datetime)

    class _Clock(datetime, metaclass=_DatetimeMeta):
        @classmethod
        def now(cls, tz: tzinfo | None = None) -> datetime:
            if tz is None:
                return instant.replace(tzinfo=None)
            return instant.astimezone(tz)

    clock = SimpleNamespace(**vars(dt))
    clock.datetime = _Clock
    return _Clock, clock


def _freeze_clock(monkeypatch: pytest.MonkeyPatch, instant: datetime) -> None:
    clock_cls, clock = _make_frozen_clock(instant)
    # Delivery stamps created_at through its own module clock.
    monkeypatch.setattr(api, "datetime", clock_cls)
    monkeypatch.setattr(notification_delivery, "dt", clock)
    monkeypatch.setattr(notification_delivery, "_is_push_configured", lambda: False)
    monkeypatch.setattr(api.settings, "campus_timezone", "UTC")


def _freeze_reminder_clock(monkeypatch: pytest.MonkeyPatch, instant: datetime) -> None:
    clock_cls, clock = _make_frozen_clock(instant)
    monkeypatch.setattr(schedule_reminders, "dt", clock)
    monkeypatch.setattr(schedule_reminders, "datetime", clock_cls)
    monkeypatch.setattr(notification_delivery, "dt", clock)
    monkeypatch.setattr(notification_delivery, "_is_push_configured", lambda: False)
    monkeypatch.setattr(api.settings, "campus_timezone", "UTC")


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
    db_session, user_id: uuid.UUID
) -> list[Notification]:
    result = await db_session.execute(
        select(Notification).where(Notification.user_id == user_id)
    )
    return list(result.scalars().all())


@pytest.mark.asyncio
async def test_check_schedule_creates_two_rows_for_two_same_subject_lessons_in_one_window(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 50, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    group = Group(name="Math Double Block")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)

    les1 = Schedule(
        group_id=group.id,
        subject="Mathematics",
        lesson_type="lecture",
        room="101",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 30, tzinfo=UTC),
    )
    les2 = Schedule(
        group_id=group.id,
        subject="Mathematics",
        lesson_type="practice",
        room="204",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 10, 40, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 12, 10, tzinfo=UTC),
    )
    db_session.add_all([les1, les2])
    await db_session.commit()

    request = _english_request()
    await call_injected(
        api.check_schedule_and_generate,
        request,
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )

    rows = await _load_user_notifications(db_session, user.id)
    assert len(rows) == 2
    t1 = int(datetime(2026, 1, 5, 9, 0, tzinfo=UTC).timestamp())
    t2 = int(datetime(2026, 1, 5, 10, 40, tzinfo=UTC).timestamp())
    assert {r.dedupe_key for r in rows} == {
        f"schedule-reminder:{les1.id}:{t1}",
        f"schedule-reminder:{les2.id}:{t2}",
    }
    assert any("101" in (r.body or "") for r in rows)
    assert any("204" in (r.body or "") for r in rows)

    await call_injected(
        api.check_schedule_and_generate,
        request,
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )

    rows_after = await _load_user_notifications(db_session, user.id)
    assert len(rows_after) == 2


@pytest.mark.asyncio
async def test_check_schedule_reminds_second_same_subject_lesson_when_first_exists_within_hour(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 50, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    group = Group(name="Math Existing Reminder")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)

    les1 = Schedule(
        group_id=group.id,
        subject="Mathematics",
        lesson_type="lecture",
        room="101",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 30, tzinfo=UTC),
    )
    les2 = Schedule(
        group_id=group.id,
        subject="Mathematics",
        lesson_type="practice",
        room="204",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 10, 40, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 12, 10, tzinfo=UTC),
    )
    db_session.add_all([les1, les2])
    await db_session.flush()

    t1 = int(datetime(2026, 1, 5, 9, 0, tzinfo=UTC).timestamp())
    t2 = int(datetime(2026, 1, 5, 10, 40, tzinfo=UTC).timestamp())
    db_session.add(
        Notification(
            user_id=user.id,
            title="Upcoming class: Mathematics",
            body="Earlier reminder",
            type="schedule.reminder",
            url="/schedule",
            dedupe_key=f"schedule-reminder:{les1.id}:{t1}",
            created_at=fixed_now - timedelta(minutes=20),
            read=False,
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

    rows = await _load_user_notifications(db_session, user.id)
    assert len(rows) == 2
    assert {r.dedupe_key for r in rows} == {
        f"schedule-reminder:{les1.id}:{t1}",
        f"schedule-reminder:{les2.id}:{t2}",
    }


@pytest.mark.asyncio
async def test_check_schedule_locks_user_then_candidate_keys_in_sorted_order_before_query(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 50, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    large_id = uuid.UUID("ffffffff-ffff-4fff-8fff-ffffffffffff")
    small_id = uuid.UUID("11111111-1111-4111-8111-111111111111")
    group_id = uuid.uuid4()
    user = SimpleNamespace(
        id=uuid.uuid4(),
        group_id=group_id,
        preferred_locale="en",
    )

    earlier = SimpleNamespace(
        id=large_id,
        group_id=group_id,
        subject="Physics",
        teacher="Prof. One",
        room="101",
        lesson_type="lecture",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 30, tzinfo=UTC),
        group=None,
    )
    later = SimpleNamespace(
        id=small_id,
        group_id=group_id,
        subject="Chemistry",
        teacher="Prof. Two",
        room="102",
        lesson_type="practice",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 10, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 40, tzinfo=UTC),
        group=None,
    )

    schedule_res = MagicMock()
    schedule_res.scalars.return_value.all.return_value = [earlier, later]
    existing_res = MagicMock()
    existing_res.all.return_value = []

    events: list[tuple[str, str]] = []

    # The route reads the lessons first and the stored reminders second.
    reads = iter([("schedule", schedule_res), ("existing", existing_res)])

    async def _fake_execute(stmt: object, *args: object, **kwargs: object) -> object:
        read, result = next(reads)
        events.append(("execute", read))
        return result

    async def _spy_lock(db: object, dedupe_key: str) -> None:
        events.append(("lock", dedupe_key))

    db = SimpleNamespace(execute=_fake_execute, commit=AsyncMock())

    monkeypatch.setattr(api, "lock_notification_dedupe", _spy_lock)
    monkeypatch.setattr(api, "create_notifications_for_users", AsyncMock())
    monkeypatch.setattr(
        api,
        "_collect_notifications",
        AsyncMock(
            return_value=api.NotificationsListOut(
                items=[], unread_count=0, has_more=False
            )
        ),
    )

    await call_injected(
        api.check_schedule_and_generate,
        _english_request(),
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db},
    )

    earlier_ts = int(datetime(2026, 1, 5, 9, 0, tzinfo=UTC).timestamp())
    later_ts = int(datetime(2026, 1, 5, 9, 10, tzinfo=UTC).timestamp())
    assert events == [
        ("execute", "schedule"),
        ("lock", f"schedule-check:{user.id}"),
        ("lock", f"schedule-reminder:{small_id}:{later_ts}"),
        ("lock", f"schedule-reminder:{large_id}:{earlier_ts}"),
        ("execute", "existing"),
    ]


@pytest.mark.asyncio
async def test_check_schedule_falls_back_to_title_dedupe_only_when_lesson_has_no_dedupe_key(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 50, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    group = Group(name="Physics Empty Key")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)

    les1 = Schedule(
        group_id=group.id,
        subject="Physics",
        lesson_type="lecture",
        room="301",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 30, tzinfo=UTC),
    )
    les2 = Schedule(
        group_id=group.id,
        subject="Physics",
        lesson_type="practice",
        room="302",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 20, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 50, tzinfo=UTC),
    )
    db_session.add_all([les1, les2])
    await db_session.commit()

    monkeypatch.setattr(
        api,
        "build_schedule_reminder_message",
        lambda *args, **kwargs: (
            "Upcoming class: Physics",
            "Body",
            "",
            {},
            {"en": "Upcoming class: Physics"},
            {"en": "Body"},
            "",
        ),
    )

    locked_keys: list[str] = []

    async def _spy_lock(db: object, dedupe_key: str) -> None:
        locked_keys.append(dedupe_key)

    monkeypatch.setattr(api, "lock_notification_dedupe", _spy_lock)

    request = _english_request()
    await call_injected(
        api.check_schedule_and_generate,
        request,
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )

    rows = await _load_user_notifications(db_session, user.id)
    assert len(rows) == 1
    assert locked_keys == [f"schedule-check:{user.id}"]

    await call_injected(
        api.check_schedule_and_generate,
        request,
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )

    rows_after = await _load_user_notifications(db_session, user.id)
    assert len(rows_after) == 1
    assert locked_keys == [
        f"schedule-check:{user.id}",
        f"schedule-check:{user.id}",
    ]


@pytest.mark.asyncio
async def test_check_schedule_does_not_repeat_reminder_after_one_hour_within_lookahead(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 0, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    group = Group(name="Linear Algebra Lookahead")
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
    await db_session.commit()

    request = _english_request()
    await call_injected(
        api.check_schedule_and_generate,
        request,
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )
    initial_rows = await _load_user_notifications(db_session, user.id)
    assert len(initial_rows) == 1

    _freeze_clock(monkeypatch, fixed_now + timedelta(minutes=61))
    await call_injected(
        api.check_schedule_and_generate,
        request,
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )

    rows_after = await _load_user_notifications(db_session, user.id)
    assert len(rows_after) == 1


@pytest.mark.asyncio
async def test_schedule_reminder_worker_does_not_repeat_reminder_created_by_check_schedule(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 0, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    group = Group(name="Discrete Math Overlap")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)

    lesson = Schedule(
        group_id=group.id,
        subject="Discrete Math",
        lesson_type="lecture",
        room="210",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 8, 45, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 15, tzinfo=UTC),
    )
    db_session.add(lesson)
    await db_session.commit()

    await call_injected(
        api.check_schedule_and_generate,
        _english_request(),
        Response(),
        lookahead_minutes=60,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )
    initial_rows = await _load_user_notifications(db_session, user.id)
    assert len(initial_rows) == 1

    _freeze_reminder_clock(monkeypatch, fixed_now + timedelta(minutes=41))
    created = await schedule_reminders.generate_schedule_reminders(
        db_session, window_minutes=6
    )

    assert created == 0
    rows_after = await _load_user_notifications(db_session, user.id)
    assert len(rows_after) == 1


@pytest.mark.asyncio
async def test_rescheduled_lesson_within_four_hours_creates_new_reminder_and_dedupes_repeat(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 50, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    group = Group(name="Rescheduled Lesson")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)

    t1 = datetime(2026, 1, 5, 9, 0, tzinfo=UTC)
    t2 = datetime(2026, 1, 5, 10, 30, tzinfo=UTC)
    lesson = Schedule(
        group_id=group.id,
        subject="Physics",
        lesson_type="lecture",
        room="101",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 30, tzinfo=UTC),
    )
    db_session.add(lesson)
    await db_session.commit()

    (
        _title,
        _body,
        tag,
        _data,
        _tt,
        _bt,
        dedupe_value,
    ) = schedule_reminders.build_schedule_reminder_message(
        lesson, locale="en", occurrence_at=t1
    )
    assert tag == f"schedule-reminder:{lesson.id}"
    assert dedupe_value == f"schedule-reminder:{lesson.id}:{int(t1.timestamp())}"

    request = _english_request()
    await call_injected(
        api.check_schedule_and_generate,
        request,
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )
    first_rows = await _load_user_notifications(db_session, user.id)
    assert [row.dedupe_key for row in first_rows] == [
        f"schedule-reminder:{lesson.id}:{int(t1.timestamp())}"
    ]

    lesson.start_time = datetime(1970, 1, 5, 10, 30, tzinfo=UTC)
    lesson.end_time = datetime(1970, 1, 5, 12, 0, tzinfo=UTC)
    await db_session.commit()

    await call_injected(
        api.check_schedule_and_generate,
        request,
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )
    rescheduled_rows = await _load_user_notifications(db_session, user.id)
    expected_keys = {
        f"schedule-reminder:{lesson.id}:{int(t1.timestamp())}",
        f"schedule-reminder:{lesson.id}:{int(t2.timestamp())}",
    }
    assert {row.dedupe_key for row in rescheduled_rows} == expected_keys

    await call_injected(
        api.check_schedule_and_generate,
        request,
        Response(),
        lookahead_minutes=120,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )
    repeated_rows = await _load_user_notifications(db_session, user.id)
    assert {row.dedupe_key for row in repeated_rows} == expected_keys
    assert len(repeated_rows) == 2


@pytest.mark.asyncio
async def test_check_schedule_suppresses_legacy_bare_tag_within_four_hours_without_locking_bare_tag(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 50, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    group = Group(name="Legacy Tag Active Bell")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)

    lesson = Schedule(
        group_id=group.id,
        subject="Physics",
        lesson_type="lecture",
        room="101",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 30, tzinfo=UTC),
    )
    db_session.add(lesson)
    await db_session.flush()

    occurrence_ts = int(datetime(2026, 1, 5, 9, 0, tzinfo=UTC).timestamp())
    bare_tag = f"schedule-reminder:{lesson.id}"
    expected_key = f"{bare_tag}:{occurrence_ts}"
    db_session.add(
        Notification(
            user_id=user.id,
            title="Legacy reminder",
            body="Earlier reminder",
            type="schedule.reminder",
            url="/schedule",
            dedupe_key=bare_tag,
            created_at=fixed_now - timedelta(hours=1),
            read=False,
        )
    )
    await db_session.commit()

    locked_keys: list[str] = []

    async def _spy_lock(_db: object, dedupe_key: str) -> None:
        locked_keys.append(dedupe_key)

    monkeypatch.setattr(api, "lock_notification_dedupe", _spy_lock)

    await call_injected(
        api.check_schedule_and_generate,
        _english_request(),
        Response(),
        lookahead_minutes=60,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )

    rows = await _load_user_notifications(db_session, user.id)
    assert len(rows) == 1
    assert [row.dedupe_key for row in rows] == [bare_tag]
    assert bare_tag not in locked_keys
    assert locked_keys == [f"schedule-check:{user.id}", expected_key]


@pytest.mark.asyncio
async def test_check_schedule_allows_new_reminder_after_legacy_bare_tag_expires(
    db_session,
    user_factory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = datetime(2026, 1, 5, 8, 50, tzinfo=UTC)
    _freeze_clock(monkeypatch, fixed_now)

    group = Group(name="Legacy Tag Expired Bell")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)

    lesson = Schedule(
        group_id=group.id,
        subject="Physics",
        lesson_type="lecture",
        room="101",
        weekday="monday",
        parity="both",
        start_time=datetime(1970, 1, 5, 9, 0, tzinfo=UTC),
        end_time=datetime(1970, 1, 5, 10, 30, tzinfo=UTC),
    )
    db_session.add(lesson)
    await db_session.flush()

    occurrence_ts = int(datetime(2026, 1, 5, 9, 0, tzinfo=UTC).timestamp())
    bare_tag = f"schedule-reminder:{lesson.id}"
    expected_key = f"{bare_tag}:{occurrence_ts}"
    db_session.add(
        Notification(
            user_id=user.id,
            title="Legacy reminder",
            body="Stale reminder",
            type="schedule.reminder",
            url="/schedule",
            dedupe_key=bare_tag,
            created_at=fixed_now - timedelta(hours=4, minutes=1),
            read=False,
        )
    )
    await db_session.commit()

    await call_injected(
        api.check_schedule_and_generate,
        _english_request(),
        Response(),
        lookahead_minutes=60,
        user=user,
        provides={"AsyncDatabaseSession": db_session},
    )

    rows = await _load_user_notifications(db_session, user.id)
    assert len(rows) == 2
    assert {row.dedupe_key for row in rows} == {bare_tag, expected_key}
