"""Deleting a chat together with everything in it.

A group chat goes, with its messages and files, as soon as its last member is
gone. An erased account is not a member: nobody can sign in to it again.

Callers lock the chat row and then its roster first, and own the transaction.
Stored objects are not touched here: the cleanup events staged with the deletion
are delivered after the commit, and their handler keeps any file that another
attachment still names. A storage failure therefore never keeps a chat.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy.exc import SQLAlchemyError

from app.core.database import async_session
from app.core.events import AttachmentCleanupRequested, ChatDeleted
from app.core.logging import get_logger
from app.core.tenant import maintenance_tenant_scope
from app.models.domain_events import StoredEvent
from app.repositories.chat_repository import ChatRepository

if TYPE_CHECKING:
    import uuid
    from collections.abc import AsyncIterator, Awaitable, Callable, Sequence

    from app.core.protocols import AsyncDatabaseSession
    from app.schemas.dtos.chat import MessageDTO

logger = get_logger(__name__)

MESSAGE_PAGE_SIZE = 512
_ATTACHMENT_EVENT_URL_BATCH_SIZE = 128


async def message_pages(
    repository: ChatRepository, chat_id: uuid.UUID, user_id: uuid.UUID
) -> AsyncIterator[list[MessageDTO]]:
    """Yield bounded, locked message pages using their self-contained cursor.

    ``user_id`` is the row-level-security identity and must be a current member.
    The cursor embeds the final message's timestamp and ID, so deleting that
    page does not invalidate the next keyset query. Message rows are locked
    before their attachments are loaded to serialize FK inserts with cleanup.
    """
    cursor: str | None = None
    while True:
        messages, has_more, next_cursor = await repository.get_messages(
            chat_id,
            cursor,
            MESSAGE_PAGE_SIZE,
            user_id=user_id,
            for_update=True,
        )
        if not messages:
            if has_more:
                raise RuntimeError("chat maintenance page returned no cursor rows")
            return

        yield messages
        if not has_more:
            return
        if next_cursor is None:
            raise RuntimeError("chat maintenance page omitted its next cursor")
        cursor = next_cursor


def page_attachment_urls(messages: list[MessageDTO]) -> list[str]:
    return [
        attachment.url
        for message in messages
        for attachment in message.attachments
        if attachment.url
    ]


def stage_attachment_cleanup_events(
    repository: ChatRepository, chat_id: uuid.UUID, urls: list[str]
) -> None:
    for start in range(0, len(urls), _ATTACHMENT_EVENT_URL_BATCH_SIZE):
        url_batch = urls[start : start + _ATTACHMENT_EVENT_URL_BATCH_SIZE]
        repository.add(
            StoredEvent(
                event_type=AttachmentCleanupRequested.EVENT_TYPE,
                aggregate_type="Chat",
                aggregate_id=str(chat_id),
                payload={"chat_id": str(chat_id), "attachment_urls": url_batch},
            )
        )


async def delete_locked_chat(
    repository: ChatRepository,
    chat_id: uuid.UUID,
    *,
    reader_id: uuid.UUID,
    member_ids: Sequence[uuid.UUID],
    flush: Callable[[], Awaitable[None]],
) -> tuple[int, int]:
    """Delete a locked chat with its messages, bell entries and stored files.

    ``reader_id`` must still be on the roster: the message policy shows the
    history to members only, and every row has to be seen so that no file is
    left behind. ``member_ids`` are told that the chat is gone.

    Returns the number of messages and of attachments deleted.
    """
    # Staged before the delete, in its transaction: the outbox then removes each
    # member's hub room even if every immediate attempt fails.
    for member_id in member_ids:
        repository.add(
            StoredEvent(
                event_type=ChatDeleted.EVENT_TYPE,
                aggregate_type="Chat",
                aggregate_id=str(chat_id),
                payload={"chat_id": str(chat_id), "participant_id": str(member_id)},
            )
        )

    message_count = 0
    attachment_count = 0
    async for messages in message_pages(repository, chat_id, reader_id):
        urls = page_attachment_urls(messages)
        message_count += len(messages)
        attachment_count += len(urls)
        await repository.delete_message_notifications(
            chat_id, [message.id for message in messages]
        )
        stage_attachment_cleanup_events(repository, chat_id, urls)
        await flush()

    await repository.delete_chat(chat_id)
    return message_count, attachment_count


async def delete_groups_left_by_erased_account(
    db: AsyncDatabaseSession, user_id: uuid.UUID
) -> None:
    """Delete the group chats of which an erased account was the last member."""
    repository = ChatRepository(db)
    # Ordered, so that two erasures take the shared chat locks in one order.
    for chat_id in await repository.group_chat_ids_of(user_id):
        # The lock orders this against a member who is leaving or being added.
        snapshot = await repository.lock_membership_snapshot(chat_id)
        if snapshot is None or user_id not in snapshot.participant_ids:
            continue
        others = [member for member in snapshot.participant_ids if member != user_id]
        if others and await repository.any_account_not_erased(others):
            if snapshot.created_by == user_id:
                heir = await repository.select_active_group_heir(chat_id, user_id)
                if heir is not None:
                    await repository.set_group_owner(chat_id, heir)
            continue
        await delete_locked_chat(
            repository,
            chat_id,
            reader_id=user_id,
            member_ids=snapshot.participant_ids,
            flush=db.flush,
        )


async def _delete_if_abandoned(db: AsyncDatabaseSession, chat_id: uuid.UUID) -> bool:
    repository = ChatRepository(db)
    snapshot = await repository.lock_membership_snapshot(chat_id)
    if snapshot is None:
        return False
    members = snapshot.participant_ids
    if members and await repository.any_account_not_erased(members):
        return False

    if members:
        reader_id = members[0]
    else:
        # The message policy shows a history to members only. Any account serves
        # as the reader: its row is never committed, the chat's cascade removes
        # it in this same transaction.
        stand_in = await repository.any_account_id()
        if stand_in is None:
            return False
        reader_id = stand_in
        await repository.add_participant(chat_id, reader_id)
    await delete_locked_chat(
        repository, chat_id, reader_id=reader_id, member_ids=(), flush=db.flush
    )
    return True


async def delete_abandoned_group_chats() -> int:
    """Delete the group chats that have no member left (nightly clean-up).

    Leaving and erasing delete such a chat at once. This removes those that
    older versions kept. Each chat has a transaction of its own.
    """
    deleted = 0
    with maintenance_tenant_scope():
        async with async_session() as db:
            chat_ids = await ChatRepository(db).abandoned_group_chat_ids()
        for chat_id in chat_ids:
            try:
                async with async_session() as db:
                    removed = await _delete_if_abandoned(db, chat_id)
                    await db.commit()
            except SQLAlchemyError:
                # The next night tries this chat again; the others must not wait.
                logger.exception("abandoned_group_chat_cleanup_failed")
                continue
            deleted += int(removed)
    if deleted:
        logger.info("Removed %d group chats without members", deleted)
    return deleted
