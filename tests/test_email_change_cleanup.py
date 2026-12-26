import datetime as dt
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import select

from app.models import EmailChangeToken, User
from app.services import email_change_cleanup
from app.services.email_change_cleanup import (
    cleanup_stale_email_change_tokens,
)
from app.utils.email import RESET_TOKEN_EXPIRY_MINUTES
from tests.helpers.log_events import captured_log_events

pytestmark = pytest.mark.asyncio(loop_scope="session")


async def test_cleanup_stale_email_change_tokens_respects_retention(db_session):
    now = dt.datetime.now(dt.UTC)

    user = User(email="email-cleanup@example.com", hashed_password="x")
    db_session.add(user)
    await db_session.flush()

    expired_recent = EmailChangeToken(
        user_id=user.id,
        new_email="expired@example.com",
        token_hash="expired",
        expires_at=now - dt.timedelta(minutes=1),
        used=False,
        created_at=now - dt.timedelta(minutes=20),
    )
    very_old_unused = EmailChangeToken(
        user_id=user.id,
        new_email="very-old@example.com",
        token_hash="very-old",
        expires_at=now + dt.timedelta(minutes=10),
        used=False,
        created_at=now - dt.timedelta(minutes=40),
    )
    old_used = EmailChangeToken(
        user_id=user.id,
        new_email="old-used@example.com",
        token_hash="old-used",
        expires_at=now + dt.timedelta(minutes=5),
        used=True,
        created_at=now - dt.timedelta(minutes=35),
    )
    recent_active = EmailChangeToken(
        user_id=user.id,
        new_email="recent@example.com",
        token_hash="recent",
        expires_at=now + dt.timedelta(minutes=30),
        used=False,
        created_at=now - dt.timedelta(minutes=5),
    )

    db_session.add_all([expired_recent, very_old_unused, old_used, recent_active])
    await db_session.commit()

    cleaned = await cleanup_stale_email_change_tokens(now=now, retention_minutes=30)
    assert cleaned == 3

    db_session.expire_all()
    remaining = await db_session.execute(
        select(EmailChangeToken).order_by(EmailChangeToken.id)
    )
    tokens = remaining.scalars().all()
    assert {token.token_hash for token in tokens} == {"expired", "recent"}

    expired_record = next(token for token in tokens if token.token_hash == "expired")
    assert expired_record.used is True

    recent_record = next(token for token in tokens if token.token_hash == "recent")
    assert recent_record.used is False


async def test_cleanup_stale_email_change_tokens_default_retention(db_session):
    now = dt.datetime.now(dt.UTC)

    user = User(email="email-cleanup-default@example.com", hashed_password="x")
    db_session.add(user)
    await db_session.flush()

    stale = EmailChangeToken(
        user_id=user.id,
        new_email="stale@example.com",
        token_hash="stale",
        expires_at=now - dt.timedelta(minutes=RESET_TOKEN_EXPIRY_MINUTES + 1),
        used=False,
        created_at=now - dt.timedelta(minutes=RESET_TOKEN_EXPIRY_MINUTES + 1),
    )
    db_session.add(stale)
    await db_session.commit()

    cleaned = await cleanup_stale_email_change_tokens(now=now)
    assert cleaned >= 1  # May clean tokens from other tests too

    db_session.expire_all()
    remaining = await db_session.execute(
        select(EmailChangeToken.token_hash).where(
            EmailChangeToken.token_hash == "stale"
        )
    )
    assert list(remaining) == []


async def test_cleanup_stale_email_change_tokens_no_args_and_zero_deleted(db_session):
    mock_factory = MagicMock()
    mock_factory.return_value.__aenter__.return_value = db_session
    mock_factory.return_value.__aexit__ = AsyncMock()

    with patch("app.services.email_change_cleanup.async_session", mock_factory):
        cleaned = await cleanup_stale_email_change_tokens()
        assert cleaned == 0


def _token(user: User, name: str, *, created: dt.datetime, expires: dt.datetime):
    return EmailChangeToken(
        user_id=user.id,
        new_email=f"{name}@example.com",
        token_hash=name,
        expires_at=expires,
        used=False,
        created_at=created,
    )


async def _states(db_session, user: User) -> dict[str, bool]:
    db_session.expire_all()
    rows = await db_session.execute(
        select(EmailChangeToken.token_hash, EmailChangeToken.used).where(
            EmailChangeToken.user_id == user.id
        )
    )
    return dict(rows.all())


async def test_boundaries_are_inclusive_and_the_counts_are_logged(
    db_session, user_factory
):
    now = dt.datetime(2026, 5, 20, 12, tzinfo=dt.UTC)
    minute = dt.timedelta(minutes=1)
    user = await user_factory()
    user_id = user.id
    later = now + 10 * minute
    db_session.add_all(
        [
            _token(user, "at-cutoff", created=now - 30 * minute, expires=later),
            _token(user, "expiring-now", created=now - 5 * minute, expires=now),
            _token(user, "live", created=now - 5 * minute, expires=later),
        ]
    )
    spent = _token(user, "spent", created=now - 5 * minute, expires=now)
    spent.used = True
    db_session.add(spent)
    await db_session.commit()

    with captured_log_events(email_change_cleanup) as events:
        total = await cleanup_stale_email_change_tokens(
            db=db_session, now=now, retention_minutes=30
        )

    assert total == 2
    assert events == [
        {
            "event": "Cleaned %s pending address-change records (marked=%s, removed=%s)",
            "log_level": "info",
            "positional_args": (2, 1, 1),
        }
    ]
    assert await _states(db_session, SimpleNamespace(id=user_id)) == {
        "expiring-now": True,
        "live": False,
        "spent": True,
    }


@pytest.mark.parametrize(
    ("retention", "minutes"),
    [(None, RESET_TOKEN_EXPIRY_MINUTES), (-5, 0), (0, 0), (1, 1)],
)
async def test_retention_sets_the_cutoff_and_nothing_is_logged_for_nothing(
    retention: int | None, minutes: int
):
    now = dt.datetime(2026, 5, 20, 12, tzinfo=dt.UTC)
    db = SimpleNamespace(
        execute=AsyncMock(return_value=SimpleNamespace(rowcount=None)),
        commit=AsyncMock(),
    )

    with captured_log_events(email_change_cleanup) as events:
        total = await cleanup_stale_email_change_tokens(
            db=db, now=now, retention_minutes=retention
        )

    removal = db.execute.await_args_list[0].args[0]
    assert total == 0
    assert list(removal.compile().params.values()) == [
        now - dt.timedelta(minutes=minutes)
    ]
    assert events == []
    db.commit.assert_awaited_once()


async def test_the_current_moment_is_in_utc():
    db = SimpleNamespace(
        execute=AsyncMock(return_value=SimpleNamespace(rowcount=0)),
        commit=AsyncMock(),
    )

    await cleanup_stale_email_change_tokens(db=db, retention_minutes=0)

    removal = db.execute.await_args_list[0].args[0]
    (cutoff,) = removal.compile().params.values()
    assert cutoff.tzinfo is dt.UTC


async def test_marking_by_itself_leaves_a_token_at_the_cutoff_alone(
    db_session, user_factory
):
    now = dt.datetime(2026, 5, 20, 12, tzinfo=dt.UTC)
    minute = dt.timedelta(minutes=1)
    user = await user_factory()
    user_id = user.id
    db_session.add_all(
        [
            _token(user, "cutoff", created=now - 30 * minute, expires=now - minute),
            _token(user, "newer", created=now - 29 * minute, expires=now - minute),
        ]
    )
    await db_session.commit()
    statements: list[object] = []

    async def execute(statement):
        statements.append(statement)
        if len(statements) == 1:
            # The removal is left out, so the marking is seen on its own.
            return SimpleNamespace(rowcount=0)
        return await db_session.execute(statement)

    db = SimpleNamespace(execute=execute, commit=db_session.commit)

    total = await cleanup_stale_email_change_tokens(
        db=db, now=now, retention_minutes=30
    )

    assert total == 1
    assert await _states(db_session, SimpleNamespace(id=user_id)) == {
        "cutoff": False,
        "newer": True,
    }


async def test_a_result_without_a_row_count_counts_as_nothing():
    db = SimpleNamespace(
        execute=AsyncMock(return_value=SimpleNamespace()), commit=AsyncMock()
    )

    total = await cleanup_stale_email_change_tokens(
        db=db, now=dt.datetime(2026, 5, 20, 12, tzinfo=dt.UTC)
    )

    assert total == 0


async def test_an_owned_session_counts_from_the_given_moment(db_session, user_factory):
    now = dt.datetime(2020, 5, 20, 12, tzinfo=dt.UTC)
    minute = dt.timedelta(minutes=1)
    user = await user_factory()
    user_id = user.id
    db_session.add(
        _token(user, "young", created=now - 5 * minute, expires=now + minute)
    )
    await db_session.commit()
    factory = MagicMock()
    factory.return_value.__aenter__.return_value = db_session
    factory.return_value.__aexit__ = AsyncMock()

    with patch("app.services.email_change_cleanup.async_session", factory):
        total = await cleanup_stale_email_change_tokens(now=now, retention_minutes=30)

    assert total == 0
    assert await _states(db_session, SimpleNamespace(id=user_id)) == {"young": False}
