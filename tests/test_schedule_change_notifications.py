"""Lesson changes notify the affected groups once (topic ``schedule.changed``)."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import select
from sqlalchemy.dialects import postgresql
from sqlalchemy.sql.elements import ClauseElement

from app import models
from app.core.events import ScheduleDeleted, ScheduleUpdated
from app.services.event_handlers import handle_schedule_changed
from app.services.notifications.schedule_changes import (
    SCHEDULE_CHANGE_TOPIC,
    _active_members,
    _weekday,
    is_significant_change,
    notify_about_schedule_change,
)


def _state(group_id: uuid.UUID, **overrides: object) -> dict[str, object]:
    state: dict[str, object] = {
        "group_id": str(group_id),
        "subject": "Physics",
        "teacher": "Dr. Curie",
        "room": "101",
        "weekday": "monday",
        "start_time": "2026-09-28T09:00:00+00:00",
        "end_time": "2026-09-28T10:30:00+00:00",
        "parity": "both",
        "lesson_type": None,
    }
    state.update(overrides)
    return state


async def _group(db_session, name: str) -> models.Group:
    group = models.Group(name=name)
    db_session.add(group)
    await db_session.flush()
    return group


async def _notifications(db_session) -> list[models.Notification]:
    rows = await db_session.execute(select(models.Notification))
    return list(rows.scalars())


def test_significance_rules() -> None:
    group_id = uuid.uuid4()
    assert is_significant_change(_state(group_id), _state(group_id)) is False
    # Linking the teacher's account alone is not a change a student sees.
    linked = {**_state(group_id), "teacher_id": str(uuid.uuid4())}
    assert is_significant_change(_state(group_id), linked) is False
    assert is_significant_change(_state(group_id), _state(group_id, room="202"))
    assert is_significant_change(_state(group_id), None) is True
    assert is_significant_change({}, None) is False


@pytest.mark.asyncio
async def test_change_notifies_active_group_members_once(
    db_session, user_factory
) -> None:
    group = await _group(db_session, "CHANGE-1")
    other = await _group(db_session, "CHANGE-OTHER")
    first = await user_factory(group_id=group.id)
    second = await user_factory(group_id=group.id)
    await user_factory(group_id=group.id, is_active=False)
    await user_factory(group_id=other.id)
    schedule_id = uuid.uuid4()
    previous, current = _state(group.id), _state(group.id, room="202")

    with patch(
        "app.services.notifications.delivery._is_push_configured", return_value=False
    ):
        created = await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id=schedule_id,
            previous=previous,
            current=current,
        )
        repeated = await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id=schedule_id,
            previous=previous,
            current=current,
        )

    assert created == 2
    assert repeated == 0
    rows = await _notifications(db_session)
    assert {row.user_id for row in rows} == {first.id, second.id}
    row = rows[0]
    assert row.type == "schedule.change"
    assert row.url == "/schedule"
    assert row.dedupe_key.startswith(f"schedule-change:{schedule_id}:")
    assert row.title == "Изменение занятия: Physics"
    assert row.title_en == "Class change: Physics"
    assert "Занятие перенесено или изменено" in (row.body or "")
    assert "ауд. 202" in (row.body or "")
    assert "The class was rescheduled or changed" in (row.body_en or "")
    assert "room 202" in (row.body_en or "")


@pytest.mark.asyncio
async def test_cancellation_and_group_move_reach_every_affected_group(
    db_session, user_factory
) -> None:
    before = await _group(db_session, "MOVE-FROM")
    after = await _group(db_session, "MOVE-TO")
    leaving = await user_factory(group_id=before.id)
    joining = await user_factory(group_id=after.id)

    with patch(
        "app.services.notifications.delivery._is_push_configured", return_value=False
    ):
        moved = await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id=uuid.uuid4(),
            previous=_state(before.id),
            current=_state(after.id),
        )
        cancelled = await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id=uuid.uuid4(),
            previous=_state(after.id),
            current=None,
        )
        unchanged = await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id=uuid.uuid4(),
            previous=_state(after.id),
            current=_state(after.id),
        )

    assert moved == 2
    assert cancelled == 1
    assert unchanged == 0
    rows = await _notifications(db_session)
    assert sorted(row.user_id for row in rows) == sorted(
        [leaving.id, joining.id, joining.id]
    )
    assert any("The class was cancelled" in (row.body_en or "") for row in rows)
    assert any("Занятие отменено" in (row.body or "") for row in rows)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("event", "expected_current"),
    [
        (
            ScheduleUpdated(
                schedule_id="s-1",
                previous_state={"room": "101"},
                current_state={"room": "202"},
            ),
            {"room": "202"},
        ),
        (ScheduleDeleted(schedule_id="s-1", previous_state={"room": "101"}), None),
    ],
)
async def test_handler_forwards_snapshots(event, expected_current) -> None:
    session = MagicMock()
    session.commit = AsyncMock()
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=session)
    context.__aexit__ = AsyncMock(return_value=False)

    with (
        patch("app.services.event_handlers.async_session", return_value=context),
        patch(
            "app.services.notifications.schedule_changes.notify_about_schedule_change",
            new=AsyncMock(return_value=1),
        ) as notify,
    ):
        await handle_schedule_changed(event)

    notify.assert_awaited_once_with(
        session,
        schedule_id="s-1",
        event_id=event.event_id,
        previous={"room": "101"},
        current=expected_current,
    )
    session.commit.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "event",
    [
        ScheduleUpdated(current_state={"room": "202"}),
        ScheduleUpdated(schedule_id="s-1", current_state={"room": "202"}),
    ],
)
async def test_handler_skips_legacy_events_without_a_snapshot(event) -> None:
    with (
        patch("app.services.event_handlers.async_session") as session_factory,
        patch(
            "app.services.notifications.schedule_changes.notify_about_schedule_change",
            new=AsyncMock(),
        ) as notify,
        patch("app.services.event_handlers.logger") as logger,
    ):
        await handle_schedule_changed(event)

    session_factory.assert_not_called()
    notify.assert_not_awaited()
    logger.info.assert_called_once_with(
        "Skipping schedule notification without a change snapshot"
    )


def test_topic_is_the_canonical_schedule_topic() -> None:
    from app.core.notification_contract import CANONICAL_NOTIFICATION_TOPICS

    assert SCHEDULE_CHANGE_TOPIC == "schedule.changed"
    assert SCHEDULE_CHANGE_TOPIC in CANONICAL_NOTIFICATION_TOPICS


@pytest.mark.asyncio
async def test_changes_without_a_reachable_group_or_member_notify_nobody(
    db_session,
) -> None:
    empty_group = await _group(db_session, "NO-MEMBERS")
    unknown = {"subject": "Physics", "group_id": "not-a-uuid"}

    assert (
        await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id="s-1",
            previous=unknown,
            current=None,
        )
        == 0
    )
    assert (
        await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id="s-2",
            previous={"subject": "Physics"},
            current=None,
        )
        == 0
    )
    assert (
        await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id="s-3",
            previous=_state(empty_group.id),
            current=None,
        )
        == 0
    )
    assert await _notifications(db_session) == []


@pytest.mark.asyncio
async def test_unparseable_times_and_unknown_weekdays_are_left_out(
    db_session, user_factory
) -> None:
    group = await _group(db_session, "LOOSE-STATE")
    await user_factory(group_id=group.id)
    previous = _state(group.id)
    current = _state(
        group.id, weekday="funday", start_time="not-a-time", end_time=None, room="303"
    )

    with patch(
        "app.services.notifications.delivery._is_push_configured", return_value=False
    ):
        created = await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id="s-4",
            previous=previous,
            current=current,
        )

    assert created == 1
    (row,) = await _notifications(db_session)
    assert "funday" not in (row.body_en or "")
    assert "not-a-time" not in (row.body_en or "")
    assert "room 303" in (row.body_en or "")


@pytest.mark.asyncio
async def test_start_only_time_is_rendered_without_a_range(
    db_session, user_factory
) -> None:
    group = await _group(db_session, "START-ONLY")
    await user_factory(group_id=group.id)

    with patch(
        "app.services.notifications.delivery._is_push_configured", return_value=False
    ):
        await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id="s-5",
            previous=_state(group.id),
            current=_state(group.id, end_time=None),
        )

    (row,) = await _notifications(db_session)
    assert "09:00" in (row.body_en or "")
    assert "–" not in (row.body_en or "")


async def _capture_delivery(db_session, *, previous, current, schedule_id):
    deliver = AsyncMock(return_value=1)
    with patch(
        "app.services.notifications.schedule_changes.create_notifications_for_users",
        deliver,
    ):
        created = await notify_about_schedule_change(
            db_session,
            event_id="change-1",
            schedule_id=schedule_id,
            previous=previous,
            current=current,
        )
    assert created == 1
    deliver.assert_awaited_once()
    return deliver.await_args.kwargs


@pytest.mark.asyncio
async def test_delivery_carries_the_exact_localized_change(
    db_session, user_factory
) -> None:
    group = await _group(db_session, "EXACT")
    member = await user_factory(group_id=group.id)
    schedule_id = uuid.uuid4()
    previous = _state(group.id)
    current = _state(group.id, room="202", weekday="Monday")

    kwargs = await _capture_delivery(
        db_session, previous=previous, current=current, schedule_id=schedule_id
    )

    ru_body = "Занятие перенесено или изменено\nПонедельник 09:00–10:30 · ауд. 202 · Dr. Curie"
    en_body = "The class was rescheduled or changed\nMonday 09:00–10:30 · room 202 · Dr. Curie"
    assert kwargs == {
        # English is the default locale.
        "title": "Class change: Physics",
        "body": en_body,
        "title_translations": {
            "en": "Class change: Physics",
            "ru": "Изменение занятия: Physics",
        },
        "body_translations": {"en": en_body, "ru": ru_body},
        "type": "schedule.change",
        "url": "/schedule",
        "dedupe_key": (f"schedule-change:{schedule_id}:event:change-1"),
        "payload_data": {
            "url": "/schedule",
            "category": "schedule",
            "subject": "Physics",
            "lessonId": str(schedule_id),
        },
        "user_ids": [member.id],
        "topic": "schedule.changed",
        "push_via_outbox_only": True,
    }


@pytest.mark.asyncio
async def test_cancellation_describes_the_previous_lesson(
    db_session, user_factory
) -> None:
    group = await _group(db_session, "EXACT-CANCEL")
    await user_factory(group_id=group.id)

    kwargs = await _capture_delivery(
        db_session, previous=_state(group.id), current=None, schedule_id="s-9"
    )

    assert kwargs["body_translations"]["en"] == (
        "The class was cancelled\nMonday 09:00–10:30 · room 101 · Dr. Curie"
    )
    assert kwargs["dedupe_key"] == "schedule-change:s-9:event:change-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("unusable", ["not-a-uuid", "", None])
async def test_an_unusable_previous_group_does_not_hide_the_current_one(
    db_session, user_factory, unusable
) -> None:
    group = await _group(db_session, f"FALLBACK-{unusable}")
    member = await user_factory(group_id=group.id)

    kwargs = await _capture_delivery(
        db_session,
        previous={**_state(group.id), "group_id": unusable},
        current=_state(group.id, room="404"),
        schedule_id="s-10",
    )

    assert kwargs["user_ids"] == [member.id]


@pytest.mark.asyncio
async def test_a_missing_weekday_is_left_out_of_the_details(
    db_session, user_factory
) -> None:
    group = await _group(db_session, "NO-WEEKDAY")
    await user_factory(group_id=group.id)

    kwargs = await _capture_delivery(
        db_session,
        previous=_state(group.id),
        current=_state(group.id, weekday=None),
        schedule_id="s-11",
    )

    assert kwargs["body_translations"]["en"] == (
        "The class was rescheduled or changed\n09:00–10:30 · room 101 · Dr. Curie"
    )


@pytest.mark.asyncio
async def test_notify_about_schedule_change_chunks_large_user_in_list() -> None:
    group_id = uuid.UUID(int=1)
    schedule_id = uuid.UUID(int=2)
    members = [uuid.UUID(int=100 + index) for index in range(33_000)]
    excluded_first = members[0]
    excluded_last = members[-1]

    pg_dialect = postgresql.dialect()
    param_counts: list[int] = []
    dedupe_param_counts: list[int] = []
    dedupe_chunk_hits: list[uuid.UUID] = []

    class _PgSession:
        def get_bind(self) -> SimpleNamespace:
            return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

        async def execute(
            self, statement: ClauseElement, params: object = None
        ) -> SimpleNamespace:
            del params
            compiled = statement.compile(
                dialect=pg_dialect,
                compile_kwargs={"render_postcompile": True},
            )
            bound = compiled.params or {}
            param_counts.append(len(bound))
            sql = str(compiled)
            if "pg_advisory_xact_lock" in sql:
                return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: []))
            if "FROM users" in sql:
                return SimpleNamespace(
                    scalars=lambda: SimpleNamespace(all=lambda: list(members))
                )
            if "FROM notifications" in sql:
                dedupe_param_counts.append(len(bound))
                queried_users = {
                    value for value in bound.values() if isinstance(value, uuid.UUID)
                }
                hits = [
                    uid
                    for uid in (excluded_first, excluded_last)
                    if uid in queried_users
                ]
                dedupe_chunk_hits.extend(hits)
                return SimpleNamespace(
                    scalars=lambda: SimpleNamespace(all=lambda: hits)
                )
            raise AssertionError(f"Unexpected query: {sql}")

    deliver = AsyncMock(side_effect=lambda *_args, **kwargs: len(kwargs["user_ids"]))
    with patch(
        "app.services.notifications.schedule_changes.create_notifications_for_users",
        deliver,
    ):
        created = await notify_about_schedule_change(
            _PgSession(),
            event_id="change-bulk",
            schedule_id=schedule_id,
            previous=_state(group_id),
            current=_state(group_id, room="202"),
        )

    assert param_counts
    assert max(param_counts) <= 32_767
    assert len(dedupe_param_counts) >= 2
    assert set(dedupe_chunk_hits) == {excluded_first, excluded_last}
    deliver.assert_awaited_once()
    notified_user_ids = deliver.await_args.kwargs["user_ids"]
    assert created == 32_998
    assert len(notified_user_ids) == 32_998
    assert excluded_first not in notified_user_ids
    assert excluded_last not in notified_user_ids
    assert set(notified_user_ids) == set(members) - {excluded_first, excluded_last}


@pytest.mark.asyncio
async def test_active_members_chunks_large_group_in_list() -> None:
    unique_group_ids = [uuid.UUID(int=1_000 + index) for index in range(10_005)]
    group_ids = [*unique_group_ids, unique_group_ids[0]]
    member_by_group = {
        gid: uuid.UUID(int=20_000 + index) for index, gid in enumerate(unique_group_ids)
    }

    pg_dialect = postgresql.dialect()
    param_counts: list[int] = []
    queried_group_union: set[uuid.UUID] = set()

    class _PgSession:
        async def execute(
            self, statement: ClauseElement, params: object = None
        ) -> SimpleNamespace:
            del params
            compiled = statement.compile(
                dialect=pg_dialect,
                compile_kwargs={"render_postcompile": True},
            )
            bound = compiled.params or {}
            param_counts.append(len(bound))
            queried_groups = {
                value for value in bound.values() if isinstance(value, uuid.UUID)
            }
            queried_group_union.update(queried_groups)
            chunk_members = [
                member_by_group[gid]
                for gid in unique_group_ids
                if gid in queried_groups
            ]
            return SimpleNamespace(
                scalars=lambda: SimpleNamespace(all=lambda: chunk_members)
            )

    members = await _active_members(_PgSession(), group_ids)

    assert param_counts
    assert max(param_counts) <= 32_767
    assert len(param_counts) >= 2
    assert queried_group_union == set(unique_group_ids)
    assert len(members) == len(unique_group_ids)
    assert len(members) == len(set(members))
    assert set(members) == set(member_by_group.values())


@pytest.mark.asyncio
async def test_sunday_weekday_is_omitted_from_schedule_change_notifications(
    db_session, user_factory
) -> None:
    assert _weekday("sunday", "en") is None
    assert _weekday("sunday", "ru") is None
    expected_weekdays = {
        "monday": ("Monday", "Понедельник"),
        "tuesday": ("Tuesday", "Вторник"),
        "wednesday": ("Wednesday", "Среда"),
        "thursday": ("Thursday", "Четверг"),
        "friday": ("Friday", "Пятница"),
        "saturday": ("Saturday", "Суббота"),
    }
    for name, (english, russian) in expected_weekdays.items():
        assert _weekday(name, "en") == english
        assert _weekday(name, "ru") == russian

    group = await _group(db_session, "NO-SUNDAY")
    await user_factory(group_id=group.id)
    with patch(
        "app.services.notifications.delivery._is_push_configured", return_value=False
    ):
        created = await notify_about_schedule_change(
            db_session,
            event_id="change-sunday",
            schedule_id="s-sunday",
            previous=_state(group.id),
            current=_state(group.id, weekday="sunday", room="303"),
        )

    assert created == 1
    (row,) = await _notifications(db_session)
    for text in (row.body or "", row.body_en or ""):
        assert "sunday" not in text
        assert "Sunday" not in text
        assert "Воскресенье" not in text
    assert "room 303" in (row.body_en or "")
    assert "ауд. 303" in (row.body or "")
