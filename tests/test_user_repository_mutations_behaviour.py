"""Behavioral regression tests for UserRepository mutation boundaries."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import pytest
from pydantic import BaseModel
from sqlalchemy import insert, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import models
from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.events import ChatDeleted
from app.core.protocols import AsyncDatabaseSession
from app.models.chat import Chat, Message, chat_participants
from app.repositories import user_repository
from app.repositories.user_repository import UserRepository

UserFactory = Callable[..., Awaitable[models.User]]

_CREDENTIAL_FIELD = "hashed_password"
_UPDATED_DIGEST = "updated-digest-value"
_IGNORED_DIGEST = "ignored-value"


class _ProfileEdit(BaseModel):
    full_name: str | None = None
    hashed_password: str | None = None


def _push_subscription(
    user_id: uuid.UUID,
    tag: str,
    *,
    session_id: uuid.UUID | None,
) -> models.PushSubscription:
    return models.PushSubscription(
        user_id=user_id,
        endpoint=f"https://push.example.com/{tag}",
        p256dh="public-part",
        auth="auth-part",
        session_id=session_id,
    )


def _email_change_token(
    user_id: uuid.UUID,
    tag: str,
    *,
    used: bool = False,
) -> models.EmailChangeToken:
    return models.EmailChangeToken(
        user_id=user_id,
        new_email=f"pending-{tag}@example.com",
        token_hash=f"token-digest-{tag}",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        used=used,
    )


@pytest.mark.asyncio
async def test_password_update_retires_push_and_email_tokens_for_owner_only(
    db_session: AsyncSession,
    user_factory: UserFactory,
) -> None:
    owner = await user_factory()
    other = await user_factory()
    owner_id = owner.id
    other_id = other.id

    owner_session_sub = _push_subscription(
        owner_id, "owner-session", session_id=uuid.uuid4()
    )
    owner_plain_sub = _push_subscription(owner_id, "owner-plain", session_id=None)
    other_sub = _push_subscription(other_id, "other-session", session_id=uuid.uuid4())

    owner_pending = _email_change_token(owner_id, "owner-pending", used=False)
    owner_used = _email_change_token(owner_id, "owner-used", used=True)
    other_pending = _email_change_token(other_id, "other-pending", used=False)

    db_session.add_all(
        [
            owner_session_sub,
            owner_plain_sub,
            other_sub,
            owner_pending,
            owner_used,
            other_pending,
        ]
    )
    await db_session.flush()
    owner_session_sub_id = owner_session_sub.id
    owner_plain_sub_id = owner_plain_sub.id
    other_sub_id = other_sub.id
    owner_pending_id = owner_pending.id
    owner_used_id = owner_used.id
    other_pending_id = other_pending.id
    await db_session.commit()

    repo = UserRepository(db_session)
    updated = await repo.update(owner_id, {_CREDENTIAL_FIELD: _UPDATED_DIGEST})
    assert updated is not None

    stored_hash = await db_session.scalar(
        select(models.User.hashed_password).where(models.User.id == owner_id)
    )
    assert stored_hash == "updated-digest-value"

    remaining_subs = set(
        (await db_session.scalars(select(models.PushSubscription.id))).all()
    )
    assert remaining_subs == {other_sub_id}

    token_states = dict(
        (
            await db_session.execute(
                select(models.EmailChangeToken.id, models.EmailChangeToken.used)
            )
        )
        .tuples()
        .all()
    )
    assert token_states == {
        owner_pending_id: True,
        owner_used_id: True,
        other_pending_id: False,
    }

    # Both changes stay inside the caller transaction until commit.
    await db_session.rollback()
    restored_subs = set(
        (await db_session.scalars(select(models.PushSubscription.id))).all()
    )
    assert restored_subs == {owner_session_sub_id, owner_plain_sub_id, other_sub_id}
    restored_pending = await db_session.scalar(
        select(models.EmailChangeToken.used).where(
            models.EmailChangeToken.id == owner_pending_id
        )
    )
    assert restored_pending is False


@pytest.mark.asyncio
async def test_password_update_retires_push_before_invalidating_email_tokens(
    db_session: AsyncSession,
    user_factory: UserFactory,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner = await user_factory()
    owner_id = owner.id
    await db_session.commit()

    calls: list[tuple[str, bool, dict[str, Any]]] = []
    real_retire = user_repository.retire_push_subscriptions
    real_invalidate = user_repository.invalidate_email_change_tokens

    async def spy_retire(db: AsyncSession, **kwargs: Any) -> None:
        calls.append(("retire_push_subscriptions", db is db_session, kwargs))
        await real_retire(db, **kwargs)

    async def spy_invalidate(db: AsyncSession, **kwargs: Any) -> None:
        calls.append(("invalidate_email_change_tokens", db is db_session, kwargs))
        await real_invalidate(db, **kwargs)

    monkeypatch.setattr(user_repository, "retire_push_subscriptions", spy_retire)
    monkeypatch.setattr(
        user_repository, "invalidate_email_change_tokens", spy_invalidate
    )

    repo = UserRepository(db_session)
    assert await repo.update(uuid.uuid4(), {_CREDENTIAL_FIELD: _IGNORED_DIGEST}) is None
    assert calls == []

    updated = await repo.update(owner_id, {_CREDENTIAL_FIELD: _UPDATED_DIGEST})
    assert updated is not None
    assert calls == [
        ("retire_push_subscriptions", True, {"user_id": owner_id}),
        ("invalidate_email_change_tokens", True, {"user_id": owner_id}),
    ]


@pytest.mark.asyncio
async def test_non_password_update_keeps_push_subscriptions_and_email_tokens(
    db_session: AsyncSession,
    user_factory: UserFactory,
) -> None:
    owner = await user_factory()
    owner_id = owner.id
    subscription = _push_subscription(owner_id, "kept-sub", session_id=uuid.uuid4())
    pending_token = _email_change_token(owner_id, "kept-token", used=False)
    db_session.add_all([subscription, pending_token])
    await db_session.flush()
    subscription_id = subscription.id
    pending_token_id = pending_token.id
    await db_session.commit()

    repo = UserRepository(db_session)
    await repo.update(
        owner_id,
        {
            "full_name": "Renamed Person",
            "email": "renamed-person@example.com",
            "is_active": False,
        },
    )
    await repo.update(owner_id, _ProfileEdit(full_name="Renamed Again"))
    await db_session.commit()

    remaining_subs = list(
        (await db_session.scalars(select(models.PushSubscription.id))).all()
    )
    assert remaining_subs == [subscription_id]
    still_unused = await db_session.scalar(
        select(models.EmailChangeToken.used).where(
            models.EmailChangeToken.id == pending_token_id
        )
    )
    assert still_unused is False


@pytest.mark.asyncio
@pytest.mark.parametrize("as_string", [False, True], ids=["uuid", "string"])
async def test_account_erasure_deletes_only_groups_left_without_active_members(
    db_session: AsyncSession,
    user_factory: UserFactory,
    as_string: bool,
) -> None:
    leaver = await user_factory()
    active_peer = await user_factory()
    erased_peer = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    leaver_id = leaver.id
    active_peer_id = active_peer.id
    erased_peer_id = erased_peer.id

    solo_group = Chat(chat_type="group", name="Solo", created_by=leaver_id)
    last_active_group = Chat(
        chat_type="group", name="Last Active", created_by=leaver_id
    )
    shared_group = Chat(chat_type="group", name="Shared", created_by=leaver_id)
    unrelated_group = Chat(
        chat_type="group", name="Unrelated", created_by=active_peer_id
    )
    db_session.add_all([solo_group, last_active_group, shared_group, unrelated_group])
    await db_session.flush()
    solo_id = solo_group.id
    last_active_id = last_active_group.id
    shared_id = shared_group.id
    unrelated_id = unrelated_group.id

    await db_session.execute(
        insert(chat_participants),
        [
            {"chat_id": solo_id, "user_id": leaver_id},
            {"chat_id": last_active_id, "user_id": leaver_id},
            {"chat_id": last_active_id, "user_id": erased_peer_id},
            {"chat_id": shared_id, "user_id": leaver_id},
            {"chat_id": shared_id, "user_id": active_peer_id},
            {"chat_id": unrelated_id, "user_id": active_peer_id},
        ],
    )
    db_session.add_all(
        [
            Message(chat_id=solo_id, sender_id=leaver_id, content="solo"),
            Message(chat_id=last_active_id, sender_id=leaver_id, content="last"),
            Message(chat_id=shared_id, sender_id=active_peer_id, content="shared"),
            Message(chat_id=unrelated_id, sender_id=active_peer_id, content="other"),
        ]
    )
    await db_session.commit()

    target: uuid.UUID | str = str(leaver_id) if as_string else leaver_id
    await UserRepository(db_session).delete_sensitive_data(target)

    remaining_chats = set((await db_session.scalars(select(Chat.id))).all())
    assert remaining_chats == {shared_id, unrelated_id}

    deleted_events = set(
        (
            await db_session.scalars(
                select(models.StoredEvent.aggregate_id).where(
                    models.StoredEvent.event_type == ChatDeleted.EVENT_TYPE
                )
            )
        ).all()
    )
    assert deleted_events == {str(solo_id), str(last_active_id)}

    # Group cleanup happens in the caller transaction and rolls back with it.
    await db_session.rollback()
    restored_chats = set((await db_session.scalars(select(Chat.id))).all())
    assert restored_chats == {solo_id, last_active_id, shared_id, unrelated_id}


@pytest.mark.asyncio
async def test_access_log_redaction_keeps_exact_timestamp_and_distinct_resource_id(
    db_session: AsyncSession,
    user_factory: UserFactory,
) -> None:
    person = await user_factory()
    other = await user_factory()
    person_id = person.id
    other_id = other.id
    exact_timestamp = datetime(2026, 6, 15, 14, 30, 45, 123456, tzinfo=UTC)

    entry = models.DataAccessLog(
        actor_user_id=other_id,
        subject_user_id=person_id,
        resource_type="schedule",
        resource_id="course-42",
        action="export",
        created_at=exact_timestamp,
        ip_address="198.51.100.77",
        user_agent="OperatorAgent/3.0",
        context={"ticket": "example"},
        signature="sig-example",
    )
    db_session.add(entry)
    await db_session.flush()
    log_id = entry.id
    await db_session.commit()

    [returned] = await UserRepository(db_session).get_user_access_logs(person_id)

    assert returned.id == log_id
    assert returned.created_at.replace(tzinfo=UTC) == exact_timestamp
    assert returned.subject_user_id == person_id
    assert returned.resource_type == "schedule"
    assert returned.resource_id == "course-42"
    assert returned.action == "export"
    assert returned.actor_user_id is None
    assert returned.ip_address is None
    assert returned.user_agent is None
    assert returned.context is None
    assert returned.signature is None


@pytest.mark.asyncio
async def test_get_invite_code_rejects_removed_lock_flag() -> None:
    repo = UserRepository(cast(AsyncDatabaseSession, object()))

    with pytest.raises(TypeError, match="with_for_update"):
        await cast(Any, repo).get_invite_code("CODE", with_for_update=False)


def test_user_repository_module_exports_only_repository() -> None:
    assert user_repository.__all__ == ["UserRepository"]
    assert not hasattr(user_repository, "get_user_repository")
