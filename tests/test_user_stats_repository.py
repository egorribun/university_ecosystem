import uuid
from datetime import UTC, datetime, timedelta

import pytest

import app.models as models
from app.repositories.user_stats_repository import UserStatsRepository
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
            is_active=True,
            created_by=owner.id,
        )
        for title, when in starts.items()
    }
    db_session.add_all(events.values())
    await db_session.flush()
    for title in ("previous window", "attended"):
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
            utc(row.registered_at),
        )
        for row in rows
    } == {
        starts["previous window"]: (True, None, None),
        starts["missed"]: (False, None, None),
        starts["attended"]: (True, "attended", registered_at),
    }
