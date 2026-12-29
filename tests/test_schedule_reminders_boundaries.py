"""Time windows, parity, templates and tenant scope of schedule reminders."""

from __future__ import annotations

import datetime as dt
import uuid
from types import SimpleNamespace
from typing import Protocol
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.dialects import postgresql
from sqlalchemy.event import listens_for
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ClauseElement, TextClause

from app.core.localization import translate
from app.core.tenant import bypass_rls_ctx, get_current_tenant, tenant_id_ctx
from app.models import Group, Notification, Schedule, User
from app.services.notifications import schedule_reminders


class _UserFactory(Protocol):
    async def __call__(
        self,
        *,
        role: str = "student",
        is_active: bool = True,
        group_id: uuid.UUID | None = None,
    ) -> User: ...


class _FixedDateTime(dt.datetime):
    _fixed_now: dt.datetime = dt.datetime(2026, 1, 5, 10, 0, tzinfo=dt.UTC)

    @classmethod
    def now(cls, tz: dt.tzinfo | None = None) -> dt.datetime:
        if tz is None:
            return cls._fixed_now.replace(tzinfo=None)
        return cls._fixed_now.astimezone(tz)


def _freeze_clock(monkeypatch: pytest.MonkeyPatch, instant: dt.datetime) -> None:
    _FixedDateTime._fixed_now = instant
    clock = SimpleNamespace(**vars(dt))
    clock.datetime = _FixedDateTime
    monkeypatch.setattr(schedule_reminders, "dt", clock)


class _FakeResult:
    def __init__(
        self,
        rows: list[tuple[object, ...]] | None = None,
        scalars: list[object] | None = None,
        value: object = None,
    ) -> None:
        self._rows = list(rows or ())
        self._scalars = list(scalars or ())
        self._value = value

    def __iter__(self):
        return iter(self._rows)

    def scalars(self) -> SimpleNamespace:
        return SimpleNamespace(all=lambda: list(self._scalars))

    def scalar_one_or_none(self) -> object:
        return self._value


def _lesson(**overrides: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "id": "lesson-1",
        "start_time": dt.datetime(2026, 7, 23, 10, 0, tzinfo=dt.UTC),
        "lesson_type": "lecture",
        "subject": "  Math  ",
        "group": SimpleNamespace(name="Group-101"),
        "group_id": uuid.UUID("11111111-1111-4111-8111-111111111111"),
        "teacher": "Prof. Ada",
        "room": "204",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def test_schedule_occurrence_in_window_missing_numeric_parity_and_boundaries() -> None:
    istanbul = ZoneInfo("Europe/Istanbul")
    missing_weekday = SimpleNamespace(
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 3, 0, tzinfo=dt.UTC),
    )
    assert (
        schedule_reminders._schedule_occurrence_in_window(
            missing_weekday,
            now_utc=dt.datetime(2026, 1, 4, 23, 55, tzinfo=dt.UTC),
            window_end_utc=dt.datetime(2026, 1, 5, 0, 5, tzinfo=dt.UTC),
            campus_timezone=istanbul,
        )
        is None
    )

    # 2026-01-05 is Monday of ISO week 2 (even); 2026-01-12 is ISO week 3 (odd).
    numeric_even = SimpleNamespace(
        weekday="0",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 3, 0, tzinfo=dt.UTC),
    )
    even_match = schedule_reminders._schedule_occurrence_in_window(
        numeric_even,
        now_utc=dt.datetime(2026, 1, 5, 0, 0, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 1, 5, 0, 10, tzinfo=dt.UTC),
        campus_timezone=istanbul,
    )
    assert even_match == dt.datetime(2026, 1, 5, 3, 0, tzinfo=istanbul)

    upper_match = schedule_reminders._schedule_occurrence_in_window(
        numeric_even,
        now_utc=dt.datetime(2026, 1, 4, 23, 50, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 1, 5, 0, 0, tzinfo=dt.UTC),
        campus_timezone=istanbul,
    )
    assert upper_match == dt.datetime(2026, 1, 5, 3, 0, tzinfo=istanbul)

    odd_only = SimpleNamespace(
        weekday="monday",
        parity="odd",
        start_time=dt.datetime(1970, 1, 5, 3, 0, tzinfo=dt.UTC),
    )
    odd_match = schedule_reminders._schedule_occurrence_in_window(
        odd_only,
        now_utc=dt.datetime(2026, 1, 11, 23, 55, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 1, 12, 0, 5, tzinfo=dt.UTC),
        campus_timezone=istanbul,
    )
    assert odd_match == dt.datetime(2026, 1, 12, 3, 0, tzinfo=istanbul)

    blank_parity = SimpleNamespace(
        weekday="monday",
        parity="   ",
        start_time=dt.datetime(1970, 1, 5, 3, 0, tzinfo=dt.UTC),
    )
    blank_match = schedule_reminders._schedule_occurrence_in_window(
        blank_parity,
        now_utc=dt.datetime(2026, 1, 11, 23, 55, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 1, 12, 0, 5, tzinfo=dt.UTC),
        campus_timezone=istanbul,
    )
    assert blank_match == dt.datetime(2026, 1, 12, 3, 0, tzinfo=istanbul)

    cross_week_match = schedule_reminders._schedule_occurrence_in_window(
        odd_only,
        now_utc=dt.datetime(2026, 1, 4, 23, 55, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 1, 12, 0, 5, tzinfo=dt.UTC),
        campus_timezone=istanbul,
    )
    assert cross_week_match == dt.datetime(2026, 1, 12, 3, 0, tzinfo=istanbul)

    new_york = ZoneInfo("America/New_York")
    dst_gap = SimpleNamespace(
        weekday="sunday",
        parity="both",
        start_time=dt.datetime(1970, 1, 4, 2, 30, tzinfo=dt.UTC),
    )
    dst_match = schedule_reminders._schedule_occurrence_in_window(
        dst_gap,
        now_utc=dt.datetime(2026, 3, 8, 6, 0, tzinfo=dt.UTC),
        window_end_utc=dt.datetime(2026, 3, 15, 7, 0, tzinfo=dt.UTC),
        campus_timezone=new_york,
    )
    assert dst_match == dt.datetime(2026, 3, 15, 2, 30, tzinfo=new_york)


def test_build_reminder_real_template_ru_locale_and_full_payload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")
    start = dt.datetime(2026, 7, 23, 10, 0, tzinfo=dt.UTC)
    group_id = uuid.UUID("11111111-1111-4111-8111-111111111111")
    lesson = _lesson(start_time=start, group_id=group_id)

    (
        title,
        body,
        tag,
        data_payload,
        title_translations,
        body_translations,
        dedupe,
    ) = schedule_reminders.build_schedule_reminder_message(lesson, locale="ru")

    assert title == "Скоро занятие: Math"
    assert body == "Начало: 23.07 · 10:00\nЛекция · ауд. 204 · Prof. Ada · Group-101"
    assert tag == "schedule-reminder:lesson-1"
    assert dedupe == f"schedule-reminder:lesson-1:{int(start.timestamp())}"
    assert data_payload["url"] == "/schedule"
    assert data_payload["group"] == "Group-101"
    assert data_payload["groupId"] == group_id
    assert data_payload["lessonType"] == "Лекция"
    assert data_payload["lessonTypeRaw"] == "lecture"
    assert data_payload["startsAt"] == "2026-07-23T10:00:00+00:00"
    assert data_payload["startTimestamp"] == int(start.timestamp())
    assert title_translations == {
        "ru": "Скоро занятие: Math",
        "en": "Upcoming class: Math",
    }
    assert body_translations == {
        "ru": "Начало: 23.07 · 10:00\nЛекция · ауд. 204 · Prof. Ada · Group-101",
        "en": "Starts at: Jul 23 · 10:00\nLecture · room 204 · Prof. Ada · Group-101",
    }


def test_build_reminder_missing_attrs_and_empty_filtering(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")
    start = dt.datetime(2026, 7, 23, 10, 0, tzinfo=dt.UTC)
    bare = SimpleNamespace()

    bare_with_occ = schedule_reminders.build_schedule_reminder_message(
        bare, occurrence_at=start
    )
    assert bare_with_occ[0] == "Upcoming class"
    assert bare_with_occ[2] == "schedule-reminder"
    assert "lessonId" not in bare_with_occ[3]
    assert "subject" not in bare_with_occ[3]
    assert "teacher" not in bare_with_occ[3]
    assert "room" not in bare_with_occ[3]
    assert "groupId" not in bare_with_occ[3]

    bare_no_occ = schedule_reminders.build_schedule_reminder_message(bare)
    assert bare_no_occ[0] == "Upcoming class"
    assert bare_no_occ[2] == "schedule-reminder"


def test_build_reminder_fallback_template_none_full_room_prefix_and_minimal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")
    monkeypatch.setattr(
        schedule_reminders,
        "render_notification_template",
        lambda *_args, **_kwargs: None,
    )
    start = dt.datetime(2026, 7, 23, 10, 0, tzinfo=dt.UTC)
    expected_ts = int(start.timestamp())

    full = schedule_reminders.build_schedule_reminder_message(
        _lesson(id="abc-1", subject="Math", room="204", teacher="Prof. Ada"),
        locale="ru",
        occurrence_at=start,
    )
    assert full[0] == "Скоро занятие: Math"
    assert full[1] == "Начало: 23.07 · 10:00\nЛекция · ауд. 204 · Prof. Ada"
    assert full[2] == f"schedule-reminder:abc-1:{expected_ts}"
    assert full[3]["url"] == "/schedule"
    assert full[3]["category"] == "schedule"

    prefixed = schedule_reminders.build_schedule_reminder_message(
        _lesson(subject=None, lesson_type=None, teacher=None, room="Room 101"),
        locale="ru",
        occurrence_at=start,
    )
    assert prefixed[1] == "Начало: 23.07 · 10:00\nRoom 101"

    minimal = schedule_reminders.build_schedule_reminder_message(
        SimpleNamespace(),
        locale="ru",
        occurrence_at=start,
    )
    assert minimal[0] == "Скоро занятие"
    assert minimal[1] == "Начало: 23.07 · 10:00\nПроверьте расписание для подробностей."
    assert minimal[2] == f"schedule-reminder:lesson:{expected_ts}"


def test_build_reminder_fallback_partial_template_dedupe_variants(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")
    start = dt.datetime(2026, 7, 23, 10, 0, tzinfo=dt.UTC)
    lesson = _lesson()

    monkeypatch.setattr(
        schedule_reminders,
        "render_notification_template",
        lambda *_args, **_kwargs: {"dedupeKey": "camel-key", "tag": "t1"},
    )
    assert (
        schedule_reminders.build_schedule_reminder_message(lesson, occurrence_at=start)[
            6
        ]
        == "camel-key"
    )

    monkeypatch.setattr(
        schedule_reminders,
        "render_notification_template",
        lambda *_args, **_kwargs: {
            "dedupeKey": "",
            "dedupe_key": "snake-key",
            "tag": "t1",
        },
    )
    assert (
        schedule_reminders.build_schedule_reminder_message(lesson, occurrence_at=start)[
            6
        ]
        == "snake-key"
    )

    monkeypatch.setattr(
        schedule_reminders,
        "render_notification_template",
        lambda *_args, **_kwargs: {"dedupeKey": "", "dedupe_key": "", "tag": "t1"},
    )
    assert (
        schedule_reminders.build_schedule_reminder_message(lesson, occurrence_at=start)[
            6
        ]
        == f"t1:{int(start.timestamp())}"
    )


@pytest.mark.asyncio
async def test_generate_schedule_reminders_default_window_is_six_minutes(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = dt.datetime(2026, 1, 5, 10, 0, tzinfo=dt.UTC)
    _freeze_clock(monkeypatch, fixed_now)
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")

    group = Group(name="Win-Group")
    db_session.add(group)
    await db_session.flush()
    await user_factory(is_active=True, group_id=group.id)

    outside = Schedule(
        group_id=group.id,
        subject="Late",
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 6, 30, tzinfo=dt.UTC),
        end_time=dt.datetime(1970, 1, 5, 11, 30, tzinfo=dt.UTC),
    )
    db_session.add(outside)
    await db_session.commit()

    assert await schedule_reminders.generate_schedule_reminders(db_session) == 0

    inside = Schedule(
        group_id=group.id,
        subject="Soon",
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 5, 30, tzinfo=dt.UTC),
        end_time=dt.datetime(1970, 1, 5, 11, 30, tzinfo=dt.UTC),
    )
    db_session.add(inside)
    await db_session.commit()

    assert await schedule_reminders.generate_schedule_reminders(db_session) == 1


@pytest.mark.asyncio
async def test_generate_schedule_reminders_rejects_an_unsupported_dialect(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with AsyncSession() as unsupported_db:
        monkeypatch.setattr(
            unsupported_db,
            "get_bind",
            lambda: SimpleNamespace(dialect=SimpleNamespace(name="other")),
        )
        with pytest.raises(RuntimeError) as exc_info:
            await schedule_reminders.generate_schedule_reminders(unsupported_db)
    assert str(exc_info.value) == "Unsupported reminder database dialect"


class _TenantSettingDatabase:
    """Run the raw tenant-setting statements against recorded SQL functions.

    ORM reads answer with no rows, or raise ``scan_error``.
    """

    def __init__(
        self,
        *,
        current: str | None,
        restore_fails: bool = False,
        scan_error: Exception | None = None,
    ) -> None:
        self.settings_written: list[tuple[str, str, int]] = []
        self._scan_error = scan_error
        self._engine = create_engine("sqlite://")

        def set_config(name: str, value: str, local: int) -> None:
            if restore_fails:
                raise ValueError("restore refused")
            self.settings_written.append((name, value, local))

        @listens_for(self._engine, "connect")
        def _provide_functions(dbapi_connection, _record) -> None:
            dbapi_connection.create_function(
                "current_setting", 2, lambda _name, _missing_ok: current
            )
            dbapi_connection.create_function("set_config", 3, set_config)

    async def execute(
        self, statement: object, params: dict[str, str] | None = None
    ) -> object:
        if isinstance(statement, TextClause):
            with self._engine.connect() as connection:
                result = connection.execute(statement, params or {})
                return _FakeResult(value=result.scalar_one_or_none())
        if self._scan_error is not None:
            raise self._scan_error
        return _FakeResult()


async def _run_as_postgresql(
    monkeypatch: pytest.MonkeyPatch, database: _TenantSettingDatabase
) -> int:
    async with AsyncSession() as session:
        monkeypatch.setattr(
            session,
            "get_bind",
            lambda: SimpleNamespace(dialect=SimpleNamespace(name="postgresql")),
        )
        monkeypatch.setattr(session, "execute", database.execute)
        return await schedule_reminders.generate_schedule_reminders(session)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("current", "restored"), [(None, ""), ("tenant-1", "tenant-1")]
)
async def test_generate_schedule_reminders_restores_the_tenant_setting(
    monkeypatch: pytest.MonkeyPatch, current: str | None, restored: str
) -> None:
    database = _TenantSettingDatabase(current=current)

    assert await _run_as_postgresql(monkeypatch, database) == 0

    # The last argument keeps the setting inside the transaction.
    assert database.settings_written == [("app.current_tenant", restored, 1)]


@pytest.mark.asyncio
async def test_generate_schedule_reminders_keeps_the_scan_error_when_restoring_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    database = _TenantSettingDatabase(
        current="tenant-1", restore_fails=True, scan_error=ValueError("scan failed")
    )

    with pytest.raises(ValueError, match="scan failed") as scan_exc:
        await _run_as_postgresql(monkeypatch, database)

    assert scan_exc.value.__notes__ == [
        "Tenant context restoration failed; roll back the transaction"
    ]


@pytest.mark.asyncio
async def test_generate_reminders_tenant_scoped_locks_and_same_tenant_dedupe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = dt.datetime(2026, 1, 5, 10, 0, tzinfo=dt.UTC)
    _freeze_clock(monkeypatch, fixed_now)
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")

    tenant_a, tenant_b = uuid.uuid4(), uuid.uuid4()
    group_a, group_b = uuid.uuid4(), uuid.uuid4()
    user_null_tenant, user_a, user_b = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    sched_a = _lesson(
        id=uuid.uuid4(),
        group_id=group_a,
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 2, tzinfo=dt.UTC),
    )
    sched_b = _lesson(
        id=uuid.uuid4(),
        group_id=group_b,
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 3, tzinfo=dt.UTC),
    )
    dedupe_a = (
        f"schedule-reminder:{sched_a.id}:"
        f"{int(dt.datetime(2026, 1, 5, 10, 2, tzinfo=dt.UTC).timestamp())}"
    )
    dedupe_b = (
        f"schedule-reminder:{sched_b.id}:"
        f"{int(dt.datetime(2026, 1, 5, 10, 3, tzinfo=dt.UTC).timestamp())}"
    )

    class _PgSession:
        bind = SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

        def __init__(self) -> None:
            self.statements: list[tuple[object, object]] = []

        def get_bind(self) -> SimpleNamespace:
            return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

        async def execute(
            self, statement: object, params: object = None
        ) -> _FakeResult:
            self.statements.append((statement, params))
            sql = str(statement)
            if "current_setting" in sql or "set_config" in sql:
                return await tenant_settings.execute(statement, params)
            if "pg_advisory_xact_lock" in sql:
                return _FakeResult()
            if "FROM schedule" in sql:
                return _FakeResult(
                    rows=[(sched_a, tenant_a, tenant_a), (sched_b, tenant_b, tenant_b)]
                )
            if "FROM users" in sql:
                return _FakeResult(
                    rows=[
                        (user_null_tenant, group_a, None),
                        (user_a, group_a, tenant_a),
                        (user_b, group_b, tenant_b),
                    ]
                )
            if "FROM notifications" in sql:
                return _FakeResult(rows=[(user_a, dedupe_a, tenant_a)])
            raise AssertionError(f"Unexpected query: {sql}")

    tenant_settings = _TenantSettingDatabase(current=None)
    session = _PgSession()
    created_calls: list[tuple[str, list[uuid.UUID]]] = []

    async def fake_create(
        _db: object, *, user_ids: list[uuid.UUID], **_kwargs: object
    ) -> int:
        assert bypass_rls_ctx.get() is False
        created_calls.append((get_current_tenant(), list(user_ids)))
        return len(user_ids)

    monkeypatch.setattr(
        schedule_reminders, "create_notifications_for_users", fake_create
    )
    bypass_token = bypass_rls_ctx.set(False)
    tenant_token = tenant_id_ctx.set("")
    try:
        count = await schedule_reminders.generate_schedule_reminders(session)
    finally:
        tenant_id_ctx.reset(tenant_token)
        bypass_rls_ctx.reset(bypass_token)

    assert count == 1
    assert created_calls == [(str(tenant_b), [user_b])]

    lock_keys = [
        params["dedupe_key"]
        for stmt, params in session.statements
        if "pg_advisory_xact_lock" in str(stmt) and isinstance(params, dict)
    ]
    assert lock_keys == sorted([dedupe_a, dedupe_b])

    assert tenant_settings.settings_written == [
        ("app.current_tenant", str(tenant_b), 1),
        ("app.current_tenant", "", 1),
    ]


@pytest.mark.asyncio
async def test_generate_reminders_sqlite_skips_out_of_window_empty_group_and_dedupe_bounds(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = dt.datetime(2026, 1, 5, 10, 0, tzinfo=dt.UTC)
    _freeze_clock(monkeypatch, fixed_now)
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")

    empty_group = Group(name="Empty-Group")
    active_group = Group(name="Active-Group")
    exact_group = Group(name="Exact-Group")
    db_session.add_all([empty_group, active_group, exact_group])
    await db_session.flush()

    active_user = await user_factory(is_active=True, group_id=active_group.id)
    exact_user = await user_factory(is_active=True, group_id=exact_group.id)

    s_out = Schedule(
        group_id=active_group.id,
        subject="OutOfWindow",
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 11, 0, tzinfo=dt.UTC),
        end_time=dt.datetime(1970, 1, 5, 12, 0, tzinfo=dt.UTC),
    )
    s_empty = Schedule(
        group_id=empty_group.id,
        subject="NoUsers",
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 2, tzinfo=dt.UTC),
        end_time=dt.datetime(1970, 1, 5, 11, 2, tzinfo=dt.UTC),
    )
    s_due = Schedule(
        group_id=active_group.id,
        subject="Due",
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 2, tzinfo=dt.UTC),
        end_time=dt.datetime(1970, 1, 5, 11, 2, tzinfo=dt.UTC),
    )
    s_exact = Schedule(
        group_id=exact_group.id,
        subject="ExactDup",
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 3, tzinfo=dt.UTC),
        end_time=dt.datetime(1970, 1, 5, 11, 3, tzinfo=dt.UTC),
    )
    db_session.add_all([s_out, s_empty, s_due, s_exact])
    await db_session.flush()

    due_ts = int(dt.datetime(2026, 1, 5, 10, 2, tzinfo=dt.UTC).timestamp())
    exact_ts = int(dt.datetime(2026, 1, 5, 10, 3, tzinfo=dt.UTC).timestamp())
    due_key = f"schedule-reminder:{s_due.id}:{due_ts}"
    exact_key = f"schedule-reminder:{s_exact.id}:{exact_ts}"
    seeded_notifications = [
        Notification(
            user_id=active_user.id,
            title="Other URL",
            body="body",
            type="news",
            url="/news",
            dedupe_key=due_key,
            created_at=fixed_now - dt.timedelta(minutes=1),
            read=False,
        ),
        Notification(
            user_id=active_user.id,
            title="Too old",
            body="body",
            type="schedule.reminder",
            url="/schedule",
            dedupe_key=due_key,
            created_at=fixed_now - dt.timedelta(minutes=240, seconds=30),
            read=False,
        ),
        Notification(
            user_id=exact_user.id,
            title="Boundary dup",
            body="body",
            type="schedule.reminder",
            url="/schedule",
            dedupe_key=exact_key,
            created_at=fixed_now - dt.timedelta(minutes=240),
            read=False,
        ),
    ]
    db_session.add_all(seeded_notifications)
    await db_session.commit()
    seeded_ids = [item.id for item in seeded_notifications]

    created = await schedule_reminders.generate_schedule_reminders(
        db_session, window_minutes=6
    )
    assert created == 1

    sent_users = (
        (
            await db_session.execute(
                select(Notification.user_id).where(
                    Notification.type == "schedule.reminder",
                    Notification.id.notin_(seeded_ids),
                )
            )
        )
        .scalars()
        .all()
    )
    assert sent_users == [active_user.id]


def test_build_schedule_reminder_message_keeps_tag_and_timestamps_dedupe(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")
    occurrence_at = dt.datetime(2026, 7, 23, 10, 0, tzinfo=dt.UTC)
    lesson = _lesson(id="lesson-42", start_time=occurrence_at)

    (
        _title,
        _body,
        tag,
        _data_payload,
        _title_translations,
        _body_translations,
        dedupe_value,
    ) = schedule_reminders.build_schedule_reminder_message(
        lesson, locale="en", occurrence_at=occurrence_at
    )

    assert tag == "schedule-reminder:lesson-42"
    assert (
        dedupe_value == f"schedule-reminder:lesson-42:{int(occurrence_at.timestamp())}"
    )


@pytest.mark.asyncio
async def test_generate_schedule_reminders_reschedules_within_four_hours_and_dedupes_repeat(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")
    t1 = dt.datetime(2026, 1, 5, 10, 2, tzinfo=dt.UTC)
    t2 = dt.datetime(2026, 1, 5, 10, 45, tzinfo=dt.UTC)
    _freeze_clock(monkeypatch, dt.datetime(2026, 1, 5, 10, 0, tzinfo=dt.UTC))

    group = Group(name="Reschedule-Group")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)

    lesson = Schedule(
        group_id=group.id,
        subject="Physics",
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 2, tzinfo=dt.UTC),
        end_time=dt.datetime(1970, 1, 5, 11, 32, tzinfo=dt.UTC),
    )
    db_session.add(lesson)
    await db_session.commit()

    assert (
        await schedule_reminders.generate_schedule_reminders(
            db_session, window_minutes=6
        )
        == 1
    )

    lesson.start_time = dt.datetime(1970, 1, 5, 10, 45, tzinfo=dt.UTC)
    lesson.end_time = dt.datetime(1970, 1, 5, 12, 15, tzinfo=dt.UTC)
    await db_session.commit()

    _freeze_clock(monkeypatch, dt.datetime(2026, 1, 5, 10, 43, tzinfo=dt.UTC))
    assert (
        await schedule_reminders.generate_schedule_reminders(
            db_session, window_minutes=6
        )
        == 1
    )
    assert (
        await schedule_reminders.generate_schedule_reminders(
            db_session, window_minutes=6
        )
        == 0
    )

    rows = (
        (
            await db_session.execute(
                select(Notification).where(Notification.user_id == user.id)
            )
        )
        .scalars()
        .all()
    )
    assert {row.dedupe_key for row in rows} == {
        f"schedule-reminder:{lesson.id}:{int(t1.timestamp())}",
        f"schedule-reminder:{lesson.id}:{int(t2.timestamp())}",
    }


@pytest.mark.asyncio
async def test_generate_reminders_chunks_large_user_in_list(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = dt.datetime(2026, 1, 5, 10, 0, tzinfo=dt.UTC)
    _freeze_clock(monkeypatch, fixed_now)
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")

    tenant_id = uuid.UUID(int=1)
    group_id = uuid.UUID(int=2)
    lesson = _lesson(
        id=uuid.UUID(int=3),
        group_id=group_id,
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 2, tzinfo=dt.UTC),
    )
    due_at = dt.datetime(2026, 1, 5, 10, 2, tzinfo=dt.UTC)
    dedupe_key = f"schedule-reminder:{lesson.id}:{int(due_at.timestamp())}"
    all_users = [uuid.UUID(int=100 + index) for index in range(33_000)]

    pg_dialect = postgresql.dialect()
    param_counts: list[int] = []
    notification_param_counts: list[int] = []
    queried_notification_users: set[uuid.UUID] = set()
    excluded_users: set[uuid.UUID] = set()
    notified_users: list[uuid.UUID] = []

    class _PgSession:
        bind = SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

        def get_bind(self) -> SimpleNamespace:
            return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

        async def execute(
            self, statement: ClauseElement, params: object = None
        ) -> _FakeResult:
            del params
            if isinstance(statement, TextClause):
                return _FakeResult()
            compiled = statement.compile(
                dialect=pg_dialect,
                compile_kwargs={"render_postcompile": True},
            )
            bound = compiled.params or {}
            param_counts.append(len(bound))
            sql = str(compiled)
            if "FROM schedule" in sql:
                return _FakeResult(rows=[(lesson, tenant_id, tenant_id)])
            if "FROM users" in sql:
                return _FakeResult(
                    rows=[(uid, group_id, tenant_id) for uid in all_users]
                )
            if "FROM notifications" in sql:
                notification_param_counts.append(len(bound))
                chunk_users = {
                    value for value in bound.values() if isinstance(value, uuid.UUID)
                }
                queried_notification_users.update(chunk_users)
                candidate = min(chunk_users - excluded_users, default=None)
                if candidate is None:
                    return _FakeResult()
                excluded_users.add(candidate)
                return _FakeResult(rows=[(candidate, dedupe_key, tenant_id)])
            raise AssertionError(f"Unexpected query: {sql}")

    async def fake_create(
        _db: object, *, user_ids: list[uuid.UUID], **_kwargs: object
    ) -> int:
        notified_users.extend(user_ids)
        return len(user_ids)

    monkeypatch.setattr(
        schedule_reminders, "create_notifications_for_users", fake_create
    )
    bypass_token = bypass_rls_ctx.set(False)
    tenant_token = tenant_id_ctx.set("")
    try:
        count = await schedule_reminders.generate_schedule_reminders(_PgSession())
    finally:
        tenant_id_ctx.reset(tenant_token)
        bypass_rls_ctx.reset(bypass_token)

    assert param_counts
    assert max(param_counts) <= 32_767
    assert len(notification_param_counts) >= 2
    assert queried_notification_users == set(all_users)
    assert len(excluded_users) == len(notification_param_counts)
    assert set(notified_users) == set(all_users) - excluded_users
    assert count == len(all_users) - len(excluded_users)


@pytest.mark.asyncio
async def test_generate_reminders_chunks_large_group_and_dedupe_in_lists(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = dt.datetime(2026, 1, 5, 10, 0, tzinfo=dt.UTC)
    _freeze_clock(monkeypatch, fixed_now)
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")
    monkeypatch.setattr(
        schedule_reminders,
        "build_schedule_reminder_message",
        lambda lesson, **_kwargs: (
            "Upcoming",
            "Body",
            f"schedule-reminder:{lesson.id}",
            {},
            {},
            {},
            f"schedule-reminder:{lesson.id}:1",
        ),
    )

    tenant_id = uuid.UUID(int=1)
    group_count = 10_005
    lessons = [
        _lesson(
            id=uuid.UUID(int=30_000 + index),
            group_id=uuid.UUID(int=10_000 + index),
            weekday="monday",
            parity="both",
            start_time=dt.datetime(1970, 1, 5, 10, 2, tzinfo=dt.UTC),
        )
        for index in range(group_count)
    ]
    user_by_group = {
        lesson.group_id: uuid.UUID(int=50_000 + index)
        for index, lesson in enumerate(lessons)
    }
    expected_dedupe_keys = {f"schedule-reminder:{lesson.id}:1" for lesson in lessons}

    pg_dialect = postgresql.dialect()
    param_counts: list[int] = []
    users_param_counts: list[int] = []
    notification_param_counts: list[int] = []
    dedupe_key_counts: list[int] = []
    queried_group_union: set[uuid.UUID] = set()
    queried_dedupe_union: set[str] = set()
    notified_users: list[uuid.UUID] = []

    class _PgSession:
        bind = SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

        def get_bind(self) -> SimpleNamespace:
            return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

        async def execute(
            self, statement: ClauseElement, params: object = None
        ) -> _FakeResult:
            del params
            if isinstance(statement, TextClause):
                return _FakeResult()
            compiled = statement.compile(
                dialect=pg_dialect,
                compile_kwargs={"render_postcompile": True},
            )
            bound = compiled.params or {}
            param_counts.append(len(bound))
            sql = str(compiled)
            if "FROM schedule" in sql:
                return _FakeResult(
                    rows=[(lesson, tenant_id, tenant_id) for lesson in lessons]
                )
            if "FROM users" in sql:
                users_param_counts.append(len(bound))
                queried_groups = {
                    value for value in bound.values() if isinstance(value, uuid.UUID)
                }
                queried_group_union.update(queried_groups)
                return _FakeResult(
                    rows=[
                        (user_by_group[gid], gid, tenant_id)
                        for gid in queried_groups
                        if gid in user_by_group
                    ]
                )
            if "FROM notifications" in sql:
                notification_param_counts.append(len(bound))
                chunk_keys = [
                    value
                    for value in bound.values()
                    if isinstance(value, str) and value.startswith("schedule-reminder:")
                ]
                dedupe_key_counts.append(len(chunk_keys))
                queried_dedupe_union.update(chunk_keys)
                return _FakeResult()
            raise AssertionError(f"Unexpected query: {sql}")

    async def fake_create(
        _db: object, *, user_ids: list[uuid.UUID], **_kwargs: object
    ) -> int:
        notified_users.extend(user_ids)
        return len(user_ids)

    monkeypatch.setattr(
        schedule_reminders, "create_notifications_for_users", fake_create
    )
    bypass_token = bypass_rls_ctx.set(False)
    tenant_token = tenant_id_ctx.set("")
    try:
        count = await schedule_reminders.generate_schedule_reminders(_PgSession())
    finally:
        tenant_id_ctx.reset(tenant_token)
        bypass_rls_ctx.reset(bypass_token)

    assert param_counts
    assert max(param_counts) <= 32_767
    assert len(users_param_counts) >= 2
    assert len(notification_param_counts) >= 4
    assert max(dedupe_key_counts) <= schedule_reminders.IN_LIST_CHUNK
    assert queried_group_union == set(user_by_group)
    assert queried_dedupe_union == expected_dedupe_keys
    assert len(notified_users) == group_count
    assert set(notified_users) == set(user_by_group.values())
    assert count == group_count


@pytest.mark.asyncio
async def test_generate_reminders_dedupes_across_window_exceeding_four_hours(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.services.notifications import delivery as notification_delivery

    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")
    lesson_start = dt.datetime(2026, 1, 5, 12, 0, tzinfo=dt.UTC)
    first_call_at = lesson_start - dt.timedelta(minutes=299)
    second_call_at = lesson_start - dt.timedelta(minutes=50)

    clock = SimpleNamespace(**vars(dt))
    clock.datetime = _FixedDateTime
    monkeypatch.setattr(notification_delivery, "dt", clock)
    _freeze_clock(monkeypatch, first_call_at)

    group = Group(name="Wide-Window-Group")
    db_session.add(group)
    await db_session.flush()
    user = await user_factory(is_active=True, group_id=group.id)
    user_id = user.id

    lesson = Schedule(
        group_id=group.id,
        subject="Chemistry",
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 12, 0, tzinfo=dt.UTC),
        end_time=dt.datetime(1970, 1, 5, 13, 30, tzinfo=dt.UTC),
    )
    db_session.add(lesson)
    await db_session.commit()

    first_created = await schedule_reminders.generate_schedule_reminders(
        db_session, window_minutes=300
    )
    assert first_created == 1
    await db_session.commit()

    _freeze_clock(monkeypatch, second_call_at)
    second_created = await schedule_reminders.generate_schedule_reminders(
        db_session, window_minutes=300
    )
    assert second_created == 0

    rows = (
        (
            await db_session.execute(
                select(Notification).where(Notification.user_id == user_id)
            )
        )
        .scalars()
        .all()
    )
    assert len(rows) == 1


@pytest.mark.asyncio
async def test_generate_schedule_reminders_includes_english_action_title(
    db_session: AsyncSession,
    user_factory: _UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = dt.datetime(2026, 1, 5, 10, 0, tzinfo=dt.UTC)
    _freeze_clock(monkeypatch, fixed_now)
    monkeypatch.setattr(schedule_reminders.settings, "campus_timezone", "UTC")

    group = Group(name="Action-Group")
    db_session.add(group)
    await db_session.flush()
    await user_factory(is_active=True, group_id=group.id)
    lesson = Schedule(
        group_id=group.id,
        subject="Chemistry",
        weekday="monday",
        parity="both",
        start_time=dt.datetime(1970, 1, 5, 10, 2, tzinfo=dt.UTC),
        end_time=dt.datetime(1970, 1, 5, 11, 2, tzinfo=dt.UTC),
    )
    db_session.add(lesson)
    await db_session.commit()

    captured_actions: list[list[dict[str, str]] | None] = []

    async def fake_create(
        _db: object,
        *,
        user_ids: list[uuid.UUID],
        actions: list[dict[str, str]] | None = None,
        **_kwargs: object,
    ) -> int:
        captured_actions.append(actions)
        return len(user_ids)

    monkeypatch.setattr(
        schedule_reminders, "create_notifications_for_users", fake_create
    )

    assert await schedule_reminders.generate_schedule_reminders(db_session) == 1
    assert len(captured_actions) == 1
    assert captured_actions[0] is not None
    assert len(captured_actions[0]) == 1
    action = captured_actions[0][0]
    assert action["action"] == "open-schedule"
    assert action["url"] == "/schedule"
    assert action["title"]
    assert action.get("title_en") == translate(
        "notifications.actions.open_schedule", locale="en"
    )
