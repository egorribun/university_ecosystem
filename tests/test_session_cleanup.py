import datetime as dt
import uuid
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ActiveSession, MfaChallenge
from app.models.users import User
from app.services import session_cleanup
from app.services.session_cleanup import (
    cleanup_expired_sessions,
    delete_sessions_matching,
    revoke_sessions_matching,
)
from tests.helpers.log_events import captured_log_events

# ============================================================
# SessionCleanupConfig tests
# ============================================================


# ============================================================
# delete_sessions_matching tests
# ============================================================


@pytest.mark.anyio
async def test_delete_sessions_matching_sqlite():
    db = AsyncMock()
    mock_res = MagicMock()
    mock_res.rowcount = 4
    db.execute.return_value = mock_res

    whereclause = ActiveSession.id == ActiveSession.id

    # Under SQLite (default settings.database_url contains sqlite)
    with patch("app.core.config.settings.database_url", "sqlite+aiosqlite:///test.db"):
        res = await delete_sessions_matching(db=db, whereclause=whereclause)
        assert res == 4
        assert db.execute.call_count == 2  # 1 for challenges, 1 for active sessions


@pytest.mark.anyio
async def test_delete_sessions_matching_postgres_rowcount():
    db = AsyncMock()
    mock_res = MagicMock()
    mock_res.rowcount = 6
    del mock_res.raw  # Ensure hasattr(delete_result, "raw") is False or fails
    db.execute.return_value = mock_res

    whereclause = ActiveSession.id == ActiveSession.id

    # Under PostgreSQL, rowcount is returned
    with patch(
        "app.core.config.settings.database_url",
        "postgresql+asyncpg://user:pass@host/db",  # pragma: allowlist secret  # pragma: allowlist secret
    ):
        res = await delete_sessions_matching(db=db, whereclause=whereclause)
        assert res == 6


@pytest.mark.anyio
async def test_delete_sessions_matching_postgres_raw_rowcount():
    db = AsyncMock()
    mock_res = MagicMock()
    mock_res.rowcount = None
    mock_raw = MagicMock()
    mock_raw.rowcount = 7
    mock_res.raw = mock_raw
    db.execute.return_value = mock_res

    whereclause = ActiveSession.id == ActiveSession.id

    with patch(
        "app.core.config.settings.database_url",
        "postgresql+asyncpg://user:pass@host/db",  # pragma: allowlist secret
    ):
        res = await delete_sessions_matching(db=db, whereclause=whereclause)
        assert res == 7


@pytest.mark.anyio
async def test_delete_sessions_matching_postgres_fetchall():
    db = AsyncMock()
    mock_res = MagicMock()
    mock_res.rowcount = None
    del mock_res.raw
    mock_res.fetchall.return_value = [1, 2, 3]
    db.execute.return_value = mock_res

    whereclause = ActiveSession.id == ActiveSession.id

    with patch(
        "app.core.config.settings.database_url",
        "postgresql+asyncpg://user:pass@host/db",  # pragma: allowlist secret
    ):
        res = await delete_sessions_matching(db=db, whereclause=whereclause)
        assert res == 3


# ============================================================
# revoke_sessions_matching tests
# ============================================================


@pytest.mark.anyio
async def test_revoke_sessions_matching():
    db = AsyncMock()

    # Create real active sessions in memory
    session_1 = ActiveSession(revoked_at=None, jti="jti1")
    session_2 = ActiveSession(revoked_at=dt.datetime.now(dt.UTC), jti="jti2")

    mock_exec_res = MagicMock()
    mock_exec_res.scalars.return_value = [session_1, session_2]
    db.execute.return_value = mock_exec_res

    mock_backend = AsyncMock()

    whereclause = ActiveSession.id == ActiveSession.id

    with patch(
        "app.services.session_cleanup.get_session_backend", return_value=mock_backend
    ):
        # 1. With rotate_signing_key = True (default)
        res = await revoke_sessions_matching(db=db, whereclause=whereclause)
        assert res == 2
        assert session_1.revoked_at is not None
        mock_backend.revoke_session.assert_called_once_with(
            "jti1", expires_at=session_1.expires_at
        )
        assert session_1.signing_key is not None

        # 2. With rotate_signing_key = False
        session_3 = ActiveSession(revoked_at=None, jti="jti3")
        mock_exec_res.scalars.return_value = [session_3]

        res = await revoke_sessions_matching(
            db=db, whereclause=whereclause, rotate_signing_key=False
        )
        assert res == 1
        assert session_3.revoked_at is not None
        assert getattr(session_3, "signing_key", None) is None

    # 3. A backend failure is propagated so bulk revocation cannot report success.
    session_4 = ActiveSession(revoked_at=None, jti="jti4")
    mock_exec_res.scalars.return_value = [session_4]

    mock_backend.revoke_session.side_effect = Exception("redis error")
    with patch(
        "app.services.session_cleanup.get_session_backend", return_value=mock_backend
    ):
        with pytest.raises(Exception, match="redis error"):
            await revoke_sessions_matching(db=db, whereclause=whereclause)
        mock_backend.revoke_session.assert_called_with(
            "jti4", expires_at=session_4.expires_at
        )


# ============================================================
# cleanup_expired_sessions tests
# ============================================================


@pytest.mark.anyio
async def test_cleanup_expired_sessions():
    db = AsyncMock()

    with patch(
        "app.services.session_cleanup.delete_sessions_matching", return_value=5
    ) as mock_delete:
        res = await cleanup_expired_sessions(db=db)
        assert res == 5
        mock_delete.assert_called_once()
        db.commit.assert_called_once()

    with patch(
        "app.services.session_cleanup.delete_sessions_matching", return_value=0
    ) as mock_delete:
        res = await cleanup_expired_sessions(db=db)
        assert res == 0

    # With owns_session (db = None)
    with (
        patch("app.services.session_cleanup.async_session") as mock_session,
        patch(
            "app.services.session_cleanup.delete_sessions_matching", return_value=3
        ) as mock_delete,
    ):
        mock_session.return_value.__aenter__.return_value = db
        res = await cleanup_expired_sessions()
        assert res == 3


# ============================================================
# start_session_cleanup_scheduler tests
# ============================================================


# ============================================================
# Cleanup against a real database
# ============================================================

CUTOFF = dt.datetime(2026, 3, 1, 12, 0, tzinfo=dt.UTC)
MOMENT = dt.timedelta(microseconds=1)


async def _stored_session(
    db: AsyncSession,
    user: User,
    *,
    expires_at: dt.datetime,
    revoked_at: dt.datetime | None = None,
) -> ActiveSession:
    session = ActiveSession(
        user_id=user.id,
        jti=str(uuid.uuid4()),
        expires_at=expires_at,
        revoked_at=revoked_at,
    )
    db.add(session)
    await db.flush()
    db.add(
        MfaChallenge(
            user_id=user.id,
            session_id=session.id,
            challenge_type="login",
            flow="login",
            session_identifier=str(session.id),
            client_fingerprint="f" * 64,
            method="email",
            token_digest=uuid.uuid4().hex,
            token_key_id="unit",
            expires_at=expires_at,
        )
    )
    await db.flush()
    return session


async def _remaining(db: AsyncSession) -> tuple[set[uuid.UUID], set[uuid.UUID | None]]:
    sessions = (await db.execute(select(ActiveSession.id))).scalars().all()
    challenges = (await db.execute(select(MfaChallenge.session_id))).scalars().all()
    return set(sessions), set(challenges)


async def test_cleanup_removes_what_expired_or_was_revoked_up_to_the_cutoff(
    db_session: AsyncSession, test_user: User
) -> None:
    later = CUTOFF + dt.timedelta(days=1)
    for expires_at, revoked_at in (
        (CUTOFF - MOMENT, None),
        (CUTOFF, None),
        (later, CUTOFF - MOMENT),
        (later, CUTOFF),
    ):
        await _stored_session(
            db_session, test_user, expires_at=expires_at, revoked_at=revoked_at
        )
    alive = await _stored_session(db_session, test_user, expires_at=CUTOFF + MOMENT)
    revoked_later = await _stored_session(
        db_session, test_user, expires_at=later, revoked_at=CUTOFF + MOMENT
    )
    kept = {alive.id, revoked_later.id}

    with captured_log_events(session_cleanup) as events:
        assert await cleanup_expired_sessions(db=db_session, now=CUTOFF) == 4

    assert await _remaining(db_session) == (kept, kept)
    assert [
        (event["log_level"], event["event"], event["positional_args"])
        for event in events
    ] == [("info", "Removed %s expired sessions", (4,))]


async def test_cleanup_that_finds_nothing_removes_and_reports_nothing(
    db_session: AsyncSession, test_user: User
) -> None:
    alive = await _stored_session(db_session, test_user, expires_at=CUTOFF + MOMENT)
    kept = {alive.id}

    with captured_log_events(session_cleanup) as events:
        assert await cleanup_expired_sessions(db=db_session, now=CUTOFF) == 0

    assert await _remaining(db_session) == (kept, kept)
    assert events == []


async def test_cleanup_with_its_own_session_keeps_the_requested_cutoff(
    db_session: AsyncSession, test_user: User
) -> None:
    expired = await _stored_session(db_session, test_user, expires_at=CUTOFF)
    # Long past by the wall clock, but still alive at the requested moment.
    alive = await _stored_session(db_session, test_user, expires_at=CUTOFF + MOMENT)
    expired_id, kept = expired.id, {alive.id}

    with patch("app.services.session_cleanup.async_session") as own_session:
        own_session.return_value.__aenter__.return_value = db_session
        assert await cleanup_expired_sessions(now=CUTOFF) == 1

    sessions, _ = await _remaining(db_session)
    assert expired_id not in sessions
    assert sessions == kept


async def test_cleanup_asks_the_database_with_a_timezone_aware_cutoff() -> None:
    statements: list[Any] = []

    async def execute(statement: Any) -> MagicMock:
        statements.append(statement)
        return MagicMock(rowcount=0)

    db = AsyncMock()
    db.execute.side_effect = execute

    await cleanup_expired_sessions(db=db)

    moments = [
        value
        for statement in statements
        for value in statement.compile().params.values()
        if isinstance(value, dt.datetime)
    ]
    assert len(moments) == 4
    assert {moment.tzinfo for moment in moments} == {dt.UTC}


@pytest.mark.parametrize(
    "result",
    [
        SimpleNamespace(raw=SimpleNamespace(rowcount=2)),
        SimpleNamespace(raw=SimpleNamespace(), fetchall=lambda: [1, 2]),
    ],
    ids=["driver-rowcount", "returned-rows"],
)
async def test_returning_delete_counts_without_a_result_rowcount(
    result: SimpleNamespace,
) -> None:
    db = AsyncMock()
    db.execute.return_value = result

    with patch(
        "app.core.config.settings.database_url", "postgresql+asyncpg://db.test/app"
    ):
        deleted = await delete_sessions_matching(
            db=db, whereclause=ActiveSession.id == ActiveSession.id
        )

    assert deleted == 2
    assert all(call.args[0].is_delete for call in db.execute.await_args_list)


async def test_revoked_session_is_stamped_in_utc_and_gets_a_new_32_byte_key() -> None:
    session = ActiveSession(revoked_at=None, jti="stamped", signing_key="old")
    result = MagicMock()
    result.scalars.return_value = [session]
    db = AsyncMock()
    db.execute.return_value = result

    with patch(
        "app.services.session_cleanup.get_session_backend", return_value=AsyncMock()
    ):
        await revoke_sessions_matching(
            db=db, whereclause=ActiveSession.id == ActiveSession.id
        )

    assert session.revoked_at is not None
    assert session.revoked_at.tzinfo is dt.UTC
    # 32 random bytes written as URL-safe base64 without padding.
    assert len(session.signing_key) == 43
    assert session.signing_key != "old"
