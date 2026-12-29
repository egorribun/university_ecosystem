"""Deleting a chat message deletes the bell entries that quote it.

The SQLite session proves which rows match; the PostgreSQL lane proves the tenant
boundary and the index plan (tests/integration).
"""

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import select
from sqlalchemy.dialects import postgresql

from app.core.chat_notification_keys import (
    CHAT_MESSAGE_NOTIFICATION_TYPE,
    CHAT_REPLY_NOTIFICATION_TYPE,
    chat_message_dedupe_key,
    chat_notification_url,
    chat_reply_dedupe_key,
)
from app.core.tenant import set_current_tenant, tenant_id_ctx
from app.models import Notification
from app.models.chat import Attachment, Chat, Message
from app.repositories.chat_repository import ChatRepository


def _entry(user_id, kind, url, dedupe_key):
    return Notification(
        user_id=user_id,
        title="Alice",
        body="the quoted first characters",
        type=kind,
        url=url,
        dedupe_key=dedupe_key,
        _allow_system_managed_assignment=True,
    )


async def _remaining(db_session) -> set[uuid.UUID]:
    return set((await db_session.execute(select(Notification.id))).scalars().all())


@pytest.mark.asyncio
async def test_deletes_only_the_given_messages_entries_in_this_chat(
    db_session, user_factory
):
    sender = await user_factory()
    first = await user_factory()
    second = await user_factory()
    chat_id = uuid.uuid4()
    other_chat_id = uuid.uuid4()
    gone_id = uuid.uuid4()
    kept_id = uuid.uuid4()
    here = f"/messenger/{chat_id}"

    doomed = [
        _entry(first.id, "chat.message", here, chat_message_dedupe_key(gone_id)),
        _entry(second.id, "chat.message", here, chat_message_dedupe_key(gone_id)),
        _entry(second.id, "chat.reply", here, chat_reply_dedupe_key(gone_id)),
    ]
    untouched = [
        # Another message of the same chat.
        _entry(first.id, "chat.message", here, chat_message_dedupe_key(kept_id)),
        # The same key in another chat.
        _entry(
            first.id,
            "chat.message",
            f"/messenger/{other_chat_id}",
            chat_message_dedupe_key(gone_id),
        ),
        # Not a chat entry, even with this chat's link and a matching key.
        _entry(first.id, "event.reminder", here, chat_message_dedupe_key(gone_id)),
        _entry(first.id, "event.reminder", here, "event-reminder:1"),
        _entry(sender.id, "system.release", "/news", None),
    ]
    db_session.add_all([*doomed, *untouched])
    await db_session.commit()
    untouched_ids = {entry.id for entry in untouched}

    deleted = await ChatRepository(db_session).delete_message_notifications(
        chat_id, [gone_id, gone_id]
    )
    await db_session.commit()

    assert deleted == 3
    assert await _remaining(db_session) == untouched_ids


@pytest.mark.asyncio
async def test_nothing_to_delete_runs_no_statement(db_session):
    repository = ChatRepository(db_session)
    db_session.execute = AsyncMock()

    assert await repository.delete_message_notifications(uuid.uuid4(), []) == 0

    db_session.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_large_histories_are_deleted_in_bounded_batches():
    chat_id = uuid.uuid4()
    message_ids = [uuid.uuid4() for _ in range(2_001)]
    session = MagicMock()
    session.execute = AsyncMock(return_value=SimpleNamespace(rowcount=-1))
    session.get_bind.return_value = SimpleNamespace(
        dialect=SimpleNamespace(name="sqlite")
    )

    deleted = await ChatRepository(session).delete_message_notifications(
        chat_id, message_ids
    )

    statements = [call.args[0] for call in session.execute.await_args_list]
    assert len(statements) == 3
    for statement, size in zip(statements, (1_000, 1_000, 1), strict=True):
        # A message has a message key and a reply key, matched as one IN list.
        assert len(statement.compile().params["dedupe_key_1"]) == 2 * size
    # A driver that reports no rowcount contributes nothing, never a negative.
    assert deleted == 0


@pytest.mark.asyncio
async def test_postgres_delete_is_scoped_to_the_current_tenant_explicitly():
    tenant = uuid.uuid4()
    session = MagicMock()
    session.execute = AsyncMock(return_value=SimpleNamespace(rowcount=2))
    session.get_bind.return_value = SimpleNamespace(
        dialect=SimpleNamespace(name="postgresql")
    )
    token = set_current_tenant(tenant)
    try:
        deleted = await ChatRepository(session).delete_message_notifications(
            uuid.uuid4(), [uuid.uuid4()]
        )
    finally:
        tenant_id_ctx.reset(token)

    assert deleted == 2
    sql = str(session.execute.await_args.args[0].compile(dialect=postgresql.dialect()))
    assert "tenant_id = " in sql
    assert "notifications.dedupe_key IN " in sql
    assert "notifications.url = " in sql
    assert "LIKE" not in sql.upper()


@pytest.mark.asyncio
async def test_postgres_delete_without_a_tenant_relies_on_the_row_policy_alone():
    session = MagicMock()
    session.execute = AsyncMock(return_value=SimpleNamespace(rowcount=1))
    session.get_bind.return_value = SimpleNamespace(
        dialect=SimpleNamespace(name="postgresql")
    )

    await ChatRepository(session).delete_message_notifications(
        uuid.uuid4(), [uuid.uuid4()]
    )

    sql = str(session.execute.await_args.args[0].compile(dialect=postgresql.dialect()))
    assert "tenant_id" not in sql


@pytest.mark.asyncio
async def test_deletes_only_one_members_notifications_for_this_chat(
    db_session, user_factory
):
    owner = await user_factory()
    kept = await user_factory()
    removed = await user_factory()
    chat = Chat(
        chat_type="group",
        name="Study",
        created_by=owner.id,
        participants=[owner, kept, removed],
    )
    other_chat = Chat(
        chat_type="group",
        name="Other",
        created_by=owner.id,
        participants=[owner, removed],
    )
    db_session.add_all([chat, other_chat])
    await db_session.commit()

    here = chat_notification_url(chat.id)
    elsewhere = chat_notification_url(other_chat.id)
    doomed = [
        _entry(
            removed.id,
            CHAT_MESSAGE_NOTIFICATION_TYPE,
            here,
            chat_message_dedupe_key(uuid.uuid4()),
        ),
        _entry(
            removed.id,
            CHAT_REPLY_NOTIFICATION_TYPE,
            here,
            chat_reply_dedupe_key(uuid.uuid4()),
        ),
    ]
    untouched = [
        _entry(
            kept.id,
            CHAT_MESSAGE_NOTIFICATION_TYPE,
            here,
            chat_message_dedupe_key(uuid.uuid4()),
        ),
        _entry(
            kept.id,
            CHAT_REPLY_NOTIFICATION_TYPE,
            here,
            chat_reply_dedupe_key(uuid.uuid4()),
        ),
        _entry(removed.id, "news", here, "news:1"),
        _entry(
            removed.id,
            CHAT_MESSAGE_NOTIFICATION_TYPE,
            elsewhere,
            chat_message_dedupe_key(uuid.uuid4()),
        ),
        _entry(
            removed.id,
            CHAT_REPLY_NOTIFICATION_TYPE,
            elsewhere,
            chat_reply_dedupe_key(uuid.uuid4()),
        ),
    ]
    db_session.add_all([*doomed, *untouched])
    await db_session.commit()
    untouched_ids = {entry.id for entry in untouched}

    deleted = await ChatRepository(db_session).delete_chat_notifications_for_user(
        chat.id, removed.id
    )
    await db_session.commit()

    assert deleted == 2
    assert await _remaining(db_session) == untouched_ids


@pytest.mark.asyncio
async def test_delete_message_attachments_is_scoped_to_chat(
    db_session, user_factory
) -> None:
    sender = await user_factory()
    peer = await user_factory()
    chat = Chat(chat_type="dm", participants=[sender, peer])
    other_chat = Chat(chat_type="dm", participants=[sender, peer])
    db_session.add_all([chat, other_chat])
    await db_session.flush()

    message = Message(chat_id=chat.id, sender_id=sender.id, content="hello")
    db_session.add(message)
    await db_session.flush()

    url = f"https://objects.example/chat_uploads/chat_{chat.id}/file.pdf"
    db_session.add(
        Attachment(
            message_id=message.id,
            url=url,
            file_type="file",
            filename="file.pdf",
            size=10,
        )
    )
    await db_session.commit()
    chat_id = chat.id
    other_chat_id = other_chat.id
    message_id = message.id
    repo = ChatRepository(db_session)

    assert (
        await repo.delete_message_attachments(message_id, chat_id=other_chat_id) == []
    )
    kept = (
        (
            await db_session.execute(
                select(Attachment.url).where(Attachment.message_id == message_id)
            )
        )
        .scalars()
        .all()
    )
    assert list(kept) == [url]

    assert await repo.delete_message_attachments(message_id, chat_id=chat_id) == [url]
    remaining = (
        (
            await db_session.execute(
                select(Attachment.id).where(Attachment.message_id == message_id)
            )
        )
        .scalars()
        .all()
    )
    assert list(remaining) == []


@pytest.mark.asyncio
async def test_postgres_user_chat_notifications_delete_is_scoped_to_tenant() -> None:
    tenant = uuid.uuid4()
    session = MagicMock()
    session.execute = AsyncMock(return_value=SimpleNamespace(rowcount=2))
    session.get_bind.return_value = SimpleNamespace(
        dialect=SimpleNamespace(name="postgresql")
    )
    token = set_current_tenant(tenant)
    try:
        deleted = await ChatRepository(session).delete_chat_notifications_for_user(
            uuid.uuid4(), uuid.uuid4()
        )
    finally:
        tenant_id_ctx.reset(token)

    assert deleted == 2
    sql = str(session.execute.await_args.args[0].compile(dialect=postgresql.dialect()))
    assert "tenant_id = " in sql
    assert "notifications.user_id = " in sql
    assert "notifications.url = " in sql
    assert "notifications.type IN " in sql
    assert "LIKE" not in sql.upper()


@pytest.mark.asyncio
async def test_postgres_user_chat_notifications_delete_without_tenant() -> None:
    session = MagicMock()
    session.execute = AsyncMock(return_value=SimpleNamespace(rowcount=1))
    session.get_bind.return_value = SimpleNamespace(
        dialect=SimpleNamespace(name="postgresql")
    )

    await ChatRepository(session).delete_chat_notifications_for_user(
        uuid.uuid4(), uuid.uuid4()
    )

    sql = str(session.execute.await_args.args[0].compile(dialect=postgresql.dialect()))
    assert "tenant_id" not in sql
