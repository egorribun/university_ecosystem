"""E-mail change confirmation under real PostgreSQL row locks."""

from __future__ import annotations

import asyncio
import signal
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException, Request
from sqlalchemy import create_engine, select, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.auth.mfa.lifecycle import invalidate_email_change_tokens
from app.core.localization import translate
from app.models import EmailChangeToken, User
from app.repositories.active_session_repository import ActiveSessionRepository
from app.repositories.auth_repository import AuthRepository
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.services.auth.email_change import confirm_email_change_locked
from app.services.auth_service import AuthService, _hash_token
from tests.fixtures import owned_baseline_postgres as owned
from tests.helpers.owned_migrations import upgrade_to_head

initialize_database_for_tests = owned.initialize_database_for_tests
prepare_database = owned.prepare_database
clean_database = owned.clean_database
default_database_guard = owned.default_database_guard
owned_baseline_server = owned.owned_baseline_server

pytestmark = [
    pytest.mark.integration,
    # One worker, so the module starts one owned PostgreSQL container.
    pytest.mark.xdist_group("email_change_postgres"),
    pytest.mark.timeout(
        300, method="signal" if hasattr(signal, "SIGALRM") else "thread"
    ),
]

_ROW_LOCK_WAITERS_SQL = text(
    "SELECT count(*) FROM pg_stat_activity "
    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
)


@asynccontextmanager
async def _database(request: pytest.FixtureRequest) -> AsyncIterator[SimpleNamespace]:
    """Two accounts on a migrated database of its own."""
    server = request.getfixturevalue("owned_baseline_server")
    with owned.committed_baseline(server) as baseline:
        await asyncio.to_thread(upgrade_to_head, baseline)
        tenant, owner, other = uuid4(), uuid4(), uuid4()
        emails = {
            account: f"change-{uuid4().hex}@example.test" for account in (owner, other)
        }
        admin = create_engine(
            baseline.url, poolclass=NullPool, connect_args={"connect_timeout": 5}
        )
        try:
            with admin.begin() as connection:
                connection.execute(
                    text("INSERT INTO tenants (id,name,slug) VALUES (:id,:name,:slug)"),
                    {"id": tenant, "name": "Email", "slug": uuid4().hex},
                )
                for account, email in emails.items():
                    connection.execute(
                        text(
                            "INSERT INTO users (id,email,hashed_password,tenant_id,"
                            "role,is_active,email_verified_at) VALUES (:id,:email,"
                            ":credential,:tenant,'student',true,:verified)"
                        ),
                        {
                            "id": account,
                            "email": email,
                            "credential": f"!{uuid4()}",
                            "tenant": tenant,
                            "verified": datetime.now(UTC),
                        },
                    )
        finally:
            admin.dispose()

        engine = create_async_engine(
            baseline.url.set(drivername="postgresql+asyncpg", query={}),
            poolclass=NullPool,
            hide_parameters=True,
            connect_args={
                "timeout": 5,
                "command_timeout": 65,
                "server_settings": {
                    "lock_timeout": "60s",
                    "statement_timeout": "60s",
                    "idle_in_transaction_session_timeout": "60s",
                },
            },
        )
        try:
            yield SimpleNamespace(
                engine=engine,
                sessions=async_sessionmaker(engine, expire_on_commit=False),
                owner=owner,
                owner_email=emails[owner],
                other=other,
                other_email=emails[other],
            )
        finally:
            await engine.dispose()


async def _link(db, new_email: str) -> tuple[str, Any]:
    """Store one pending change of the owner; return its token and row id."""
    token = uuid4().hex
    record = EmailChangeToken(
        user_id=db.owner,
        new_email=new_email,
        token_hash=_hash_token(token),
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    async with db.sessions() as session:
        session.add(record)
        await session.commit()
    return token, record.id


async def _confirm(db, token: str) -> Any:
    request = Request(
        {
            "type": "http",
            "headers": [(b"accept-language", b"en")],
            "query_string": b"",
            "path": "/api/v1/users/me/email/confirm",
            "method": "POST",
        }
    )
    async with db.sessions() as session:
        service = AuthService(
            audit=MagicMock(),
            auth_repo=AuthRepository(session),
            user_repo=UserRepository(session),
            session_repo=ActiveSessionRepository(session),
            uow=uow_from_session(session),
        )
        try:
            await confirm_email_change_locked(
                service, SimpleNamespace(id=db.owner), token, request
            )
        except HTTPException as error:
            return error.status_code, error.detail
        return "changed"


async def _stored(db) -> tuple[str, dict[Any, bool]]:
    """The owner's address and the used flag of each of their links."""
    async with db.sessions() as session:
        email = await session.scalar(select(User.email).where(User.id == db.owner))
        links = await session.execute(
            select(EmailChangeToken.id, EmailChangeToken.used).where(
                EmailChangeToken.user_id == db.owner
            )
        )
        return email, dict(links.tuples().all())


@pytest.mark.asyncio
async def test_two_confirmations_of_one_link_change_the_address_once(
    request: pytest.FixtureRequest,
) -> None:
    async with _database(request) as db:
        new_email = f"moved-{uuid4().hex}@example.test"
        token, link = await _link(db, new_email)

        async with asyncio.timeout(120), asyncio.TaskGroup() as group:
            async with db.engine.connect() as blocker, blocker.begin():
                await blocker.execute(
                    text("SELECT id FROM users WHERE id = :id FOR UPDATE"),
                    {"id": db.owner},
                )
                attempts = [group.create_task(_confirm(db, token)) for _ in range(2)]
                while await blocker.scalar(_ROW_LOCK_WAITERS_SQL) != 2:
                    await blocker.execute(text("SELECT pg_stat_clear_snapshot()"))
                    await asyncio.sleep(0.05)
        email, links = await _stored(db)

    refused = (400, translate("errors.users.email_confirmation_invalid", locale="en"))
    assert sorted((task.result() for task in attempts), key=str) == [refused, "changed"]
    assert email == new_email
    assert links == {link: True}


@pytest.mark.asyncio
async def test_a_taken_address_is_refused_while_another_link_is_locked(
    request: pytest.FixtureRequest,
) -> None:
    async with _database(request) as db:
        token, link = await _link(db, db.other_email)
        _, held = await _link(db, f"later-{uuid4().hex}@example.test")

        async with db.engine.connect() as blocker, blocker.begin():
            await blocker.execute(
                text("SELECT id FROM email_change_tokens WHERE id = :id FOR UPDATE"),
                {"id": held},
            )
            async with asyncio.timeout(30):
                answer = await _confirm(db, token)
        email, links = await _stored(db)

    assert answer == (
        400,
        translate("errors.users.email_confirmation_conflict", locale="en"),
    )
    assert email == db.owner_email
    # The holder stands for a concurrent new e-mail change request or the cleanup
    # job: its link is left to it, not waited for.
    assert links == {link: True, held: False}


@pytest.mark.asyncio
async def test_a_security_change_passes_over_a_link_that_is_being_confirmed(
    request: pytest.FixtureRequest,
) -> None:
    """Waiting for a locked link would deadlock with its confirmation."""
    async with _database(request) as db:
        _, held = await _link(db, f"held-{uuid4().hex}@example.test")
        _, free = await _link(db, f"free-{uuid4().hex}@example.test")

        async with db.engine.connect() as holder, holder.begin():
            await holder.execute(
                text("SELECT id FROM email_change_tokens WHERE id = :id FOR UPDATE"),
                {"id": held},
            )
            async with asyncio.timeout(30), db.sessions() as session:
                await invalidate_email_change_tokens(session, user_id=db.owner)
                await session.commit()
        _, links = await _stored(db)

    assert links == {held: False, free: True}


async def _request_change(db) -> None:
    async with db.sessions() as session:
        await AuthRepository(session).create_email_change_token(
            db.owner,
            f"wanted-{uuid4().hex}@example.test",
            _hash_token(uuid4().hex),
            datetime.now(UTC) + timedelta(hours=1),
        )
        await session.commit()


@pytest.mark.asyncio
async def test_two_requests_for_a_change_leave_one_usable_link(
    request: pytest.FixtureRequest,
) -> None:
    async with _database(request) as db:
        async with asyncio.timeout(120), asyncio.TaskGroup() as group:
            async with db.engine.connect() as blocker, blocker.begin():
                await blocker.execute(
                    text("SELECT id FROM users WHERE id = :id FOR UPDATE"),
                    {"id": db.owner},
                )
                for _ in range(2):
                    group.create_task(_request_change(db))
                while await blocker.scalar(_ROW_LOCK_WAITERS_SQL) != 2:
                    await blocker.execute(text("SELECT pg_stat_clear_snapshot()"))
                    await asyncio.sleep(0.05)
        _, links = await _stored(db)

    assert sorted(links.values()) == [False, True]
