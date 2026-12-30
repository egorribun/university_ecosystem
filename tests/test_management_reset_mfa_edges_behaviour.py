"""Database and CLI boundary tests for resetting a user's MFA state."""

from __future__ import annotations

import argparse
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.management import reset_mfa
from app.models import ActiveSession, Notification, Tenant, User
from tests.fixtures.database.database import create_sqlite_schema


async def _seed_user_with_mfa(
    session_factory: async_sessionmaker[AsyncSession],
) -> tuple[uuid.UUID, str]:
    now = datetime(2035, 1, 1, 12, 0, tzinfo=UTC)
    tenant = Tenant(
        id=uuid.uuid4(),
        name="Campus",
        slug=f"campus-{uuid.uuid4().hex[:8]}",
        is_active=True,
    )
    user = User(
        id=uuid.uuid4(),
        tenant_id=tenant.id,
        email="target@example.edu",
        hashed_password=f"synthetic-{uuid.uuid4().hex}",
        is_active=True,
        mfa_required=True,
        mfa_default_method="email_otp",
        email_mfa_enabled_at=now,
        mfa_last_verified_at=now,
        mfa_epoch=2,
        notification_language="en",
    )
    session_jti = str(uuid.uuid4())
    active_session = ActiveSession(
        user_id=user.id,
        jti=session_jti,
        expires_at=now + timedelta(hours=1),
    )
    async with session_factory() as session:
        session.add_all([tenant, user, active_session])
        await session.commit()
    return user.id, session_jti


@pytest.mark.asyncio
async def test_reset_user_mfa_commits_reset_publishes_revocations_and_queues_notice(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_file = tmp_path / "reset_mfa.sqlite3"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_file.as_posix()}")
    try:
        await create_sqlite_schema(engine)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)
        user_id, session_jti = await _seed_user_with_mfa(session_factory)

        publish = AsyncMock()
        queue_notice = AsyncMock()
        monkeypatch.setattr(reset_mfa, "async_session", session_factory)
        monkeypatch.setattr(reset_mfa.mfa, "publish_mfa_session_revocations", publish)
        monkeypatch.setattr(reset_mfa, "queue_mfa_reset_notice", queue_notice)

        user, stats = await reset_mfa._reset_user_mfa(
            user_id=user_id,
            email=None,
            notify=True,
        )

        assert user.id == user_id
        assert stats.fields_cleared is True
        assert stats.changed is True
        assert len(stats.session_revocations) == 1
        assert stats.session_revocations[0].jti == session_jti
        publish.assert_awaited_once_with(stats.session_revocations)
        queue_notice.assert_awaited_once_with(
            user_id=user_id,
            email="target@example.edu",
        )

        async with session_factory() as reader:
            saved_user = await reader.get(User, user_id)
            assert saved_user is not None
            assert saved_user.mfa_required is False
            assert saved_user.mfa_default_method is None
            assert saved_user.email_mfa_enabled_at is None
            assert saved_user.mfa_last_verified_at is None
            assert saved_user.mfa_epoch == 3

            saved_session = (
                await reader.execute(
                    select(ActiveSession).where(ActiveSession.jti == session_jti)
                )
            ).scalar_one()
            assert saved_session.revoked_at is not None

            notices = (
                (
                    await reader.execute(
                        select(Notification).where(Notification.user_id == user_id)
                    )
                )
                .scalars()
                .all()
            )
            assert len(notices) == 1
            assert notices[0].type == "security"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_async_main_handles_namespace_without_email_or_no_notify_and_closes_broker(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    db_file = tmp_path / "reset_mfa_cli.sqlite3"
    engine = create_async_engine(f"sqlite+aiosqlite:///{db_file.as_posix()}")
    try:
        await create_sqlite_schema(engine)
        session_factory = async_sessionmaker(engine, expire_on_commit=False)
        user_id, session_jti = await _seed_user_with_mfa(session_factory)

        publish = AsyncMock()
        queue_notice = AsyncMock()
        close_broker = AsyncMock()
        monkeypatch.setattr(reset_mfa, "async_session", session_factory)
        monkeypatch.setattr(reset_mfa.mfa, "publish_mfa_session_revocations", publish)
        monkeypatch.setattr(reset_mfa, "queue_mfa_reset_notice", queue_notice)
        monkeypatch.setattr(reset_mfa.broker, "close", close_broker)

        await reset_mfa._async_main(argparse.Namespace(user_id=user_id))

        close_broker.assert_awaited_once()
        publish.assert_awaited_once()
        published_items = publish.await_args.args[0]
        assert len(published_items) == 1
        assert published_items[0].jti == session_jti
        queue_notice.assert_awaited_once_with(
            user_id=user_id,
            email="target@example.edu",
        )

        captured = capsys.readouterr()
        assert captured.out == (
            f"MFA reset completed for user {user_id} "
            "{'totp_deleted': 0, 'challenges_revoked': 0, 'fields_cleared': True}\n"
        )
    finally:
        await engine.dispose()
