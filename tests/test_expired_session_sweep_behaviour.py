import datetime as dt
import uuid
from types import SimpleNamespace
from unittest.mock import patch

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.dml import Delete

from app.models import ActiveSession, MfaChallenge
from app.models.users import User
from app.services.session_cleanup import delete_sessions_matching

CUTOFF = dt.datetime(2026, 3, 1, 12, 0, tzinfo=dt.UTC)


async def _stored_session_and_challenge(
    db: AsyncSession,
    user: User,
    *,
    expires_at: dt.datetime,
    with_challenge: bool = True,
) -> tuple[ActiveSession, MfaChallenge | None]:
    session = ActiveSession(
        user_id=user.id,
        jti=str(uuid.uuid4()),
        expires_at=expires_at,
    )
    db.add(session)
    await db.flush()
    if not with_challenge:
        return session, None
    challenge = MfaChallenge(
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
    db.add(challenge)
    await db.flush()
    return session, challenge


async def _stored_orphan_challenge(
    db: AsyncSession,
    user: User,
    *,
    expires_at: dt.datetime,
) -> MfaChallenge:
    challenge = MfaChallenge(
        user_id=user.id,
        session_id=None,
        challenge_type="login",
        flow="login",
        session_identifier=str(uuid.uuid4()),
        client_fingerprint="f" * 64,
        method="email",
        token_digest=uuid.uuid4().hex,
        token_key_id="unit",
        expires_at=expires_at,
    )
    db.add(challenge)
    await db.flush()
    return challenge


async def _table_ids(db: AsyncSession) -> tuple[set[uuid.UUID], set[uuid.UUID]]:
    sessions = (await db.execute(select(ActiveSession.id))).scalars().all()
    challenges = (await db.execute(select(MfaChallenge.id))).scalars().all()
    return set(sessions), set(challenges)


class _StepRecordingSession:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session
        self.snapshots: list[tuple[set[uuid.UUID], set[uuid.UUID]]] = []

    async def execute(self, statement: Delete) -> object:
        result = await self._session.execute(statement)
        self.snapshots.append(await _table_ids(self._session))
        return result


class _PostgresBoundarySession:
    def __init__(self, session: AsyncSession) -> None:
        self._session = session
        self.table_names: list[str] = []
        self.sync_option: object = object()
        self.matched_challenge_ids: set[uuid.UUID] = set()
        self.returned_rows: list[tuple[object, ...]] = []

    async def execute(self, statement: Delete) -> object:
        step = len(self.table_names)
        self.table_names.append(statement.table.name)
        if step == 0:
            self.sync_option = statement.get_execution_options().get(
                "synchronize_session"
            )
            where = statement.whereclause
            matched_stmt = select(MfaChallenge.id).select_from(
                MfaChallenge, ActiveSession
            )
            if where is not None:
                matched_stmt = matched_stmt.where(where)
            matched = await self._session.execute(matched_stmt)
            self.matched_challenge_ids = set(matched.scalars().all())
            return SimpleNamespace(rowcount=0)
        result = await self._session.execute(statement)
        rows = [tuple(row) for row in result.fetchall()]
        self.returned_rows = rows
        return SimpleNamespace(rowcount=None, fetchall=lambda: list(rows))


async def test_sqlite_delete_removes_matching_challenges_before_sessions(
    db_session: AsyncSession, test_user: User
) -> None:
    earlier = CUTOFF - dt.timedelta(minutes=1)
    later = CUTOFF + dt.timedelta(hours=1)
    expired_session, expired_challenge = await _stored_session_and_challenge(
        db_session, test_user, expires_at=earlier
    )
    empty_expired_session, _ = await _stored_session_and_challenge(
        db_session, test_user, expires_at=earlier, with_challenge=False
    )
    active_session, active_challenge = await _stored_session_and_challenge(
        db_session, test_user, expires_at=later
    )
    orphan_challenge = await _stored_orphan_challenge(
        db_session, test_user, expires_at=earlier
    )
    assert expired_challenge is not None
    assert active_challenge is not None

    recorder = _StepRecordingSession(db_session)
    with patch("app.core.config.settings.database_url", "sqlite+aiosqlite:///sweep.db"):
        deleted = await delete_sessions_matching(
            db=recorder,
            whereclause=ActiveSession.expires_at <= CUTOFF,
        )

    assert deleted == 2
    assert len(recorder.snapshots) == 2
    assert recorder.snapshots[0] == (
        {expired_session.id, empty_expired_session.id, active_session.id},
        {active_challenge.id, orphan_challenge.id},
    )
    assert recorder.snapshots[1] == (
        {active_session.id},
        {active_challenge.id, orphan_challenge.id},
    )
    assert await _table_ids(db_session) == (
        {active_session.id},
        {active_challenge.id, orphan_challenge.id},
    )


async def test_sqlite_delete_with_no_matches_keeps_all_rows_and_returns_zero(
    db_session: AsyncSession, test_user: User
) -> None:
    earlier = CUTOFF - dt.timedelta(minutes=1)
    later = CUTOFF + dt.timedelta(hours=1)
    active_session, active_challenge = await _stored_session_and_challenge(
        db_session, test_user, expires_at=later
    )
    orphan_challenge = await _stored_orphan_challenge(
        db_session, test_user, expires_at=earlier
    )
    assert active_challenge is not None

    with patch("app.core.config.settings.database_url", "sqlite+aiosqlite:///sweep.db"):
        deleted = await delete_sessions_matching(
            db=db_session,
            whereclause=ActiveSession.expires_at <= CUTOFF,
        )

    assert deleted == 0
    assert await _table_ids(db_session) == (
        {active_session.id},
        {active_challenge.id, orphan_challenge.id},
    )


async def test_postgres_delete_targets_matching_challenges_and_returns_deleted_ids(
    db_session: AsyncSession, test_user: User
) -> None:
    earlier = CUTOFF - dt.timedelta(minutes=1)
    later = CUTOFF + dt.timedelta(hours=1)
    expired_session, expired_challenge = await _stored_session_and_challenge(
        db_session, test_user, expires_at=earlier
    )
    empty_expired_session, _ = await _stored_session_and_challenge(
        db_session, test_user, expires_at=earlier, with_challenge=False
    )
    active_session, active_challenge = await _stored_session_and_challenge(
        db_session, test_user, expires_at=later
    )
    orphan_challenge = await _stored_orphan_challenge(
        db_session, test_user, expires_at=earlier
    )
    assert expired_challenge is not None
    assert active_challenge is not None

    boundary = _PostgresBoundarySession(db_session)
    with patch(
        "app.core.config.settings.database_url", "postgresql+asyncpg://db.test/app"
    ):
        deleted = await delete_sessions_matching(
            db=boundary,
            whereclause=ActiveSession.expires_at <= CUTOFF,
        )

    assert deleted == 2
    assert boundary.table_names == ["mfa_challenges", "active_sessions"]
    assert boundary.sync_option is False
    assert boundary.matched_challenge_ids == {expired_challenge.id}
    assert len(boundary.returned_rows) == 2
    assert set(boundary.returned_rows) == {
        (expired_session.id,),
        (empty_expired_session.id,),
    }
    assert await _table_ids(db_session) == (
        {active_session.id},
        {active_challenge.id, orphan_challenge.id},
    )
