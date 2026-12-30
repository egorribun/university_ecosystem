"""ADR-041 push ownership contracts against separate PostgreSQL sessions."""

from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, status
from sqlalchemy import select, text, update

import app.core.database as database
from app.models import ActiveSession, PushSubscription, User, UserPushTopic
from app.routers import notifications
from app.schemas.notifications import PushSubscriptionDelete, PushSubscriptionIn
from app.services import webpush
from app.services.push_topics import (
    resolve_subscription_topics_for_user,
    synchronize_user_topics,
)
from app.services.webpush import WebPushResult
from tests.conftest import call_injected
from tests.fixtures.auth.auth_fixtures import create_access_token

pytestmark = pytest.mark.integration

EVENTS = "events.published"
SYSTEM = "system.release"


def _require_postgres() -> None:
    if database.engine.dialect.name != "postgresql":
        # SQLite unit shards share one connection and cannot race sessions.
        # QUALITY-2509 @egorribun: required PostgreSQL lane runs this file.
        pytest.skip("push ownership concurrency requires PostgreSQL sessions")


async def _preference(user_id: uuid.UUID) -> list[str] | None:
    async with database.async_session() as session:
        row = (
            await session.execute(
                select(UserPushTopic).where(UserPushTopic.user_id == user_id)
            )
        ).scalar_one_or_none()
        return None if row is None else list(row.topics)


async def _claim(endpoint: str, user_id: uuid.UUID) -> object:
    payload = PushSubscriptionIn(
        endpoint=endpoint, keys={"p256dh": "p256dh", "auth": "auth"}
    )
    request = MagicMock()
    request.client = None
    request.headers.get.return_value = None
    async with database.async_session() as session:
        return await call_injected(
            notifications.subscribe,
            payload=payload,
            request=request,
            user=SimpleNamespace(id=user_id, role=None, locale=None),
            provides={"AsyncDatabaseSession": session},
        )


async def test_concurrent_claims_leave_the_row_bound_to_its_final_owner(
    user_factory,
) -> None:
    _require_postgres()
    first = await user_factory()
    second = await user_factory()
    async with database.async_session() as session:
        await synchronize_user_topics(session, user_id=first.id, topics=[EVENTS])
        await synchronize_user_topics(session, user_id=second.id, topics=[SYSTEM])
        await session.commit()
    endpoint = f"https://push.example.test/{uuid.uuid4().hex}"

    with (
        patch.object(
            notifications,
            "_validate_subscription_payload",
            new=AsyncMock(return_value=(endpoint, "p256dh", "auth")),
        ),
        patch.object(notifications, "enforce_rate_limit", new=AsyncMock()),
    ):
        results = await asyncio.gather(
            _claim(endpoint, first.id),
            _claim(endpoint, second.id),
            return_exceptions=True,
        )

    for result in results:
        if isinstance(result, BaseException):
            assert isinstance(result, HTTPException)
            assert result.status_code == 409
    assert any(not isinstance(result, BaseException) for result in results)
    async with database.async_session() as session:
        row = (
            await session.execute(
                select(PushSubscription).where(PushSubscription.endpoint == endpoint)
            )
        ).scalar_one()
    expected = {first.id: [EVENTS], second.id: [SYSTEM]}
    assert row.topics == expected[row.user_id]
    assert await _preference(first.id) == [EVENTS]
    assert await _preference(second.id) == [SYSTEM]


async def test_explicit_opt_out_is_stored_as_an_empty_json_list(user_factory) -> None:
    _require_postgres()
    user = await user_factory()
    async with database.async_session() as session:
        await synchronize_user_topics(session, user_id=user.id, topics=[])
        await session.commit()

    assert await _preference(user.id) == []
    async with database.async_session() as session:
        assert (
            await resolve_subscription_topics_for_user(
                session, user_id=user.id, requested_topics=None
            )
            == []
        )


_ROW_WAITING_SQL = text(
    "SELECT count(*) FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted"
)


async def test_a_registration_waiting_behind_a_sign_out_is_refused(
    async_client, db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The sign-in is checked after the account lock, not before it."""
    _require_postgres()
    monkeypatch.setattr(notifications, "_validate_public_endpoint_dns", AsyncMock())
    user_id = (await user_factory()).id
    token, session = await create_access_token(str(user_id), db_session)
    session_id = session.id
    endpoint = f"https://push.example.test/{uuid.uuid4().hex}"

    async with database.async_session() as sign_out:
        await sign_out.execute(
            select(User.id).where(User.id == user_id).with_for_update()
        )
        claim = asyncio.create_task(
            async_client.post(
                "/push/subscribe",
                json={
                    "endpoint": endpoint,
                    "keys": {"p256dh": "p256dh", "auth": "auth"},
                },
                headers={"Authorization": f"Bearer {token}"},
            )
        )
        async with asyncio.timeout(30):
            waiting = 0
            while not waiting and not claim.done():
                async with database.async_session() as watcher:
                    waiting = await watcher.scalar(_ROW_WAITING_SQL)
        assert not claim.done()
        await sign_out.execute(
            update(ActiveSession)
            .where(ActiveSession.id == session_id)
            .values(revoked_at=datetime.now(UTC))
        )
        await sign_out.commit()

    refused = await claim

    assert refused.status_code == status.HTTP_401_UNAUTHORIZED, refused.text
    async with database.async_session() as reader:
        stored = await reader.scalar(
            select(PushSubscription.id).where(PushSubscription.endpoint == endpoint)
        )
    assert stored is None


_BLOCKED_SESSIONS_SQL = text(
    "SELECT count(*) FROM pg_stat_activity "
    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
)


async def test_two_new_devices_registering_together_keep_the_limit(
    user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Both registrations count after the other one, not beside it."""
    _require_postgres()
    user_id = (await user_factory()).id
    limit = notifications.MAX_PUSH_DEVICES
    async with database.async_session() as session:
        session.add_all(
            PushSubscription(
                user_id=user_id,
                endpoint=f"https://push.example.test/{uuid.uuid4().hex}",
                p256dh="p256dh",
                auth="auth",
                topics=[],
                last_seen_at=datetime(2026, 1, day, tzinfo=UTC),
            )
            for day in range(1, limit)
        )
        await session.commit()
    new = [f"https://push.example.test/{uuid.uuid4().hex}" for _ in range(2)]

    monkeypatch.setattr(notifications, "_validate_public_endpoint_dns", AsyncMock())
    monkeypatch.setattr(notifications, "enforce_rate_limit", AsyncMock())

    async with database.async_session() as holder:
        await holder.execute(
            select(User.id).where(User.id == user_id).with_for_update()
        )
        claims = [asyncio.create_task(_claim(endpoint, user_id)) for endpoint in new]
        async with asyncio.timeout(30):
            blocked = 0
            while blocked < len(claims):
                async with database.async_session() as watcher:
                    blocked = await watcher.scalar(_BLOCKED_SESSIONS_SQL)
        await holder.commit()
    await asyncio.gather(*claims)

    async with database.async_session() as reader:
        stored = set(
            await reader.scalars(
                select(PushSubscription.endpoint).where(
                    PushSubscription.user_id == user_id
                )
            )
        )
    assert len(stored) == limit
    assert stored.issuperset(new)


async def test_a_registration_survives_a_deadlock_with_a_delivery_result(
    user_factory, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A delivery result takes no owner lock, so it can meet the limit's delete."""
    _require_postgres()
    user_id = (await user_factory()).id
    registering = f"https://push.example.test/{uuid.uuid4().hex}"
    rows = [
        PushSubscription(
            user_id=user_id,
            endpoint=endpoint,
            p256dh="p256dh",
            auth="auth",
            topics=[],
            last_seen_at=datetime(2026, 1, day, tzinfo=UTC),
        )
        # One device more than the limit; the first one is the oldest.
        for day, endpoint in enumerate(
            [
                f"{registering}-{index}"
                for index in range(notifications.MAX_PUSH_DEVICES)
            ]
            + [registering],
            start=1,
        )
    ]
    async with database.async_session() as session:
        session.add_all(rows)
        await session.commit()
    surplus_id, registering_id = rows[0].id, rows[-1].id
    monkeypatch.setattr(notifications, "_validate_public_endpoint_dns", AsyncMock())
    monkeypatch.setattr(notifications, "enforce_rate_limit", AsyncMock())
    caplog.set_level(logging.WARNING)

    def touch(row_id: uuid.UUID):
        return (
            update(PushSubscription)
            .where(PushSubscription.id == row_id)
            .values(user_agent="delivered")
        )

    async with database.async_session() as delivery:
        # It looks for a circle far later than the registration, which is then
        # the one that PostgreSQL aborts.
        await delivery.execute(text("SET LOCAL deadlock_timeout = '30s'"))
        await delivery.execute(touch(surplus_id))
        claim = asyncio.create_task(_claim(registering, user_id))
        async with asyncio.timeout(30):
            blocked = 0
            while not blocked and not claim.done():
                async with database.async_session() as watcher:
                    blocked = await watcher.scalar(_BLOCKED_SESSIONS_SQL)
        assert not claim.done()
        # Closes the circle: the registration holds this row and waits for that one.
        await delivery.execute(touch(registering_id))
        await delivery.commit()

    await claim

    assert "push.subscribe.deadlock" in caplog.text
    async with database.async_session() as reader:
        stored = set(
            await reader.scalars(
                select(PushSubscription.id).where(PushSubscription.user_id == user_id)
            )
        )
    assert len(stored) == notifications.MAX_PUSH_DEVICES
    assert registering_id in stored
    assert surplus_id not in stored


async def test_unsubscribe_waits_for_owner_lock_and_does_not_break_topic_sync(
    user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    _require_postgres()
    user = await user_factory()
    endpoint = f"https://push.example.test/{uuid.uuid4().hex}"
    async with database.async_session() as session:
        session.add(
            PushSubscription(
                user_id=user.id,
                endpoint=endpoint,
                p256dh="p256dh",
                auth="auth",
                topics=[],
            )
        )
        await session.commit()
    monkeypatch.setattr(notifications, "enforce_rate_limit", AsyncMock())

    async def _unsubscribe() -> dict[str, bool]:
        request = MagicMock()
        request.client = None
        request.headers.get.return_value = None
        async with database.async_session() as session:
            return await call_injected(
                notifications.unsubscribe,
                payload=PushSubscriptionDelete(endpoint=endpoint),
                request=request,
                user=SimpleNamespace(id=user.id, role=None, locale=None),
                provides={"AsyncDatabaseSession": session},
            )

    async with database.async_session() as sync_tx:
        await sync_tx.execute(
            select(User.id).where(User.id == user.id).with_for_update()
        )
        await synchronize_user_topics(sync_tx, user_id=user.id, topics=[EVENTS])
        removal = asyncio.create_task(_unsubscribe())
        async with asyncio.timeout(30):
            blocked = 0
            while not blocked and not removal.done():
                async with database.async_session() as watcher:
                    blocked = await watcher.scalar(_BLOCKED_SESSIONS_SQL)
        assert not removal.done()
        await sync_tx.commit()

    assert await removal == {"ok": True, "removed": True}
    async with database.async_session() as reader:
        stored = await reader.scalar(
            select(PushSubscription.id).where(PushSubscription.endpoint == endpoint)
        )
    assert stored is None
    assert await _preference(user.id) == [EVENTS]


async def test_dead_endpoint_delete_waits_while_topic_sync_holds_subscription_lock(
    user_factory,
) -> None:
    _require_postgres()
    user = await user_factory()
    endpoint = f"https://push.example.test/{uuid.uuid4().hex}"
    async with database.async_session() as session:
        sub = PushSubscription(
            user_id=user.id,
            endpoint=endpoint,
            p256dh="p256dh",
            auth="auth",
            topics=[],
            binding_version=0,
        )
        session.add(sub)
        await session.commit()
        sub_id = sub.id

    async with database.async_session() as sync_tx:
        await synchronize_user_topics(sync_tx, user_id=user.id, topics=[SYSTEM])
        cleanup = asyncio.create_task(
            webpush.process_push_results(
                [
                    WebPushResult(
                        subscription_id=sub_id,
                        endpoint=endpoint,
                        user_id=user.id,
                        status="gone",
                        status_code=410,
                        _binding_version=0,
                    )
                ]
            )
        )
        async with asyncio.timeout(30):
            blocked = 0
            while not blocked and not cleanup.done():
                async with database.async_session() as watcher:
                    blocked = await watcher.scalar(_BLOCKED_SESSIONS_SQL)
        assert not cleanup.done()
        await sync_tx.commit()

    await cleanup
    async with database.async_session() as reader:
        stored = await reader.scalar(
            select(PushSubscription.id).where(PushSubscription.id == sub_id)
        )
    assert stored is None
    assert await _preference(user.id) == [SYSTEM]
