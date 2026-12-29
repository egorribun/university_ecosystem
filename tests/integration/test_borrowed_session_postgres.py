"""Owned PostgreSQL proof for chat roster reads on a borrowed database session.

Run only against the dedicated disposable database and restricted role
created by the private launcher after the resource coordinator grants a slot,
or by the isolated PostgreSQL service owned by the CI job.
"""

from __future__ import annotations

import asyncio
import os
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.ws import connection_manager
from app.core.nats_broker import broker
from app.core.tenant import set_current_tenant, tenant_id_ctx
from app.models import User
from app.models.chat import chat_participants
from app.repositories.chat_repository import ChatRepository
from app.services.chat import command_service

_RUN = os.getenv("AUD363_WS_DISPOSABLE") == "1"
pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(not _RUN, reason="Requires owned disposable PostgreSQL"),
]


@pytest.fixture
async def owned_postgres() -> AsyncIterator[SimpleNamespace]:
    raw_url = os.environ.get("AUD363_WS_DISPOSABLE_PG_URL", "")
    url = make_url(raw_url)
    if (
        url.drivername != "postgresql+asyncpg"
        or url.host != "127.0.0.1"
        or url.port is None
        or not 1 <= url.port <= 65535
        or url.port == 5432
        or url.database != "audit_ws_borrowed"
        or url.username != "audit_ws_reader"
        or bool(url.query)
    ):
        pytest.fail("Disposable PostgreSQL identity does not match")

    schema = "aud363_ws_" + uuid.uuid4().hex
    bootstrap = create_async_engine(url, pool_size=1, max_overflow=0)
    engine = None
    schema_created = False
    try:
        async with bootstrap.begin() as connection:
            role = (
                await connection.execute(
                    text(
                        "SELECT current_database(), current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user"
                    )
                )
            ).one()
            if tuple(role) != ("audit_ws_borrowed", "audit_ws_reader", False, False):
                pytest.fail("Disposable PostgreSQL server identity does not match")
            await connection.execute(text(f'CREATE SCHEMA "{schema}"'))

        # A successful transaction commit is what grants cleanup ownership.
        schema_created = True
        engine = create_async_engine(
            url,
            pool_size=3,
            max_overflow=1,
            pool_timeout=2,
            connect_args={"server_settings": {"search_path": schema}},
        )
        tenant_a, tenant_b = uuid.uuid4(), uuid.uuid4()
        actor_id, recipient_id, foreign_id, chat_id = (uuid.uuid4() for _ in range(4))
        expiry = datetime.now(UTC) + timedelta(hours=1)
        async with engine.begin() as connection:
            await connection.execute(
                text(
                    "CREATE TABLE users (id UUID PRIMARY KEY, is_active BOOLEAN NOT NULL, mfa_epoch INTEGER NOT NULL, tenant_id UUID NOT NULL)"
                )
            )
            await connection.execute(
                text(
                    "CREATE TABLE active_sessions (user_id UUID NOT NULL, jti TEXT UNIQUE NOT NULL, expires_at TIMESTAMPTZ NOT NULL, revoked_at TIMESTAMPTZ, mfa_epoch INTEGER NOT NULL)"
                )
            )
            await connection.execute(
                text(
                    "CREATE TABLE chats (id UUID PRIMARY KEY, tenant_id UUID NOT NULL)"
                )
            )
            await connection.execute(
                text(
                    "CREATE TABLE chat_participants (chat_id UUID NOT NULL, user_id UUID NOT NULL, joined_at TIMESTAMPTZ NOT NULL DEFAULT now())"
                )
            )
            await connection.execute(
                text(
                    "INSERT INTO users (id, is_active, mfa_epoch, tenant_id) VALUES (:id, true, 0, :tenant)"
                ),
                [
                    {"id": actor_id, "tenant": tenant_a},
                    {"id": recipient_id, "tenant": tenant_a},
                    {"id": foreign_id, "tenant": tenant_b},
                ],
            )
            await connection.execute(
                text(
                    "INSERT INTO active_sessions (user_id, jti, expires_at, revoked_at, mfa_epoch) VALUES (:id, :jti, :expiry, NULL, 0)"
                ),
                [
                    {"id": recipient_id, "jti": "local-session", "expiry": expiry},
                    {"id": foreign_id, "jti": "foreign-session", "expiry": expiry},
                ],
            )
            await connection.execute(
                text("INSERT INTO chats (id, tenant_id) VALUES (:id, :tenant)"),
                {"id": chat_id, "tenant": tenant_a},
            )
            await connection.execute(
                chat_participants.insert(),
                [
                    {"chat_id": chat_id, "user_id": user_id}
                    for user_id in (actor_id, recipient_id)
                ],
            )
            await connection.execute(
                text("ALTER TABLE users ENABLE ROW LEVEL SECURITY")
            )
            await connection.execute(text("ALTER TABLE users FORCE ROW LEVEL SECURITY"))
            await connection.execute(
                text(
                    "CREATE POLICY tenant_scope ON users USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)"
                )
            )
            await connection.execute(
                text("ALTER TABLE chats ENABLE ROW LEVEL SECURITY")
            )
            await connection.execute(text("ALTER TABLE chats FORCE ROW LEVEL SECURITY"))
            await connection.execute(
                text(
                    "CREATE POLICY tenant_scope ON chats USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid)"
                )
            )

        yield SimpleNamespace(
            engine=engine,
            sessions=async_sessionmaker(engine, expire_on_commit=False),
            tenant_a=tenant_a,
            tenant_b=tenant_b,
            actor_id=actor_id,
            recipient_id=recipient_id,
            foreign_id=foreign_id,
            chat_id=chat_id,
        )
    finally:
        try:
            if engine is not None:
                await engine.dispose()
        finally:
            try:
                if schema_created:
                    async with bootstrap.begin() as connection:
                        await connection.execute(
                            text(f'DROP SCHEMA "{schema}" CASCADE')
                        )
            finally:
                await bootstrap.dispose()


def _publisher(monkeypatch: pytest.MonkeyPatch) -> AsyncMock:
    publisher = AsyncMock()
    monkeypatch.setattr(broker, "publish_core", publisher)
    return publisher


def _audiences(publisher: AsyncMock) -> list[list[str]]:
    return [call.args[1]["audience"] for call in publisher.await_args_list]


def _everyone(owned_postgres: SimpleNamespace) -> list[str]:
    return sorted([str(owned_postgres.actor_id), str(owned_postgres.recipient_id)])


async def _remove_the_recipient(owned_postgres: SimpleNamespace) -> None:
    async with owned_postgres.sessions.begin() as writer:
        deleted = await writer.execute(
            chat_participants.delete().where(
                chat_participants.c.chat_id == owned_postgres.chat_id,
                chat_participants.c.user_id == owned_postgres.recipient_id,
            )
        )
        assert deleted.rowcount == 1


@pytest.mark.asyncio
async def test_borrowed_roster_read_leaves_the_unit_of_work_alone(
    owned_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    publisher = _publisher(monkeypatch)
    manager = connection_manager.ConnectionManager()
    token = set_current_tenant(owned_postgres.tenant_a)
    try:
        async with owned_postgres.sessions() as session:
            assert (
                await session.scalar(text("SELECT row_security_active('chats')"))
                is True
            )
            pending = User(id=uuid.uuid4(), is_active=True, mfa_epoch=0)
            session.add(pending)
            with (
                patch.object(session, "commit", wraps=session.commit) as commit,
                patch.object(session, "rollback", wraps=session.rollback) as rollback,
                patch.object(session, "close", wraps=session.close) as close,
            ):
                await manager.broadcast_to_chat(
                    owned_postgres.chat_id, {"type": "read"}, db_session=session
                )
                commit.assert_not_awaited()
                rollback.assert_not_awaited()
                close.assert_not_awaited()
            assert session.in_transaction()
            assert pending in session.new
    finally:
        tenant_id_ctx.reset(token)
    assert _audiences(publisher) == [_everyone(owned_postgres)]


@pytest.mark.asyncio
async def test_borrowed_read_committed_broadcast_observes_committed_removal(
    owned_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    publisher = _publisher(monkeypatch)
    manager = connection_manager.ConnectionManager()
    token = set_current_tenant(owned_postgres.tenant_a)
    try:
        async with owned_postgres.sessions() as session:
            assert await session.scalar(text("SHOW transaction_isolation")) == (
                "read committed"
            )
            await manager.broadcast_to_chat(
                owned_postgres.chat_id, {"type": "before"}, db_session=session
            )
            await _remove_the_recipient(owned_postgres)
            await manager.broadcast_to_chat(
                owned_postgres.chat_id, {"type": "after"}, db_session=session
            )
            assert session.in_transaction()
    finally:
        tenant_id_ctx.reset(token)
    assert _audiences(publisher) == [
        _everyone(owned_postgres),
        [str(owned_postgres.actor_id)],
    ]


@pytest.mark.asyncio
async def test_repeatable_read_cannot_publish(
    owned_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    publisher = _publisher(monkeypatch)
    repeatable = owned_postgres.engine.execution_options(
        isolation_level="REPEATABLE READ"
    )
    sessions = async_sessionmaker(repeatable, expire_on_commit=False)
    manager = connection_manager.ConnectionManager()
    token = set_current_tenant(owned_postgres.tenant_a)
    try:
        async with sessions() as session:
            with pytest.raises(RuntimeError, match="READ COMMITTED"):
                await manager.broadcast_to_chat(
                    owned_postgres.chat_id, {"type": "typing"}, db_session=session
                )
        publisher.assert_not_awaited()
    finally:
        tenant_id_ctx.reset(token)


@pytest.mark.asyncio
async def test_typing_progresses_under_saturated_pool(
    owned_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    sessions = owned_postgres.sessions
    publisher = _publisher(monkeypatch)
    manager = connection_manager.ConnectionManager(session_factory=sessions)
    monkeypatch.setattr(command_service, "ws_manager", manager)
    ready, all_checked = 0, asyncio.Event()
    release_typing = asyncio.Event()

    class CheckedRepository(ChatRepository):
        async def check_participant(self, chat_id, user_id):
            nonlocal ready
            result = await super().check_participant(chat_id, user_id)
            ready += 1
            if ready == 4:
                all_checked.set()
            await release_typing.wait()
            return result

    user = SimpleNamespace(
        id=owned_postgres.actor_id, profile=None, email="actor@example.test"
    )
    token = set_current_tenant(owned_postgres.tenant_a)
    typing: list[asyncio.Task[None]] = []
    try:

        async def issue_typing() -> None:
            async with sessions() as session:
                service = command_service.ChatMaintenanceService(
                    SimpleNamespace(chats=CheckedRepository(session), session=session),
                    None,
                )
                await service.broadcast_typing(owned_postgres.chat_id, user, "en")

        typing = [asyncio.create_task(issue_typing()) for _ in range(4)]
        await asyncio.wait_for(all_checked.wait(), timeout=5)
        assert owned_postgres.engine.pool.checkedout() == 4
        release_typing.set()
        await asyncio.wait_for(asyncio.gather(*typing), timeout=10)
        assert _audiences(publisher) == [_everyone(owned_postgres)] * 4
    finally:
        release_typing.set()
        for task in typing:
            if not task.done():
                task.cancel()
        await asyncio.gather(*typing, return_exceptions=True)
        tenant_id_ctx.reset(token)


@pytest.mark.asyncio
async def test_removal_committed_while_broadcast_prepares_is_not_delivered(
    owned_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Late removal: a commit between call start and the roster read is honored."""
    publisher = _publisher(monkeypatch)
    manager = connection_manager.ConnectionManager()
    real_freshness_check = connection_manager.require_fresh_ws_reads

    async def commit_removal_after_the_check(session: object) -> None:
        await real_freshness_check(session)
        await _remove_the_recipient(owned_postgres)

    monkeypatch.setattr(
        connection_manager, "require_fresh_ws_reads", commit_removal_after_the_check
    )
    token = set_current_tenant(owned_postgres.tenant_a)
    try:
        async with owned_postgres.sessions() as session:
            await manager.broadcast_to_chat(
                owned_postgres.chat_id, {"type": "late"}, db_session=session
            )
    finally:
        tenant_id_ctx.reset(token)
    assert _audiences(publisher) == [[str(owned_postgres.actor_id)]]


@pytest.mark.asyncio
async def test_removal_during_inflight_publish_bounds_exposure_to_that_broadcast(
    owned_postgres: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    """In-flight: a frame already past the roster read is not recalled,
    but the next broadcast on the same borrowed session leaves the member out."""
    publisher = _publisher(monkeypatch)
    manager = connection_manager.ConnectionManager()

    async def commit_removal_during_the_first_publish(*_args, **_kwargs) -> None:
        if publisher.await_count == 1:
            await _remove_the_recipient(owned_postgres)

    publisher.side_effect = commit_removal_during_the_first_publish
    token = set_current_tenant(owned_postgres.tenant_a)
    try:
        async with owned_postgres.sessions() as session:
            for frame in ("inflight", "after"):
                await manager.broadcast_to_chat(
                    owned_postgres.chat_id, {"type": frame}, db_session=session
                )
    finally:
        tenant_id_ctx.reset(token)
    assert _audiences(publisher) == [
        _everyone(owned_postgres),
        [str(owned_postgres.actor_id)],
    ]
