import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import Executable

import app.models as models
from app.repositories.user_stats_repository import (
    UserAttendanceRow,
    UserStatsRepository,
    _as_utc,
    _attendance_statement,
)
from app.schemas.dtos import UserDTO
from app.services import attendance_tokens


@pytest.mark.asyncio
async def test_inherited_get_returns_public_user_dto(db_session, user_factory):
    user = await user_factory(email="stats-reader@example.com")
    user_id = user.id
    db_session.expunge_all()
    repo = UserStatsRepository(db_session)

    result = await repo.get(user_id)

    assert isinstance(result, UserDTO)
    assert result.id == user_id
    assert result.email == "stats-reader@example.com"
    assert result.is_active is True
    assert "hashed_password" not in result.model_dump()
    assert await repo.get(uuid.uuid4()) is None


@pytest.mark.asyncio
async def test_attendance_rows_name_only_current_registrations(
    db_session, user_factory
):
    now = datetime(2026, 9, 30, 12, tzinfo=UTC)
    window_start = now - timedelta(days=30)
    previous_start = now - timedelta(days=60)
    owner = await user_factory()
    registered_at = now - timedelta(days=5)
    starts = {
        "dropped from history": previous_start - timedelta(days=10),
        "first moment of the window": window_start,
        "previous window": previous_start + timedelta(days=10),
        "missed": window_start + timedelta(days=10),
        "attended": window_start + timedelta(days=20),
    }
    events = {
        title: models.Event(
            title=title,
            starts_at=when,
            ends_at=when + timedelta(hours=1),
            event_type="workshop",
            is_active=title != "dropped from history",
            created_by=owner.id,
        )
        for title, when in starts.items()
    }
    db_session.add_all(events.values())
    await db_session.flush()
    for title in (
        "dropped from history",
        "first moment of the window",
        "previous window",
        "attended",
    ):
        secret = attendance_tokens.generate_secret()
        db_session.add(
            models.EventAttendance(
                event_id=events[title].id,
                user_id=owner.id,
                registered_at=registered_at,
                qr_secret=secret,
                qr_hmac=attendance_tokens.compute_secret_hmac(secret),
            )
        )
    await db_session.flush()

    rows = await UserStatsRepository(db_session).get_attendance_stats_raw(
        owner.id, window_start, previous_start, now
    )

    def utc(value):
        return value.replace(tzinfo=UTC) if value and value.tzinfo is None else value

    assert {
        utc(row.starts_at): (
            bool(row.is_registered),
            row.title,
        )
        for row in rows
    } == {
        starts["first moment of the window"]: (
            True,
            "first moment of the window",
        ),
        starts["previous window"]: (True, None),
        starts["missed"]: (False, None),
        starts["attended"]: (True, "attended"),
    }
    assert all(not hasattr(row, "registered_at") for row in rows)
    assert "registered_at" not in UserAttendanceRow.__dataclass_fields__


NOW = datetime(2026, 9, 30, 12, 0, tzinfo=UTC)


WINDOW_START = NOW - timedelta(days=30)


PREVIOUS_START = NOW - timedelta(days=60)


class _EmptyMappingsResult:
    def mappings(self) -> list[dict[str, object]]:
        return []


class _CaptureSession:
    async def execute(self, statement: Executable) -> _EmptyMappingsResult:
        del statement
        return _EmptyMappingsResult()


@pytest.mark.asyncio
async def test_attendance_statement_masks_previous_registered_and_current_unregistered(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[models.User]],
) -> None:
    user = await user_factory()
    previous_registered_start = PREVIOUS_START + timedelta(days=10)
    current_unregistered_start = WINDOW_START + timedelta(days=10)
    current_registered_start = WINDOW_START + timedelta(days=20)
    registered_at = NOW - timedelta(days=5)

    previous_event = models.Event(
        title="Previous Registered Event",
        starts_at=previous_registered_start,
        ends_at=previous_registered_start + timedelta(hours=1),
        event_type="workshop",
        is_active=True,
        created_by=user.id,
        created_at=PREVIOUS_START - timedelta(days=10),
    )
    unregistered_event = models.Event(
        title="Current Unregistered Event",
        starts_at=current_unregistered_start,
        ends_at=current_unregistered_start + timedelta(hours=1),
        event_type="workshop",
        is_active=True,
        created_by=user.id,
        created_at=PREVIOUS_START - timedelta(days=10),
    )
    registered_event = models.Event(
        title="Current Registered Event",
        starts_at=current_registered_start,
        ends_at=current_registered_start + timedelta(hours=1),
        event_type="workshop",
        is_active=True,
        created_by=user.id,
        created_at=PREVIOUS_START - timedelta(days=10),
    )
    db_session.add_all([previous_event, unregistered_event, registered_event])
    await db_session.flush()

    db_session.add_all(
        [
            models.EventAttendance(
                event_id=previous_event.id,
                user_id=user.id,
                registered_at=registered_at,
                qr_secret=str(uuid.uuid4()),
                qr_hmac=str(uuid.uuid4()),
            ),
            models.EventAttendance(
                event_id=registered_event.id,
                user_id=user.id,
                registered_at=registered_at,
                qr_secret=str(uuid.uuid4()),
                qr_hmac=str(uuid.uuid4()),
            ),
        ]
    )
    await db_session.flush()

    rows = (
        await db_session.execute(
            _attendance_statement(user.id, WINDOW_START, PREVIOUS_START, NOW)
        )
    ).all()
    by_start = {_as_utc(row.starts_at): row for row in rows}

    # Registered event in [previous_start, window_start) masks title.
    prev_row = by_start[previous_registered_start]
    assert prev_row.is_registered is True
    assert prev_row.title is None
    assert not hasattr(prev_row, "registered_at")

    # Unregistered event in [window_start, now) masks title.
    unreg_row = by_start[current_unregistered_start]
    assert unreg_row.is_registered is False
    assert unreg_row.title is None
    assert not hasattr(unreg_row, "registered_at")

    # Registered event in [window_start, now) preserves title.
    reg_row = by_start[current_registered_start]
    assert reg_row.is_registered is True
    assert reg_row.title == "Current Registered Event"
    assert not hasattr(reg_row, "registered_at")


@pytest.mark.asyncio
async def test_get_summary_rows_rejects_unknown_kinds_with_sorted_names() -> None:
    repo = UserStatsRepository(_CaptureSession())

    with pytest.raises(
        ValueError,
        match=r"^Unknown summary kinds: \['alpha', 'bogus'\]$",
    ):
        await repo.get_summary_rows(
            uuid.uuid4(),
            WINDOW_START,
            PREVIOUS_START,
            NOW,
            kinds=["bogus", "alpha"],
        )
