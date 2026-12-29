"""Empirical N+1 Query Verification Tests.

Verifies that:
1. ChatCreationService.create_group fetches N group members in O(1) DB query via get_users_not_erased.
2. generate_schedule_reminders checks deduplication for N schedule lessons in O(1) batched query.
"""

import uuid
from datetime import timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import event, select

from app.models import Notification, Schedule
from app.models.schedule import Group
from app.repositories.chat_repository import ChatRepository
from app.repositories.user_repository import UserRepository
from app.services.chat.creation_service import ChatCreationService
from app.services.notifications.schedule_reminders import (
    build_schedule_reminder_message,
    generate_schedule_reminders,
)
from tests.helpers.schedule_lessons import FIXED_MONDAY_UTC, freeze_reminder_clock


def _track_sql_queries(db_session):
    """Attach an engine listener to collect executed SQL statements."""
    queries: list[str] = []
    sync_engine = db_session.bind.sync_engine

    def _before_execute(_conn, _cursor, statement, _params, _ctx, _many) -> None:
        queries.append(statement)

    event.listen(sync_engine, "before_cursor_execute", _before_execute)
    return queries, lambda: event.remove(
        sync_engine, "before_cursor_execute", _before_execute
    )


def _mock_uow(repo):
    """Create an async UnitOfWork mock wrapping real repository."""
    uow = MagicMock()
    uow.chats = repo
    uow.commit = AsyncMock()
    uow.__aenter__ = AsyncMock(return_value=uow)
    uow.__aexit__ = AsyncMock(return_value=False)
    return uow


@pytest.mark.asyncio
@pytest.mark.parametrize("n_members", [2, 5, 10, 20, 50])
async def test_chat_creation_service_get_users_by_ids_is_o1(
    db_session, user_factory, n_members
):
    """Empirically verify ChatCreationService.create_group executes exactly 1 batch user query regardless of N."""
    group_id = uuid.uuid4()
    group = Group(id=group_id, name=f"Group {n_members}", course=1, faculty="CS")
    db_session.add(group)
    await db_session.flush()

    creator = await user_factory(group_id=group_id)
    members = [await user_factory(group_id=group_id) for _ in range(n_members)]
    member_ids = [m.id for m in members]
    await db_session.flush()

    repo = ChatRepository(db_session)
    uow = _mock_uow(repo)

    svc = ChatCreationService(uow, db_session, MagicMock())

    # Listen to SQL statements executed during create_group
    queries, cleanup = _track_sql_queries(db_session)

    with (
        patch("app.core.config.settings.chat_group_max_members", 100),
        patch(
            "app.services.chat.creation_service.invalidate_chat_participants_cache",
            new_callable=AsyncMock,
        ),
        patch(
            "app.services.chat.creation_service.invalidate_presence_audience_cache",
            new_callable=AsyncMock,
        ),
    ):
        result = await svc.create_group(creator, f"Group {n_members}", member_ids, "en")

    cleanup()

    assert result is not None
    assert len(result.participants) == n_members + 1

    # Filter queries that select from users table
    user_queries = [
        q for q in queries if "FROM users" in q or "from users" in q.lower()
    ]

    # Exactly 1 query should fetch user records by ID list (SELECT ... WHERE users.id IN (...))
    batch_user_queries = [q for q in user_queries if "IN (" in q.upper() or "IN (" in q]
    individual_user_queries = [
        q
        for q in user_queries
        if "users.id = " in q.lower() or "WHERE users.id = " in q
    ]

    assert len(batch_user_queries) == 1, (
        f"Expected exactly 1 batched user query for N={n_members}, got {len(batch_user_queries)} (Queries: {user_queries})"
    )
    assert len(individual_user_queries) == 0, (
        f"Expected 0 individual user queries for N={n_members}, got {len(individual_user_queries)}"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("n_lessons", [1, 5, 10, 20, 50])
async def test_notifications_dedupe_check_is_o1(
    db_session, user_factory, monkeypatch, n_lessons
):
    """Empirically verify schedule notification deduplication executes 1 batched query regardless of N lessons."""
    group_id = uuid.uuid4()
    group = Group(id=group_id, name=f"Group {n_lessons}", course=1, faculty="CS")
    db_session.add(group)
    await db_session.flush()

    user = await user_factory(group_id=group_id)
    # A fixed Monday: the lessons below must never fall on a Sunday.
    now_utc = FIXED_MONDAY_UTC
    freeze_reminder_clock(monkeypatch, now_utc)

    # Insert N lessons in schedule with lowercase weekday matching ck_schedule_weekday_valid
    lessons = []
    for i in range(n_lessons):
        start = now_utc + timedelta(minutes=5 + i)
        end = start + timedelta(minutes=45)
        les = Schedule(
            group_id=group_id,
            start_time=start,
            end_time=end,
            weekday=start.strftime("%A").lower(),
            subject=f"Subject {i}",
            teacher=f"Teacher {i}",
            room=f"Room {100 + i}",
        )
        db_session.add(les)
        lessons.append((les, start))

    await db_session.flush()

    with patch("app.core.config.settings.campus_timezone", "UTC"):
        expected_pairs: list[tuple[str, str]] = []
        for les, start in lessons:
            (
                title,
                _body,
                tag,
                _data,
                title_translations,
                _body_translations,
                dedupe_key,
            ) = build_schedule_reminder_message(les, occurrence_at=start)
            expected_key = dedupe_key or tag or title
            expected_title = title_translations.get("ru") or title
            expected_pairs.append((expected_key, expected_title))

        # Seed a matching reminder 3 hours ago (suppressed by the 4-hour window),
        # an unrelated key 1 hour ago (must not suppress), and when N >= 2 a
        # matching reminder 5 hours ago (outside the 4-hour window).
        suppressed_key, suppressed_title = expected_pairs[0]
        db_session.add(
            Notification(
                user_id=user.id,
                title=suppressed_title,
                type="schedule.reminder",
                url="/schedule",
                dedupe_key=suppressed_key,
                created_at=now_utc - timedelta(hours=3),
            )
        )
        db_session.add(
            Notification(
                user_id=user.id,
                title="Unrelated reminder",
                type="schedule.reminder",
                url="/schedule",
                dedupe_key="schedule-reminder:unrelated",
                created_at=now_utc - timedelta(hours=1),
            )
        )
        if n_lessons >= 2:
            expired_key, expired_title = expected_pairs[1]
            db_session.add(
                Notification(
                    user_id=user.id,
                    title=expired_title,
                    type="schedule.reminder",
                    url="/schedule",
                    dedupe_key=expired_key,
                    created_at=now_utc - timedelta(hours=5),
                )
            )
        await db_session.flush()

        queries, cleanup = _track_sql_queries(db_session)
        try:
            created = await generate_schedule_reminders(db_session, window_minutes=60)
        finally:
            cleanup()

        second_created = await generate_schedule_reminders(
            db_session, window_minutes=60
        )

    assert created == n_lessons - 1
    assert second_created == 0

    recent_rows = (
        await db_session.execute(
            select(Notification.dedupe_key, Notification.title).where(
                Notification.user_id == user.id,
                Notification.url == "/schedule",
                Notification.created_at >= now_utc - timedelta(minutes=1),
            )
        )
    ).all()
    assert {(row[0], row[1]) for row in recent_rows} == set(expected_pairs[1:])

    dedupe_queries = [q for q in queries if "from notifications" in q.lower()]
    assert len(dedupe_queries) == 1, (
        f"Expected exactly 1 batched deduplication query for N={n_lessons}, "
        f"got {len(dedupe_queries)} (Queries: {dedupe_queries})"
    )
    assert "dedupe_key in (" in dedupe_queries[0].lower()


@pytest.mark.asyncio
async def test_user_repository_get_users_by_ids_batching(db_session, user_factory):
    """Verify UserRepository.get_users_by_ids fetches multiple users in a single query."""
    users = [await user_factory() for _ in range(10)]
    user_ids = [u.id for u in users]
    await db_session.flush()

    repo = UserRepository(db_session)
    queries, cleanup = _track_sql_queries(db_session)

    fetched = await repo.get_users_by_ids(user_ids)
    cleanup()

    assert len(fetched) == len(user_ids)
    assert len(queries) == 1
    assert (
        "WHERE users.id IN" in queries[0] or "where users.id in" in queries[0].lower()
    )
