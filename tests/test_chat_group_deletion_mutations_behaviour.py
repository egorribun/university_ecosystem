"""Behavioral mutation-hardening tests for app/services/chat/group_deletion.py."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any, cast

import pytest
import structlog
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.constants import ANONYMIZED_USER_CREDENTIAL
from app.core.events import AttachmentCleanupRequested, ChatDeleted
from app.core.tenant import (
    bypass_rls_ctx,
    get_bypass_rls,
    get_current_tenant,
    tenant_id_ctx,
)
from app.models import User
from app.models.chat import Attachment, Chat, Message, chat_participants
from app.models.domain_events import StoredEvent
from app.repositories.chat_repository import ChatRepository
from app.schemas.dtos.chat import AttachmentDTO, MessageDTO
from app.services.chat.group_deletion import (
    delete_abandoned_group_chats,
    delete_groups_left_by_erased_account,
    delete_locked_chat,
    message_pages,
    page_attachment_urls,
    stage_attachment_cleanup_events,
)

_CLEANUP_FAILED = "abandoned_group_chat_cleanup_failed"
_CLEANUP_REMOVED = "Removed %d group chats without members"


def _make_message(
    chat_id: uuid.UUID,
    urls: Sequence[str] = (),
) -> MessageDTO:
    message_id = uuid.uuid4()
    now = datetime(2026, 1, 1, tzinfo=UTC)
    attachments = [
        AttachmentDTO(
            id=uuid.uuid4(),
            message_id=message_id,
            url=url,
            file_type="file",
            filename=f"file-{index}.txt",
            size=index + 1,
            created_at=now,
        )
        for index, url in enumerate(urls)
    ]
    return MessageDTO(
        id=message_id,
        chat_id=chat_id,
        sender_id=uuid.uuid4(),
        content="body",
        created_at=now,
        attachments=attachments,
    )


class _RecordingRepository:
    """Minimal fake ChatRepository recording every call and its arguments."""

    def __init__(
        self,
        pages: list[tuple[list[MessageDTO], bool, str | None]] | None = None,
    ) -> None:
        self._pages = list(pages or [])
        self.events: list[tuple[str, Any]] = []
        self.get_messages_calls: list[
            tuple[uuid.UUID, str | None, int, uuid.UUID | None, bool]
        ] = []
        self.added_events: list[StoredEvent] = []

    async def get_messages(
        self,
        chat_id: uuid.UUID,
        cursor: str | None,
        limit: int,
        *,
        user_id: uuid.UUID | None = None,
        for_update: bool = False,
    ) -> tuple[list[MessageDTO], bool, str | None]:
        call = (chat_id, cursor, limit, user_id, for_update)
        self.get_messages_calls.append(call)
        self.events.append(("get_messages", call))
        if not self._pages:
            raise AssertionError("Unexpected extra get_messages call")
        return self._pages.pop(0)

    def add(self, obj: StoredEvent) -> None:
        self.added_events.append(obj)
        self.events.append(
            (
                "add",
                (
                    obj.event_type,
                    obj.aggregate_type,
                    obj.aggregate_id,
                    obj.payload,
                ),
            )
        )

    async def delete_message_notifications(
        self, chat_id: uuid.UUID, message_ids: list[uuid.UUID]
    ) -> int:
        self.events.append(("delete_message_notifications", (chat_id, message_ids)))
        return len(message_ids)

    async def delete_chat(self, chat_id: uuid.UUID) -> None:
        self.events.append(("delete_chat", chat_id))


def _file_url(chat_id: uuid.UUID) -> str:
    return f"https://files.test/chat/{chat_id.hex}/history.txt"


async def _erased_user(user_factory: Any) -> User:
    user: User = await user_factory(
        is_active=False, hashed_password=ANONYMIZED_USER_CREDENTIAL
    )
    return user


async def _group_with_file(
    db_session: AsyncSession, *members: User, author: User | None = None
) -> uuid.UUID:
    chat = Chat(chat_type="group", name="study group")
    db_session.add(chat)
    await db_session.flush()
    if members:
        await db_session.execute(
            chat_participants.insert(),
            [{"chat_id": chat.id, "user_id": member.id} for member in members],
        )
    writer = author or (members[0] if members else None)
    if writer is not None:
        message = Message(chat_id=chat.id, sender_id=writer.id, content="history")
        db_session.add(message)
        await db_session.flush()
        db_session.add(
            Attachment(
                message_id=message.id,
                url=_file_url(chat.id),
                file_type="file",
                filename="history.txt",
                size=7,
            )
        )
    await db_session.commit()
    return chat.id


async def _remaining_counts(
    db_session: AsyncSession, chat_id: uuid.UUID
) -> tuple[int, int, int, int]:
    counts: list[int] = []
    for table, condition in (
        (Chat, Chat.id == chat_id),
        (chat_participants, chat_participants.c.chat_id == chat_id),
        (Message, Message.chat_id == chat_id),
        (Attachment, Attachment.url == _file_url(chat_id)),
    ):
        value = await db_session.scalar(
            select(func.count()).select_from(table).where(condition)
        )
        counts.append(int(value or 0))
    return (counts[0], counts[1], counts[2], counts[3])


async def _cleanup_event_count(db_session: AsyncSession, chat_id: uuid.UUID) -> int:
    value = await db_session.scalar(
        select(func.count())
        .select_from(StoredEvent)
        .where(
            StoredEvent.aggregate_id == str(chat_id),
            StoredEvent.event_type == AttachmentCleanupRequested.EVENT_TYPE,
        )
    )
    return int(value or 0)


@pytest.mark.asyncio
async def test_message_pages_requests_exact_page_size_and_follows_cursors() -> None:
    chat_id = uuid.uuid4()
    user_id = uuid.uuid4()
    page_one = [_make_message(chat_id)]
    page_two = [_make_message(chat_id)]
    page_three = [_make_message(chat_id)]
    repo = _RecordingRepository(
        [
            (page_one, True, "cursor-1"),
            (page_two, True, "cursor-2"),
            (page_three, False, "unused-cursor"),
        ]
    )

    collected = [
        page
        async for page in message_pages(cast(ChatRepository, repo), chat_id, user_id)
    ]

    assert collected == [page_one, page_two, page_three]
    assert repo.get_messages_calls == [
        (chat_id, None, 512, user_id, True),
        (chat_id, "cursor-1", 512, user_id, True),
        (chat_id, "cursor-2", 512, user_id, True),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("pages", "expected_count", "expected_cursors"),
    [
        ([([], False, None)], 0, [None]),
        ("trailing_empty", 1, [None, "cursor-1"]),
    ],
)
async def test_message_pages_stops_without_yielding_empty_page(
    pages: Any,
    expected_count: int,
    expected_cursors: list[str | None],
) -> None:
    chat_id = uuid.uuid4()
    user_id = uuid.uuid4()
    first_page = [_make_message(chat_id)]
    configured_pages = (
        [(first_page, True, "cursor-1"), ([], False, None)]
        if pages == "trailing_empty"
        else pages
    )
    repo = _RecordingRepository(configured_pages)

    collected = [
        page
        async for page in message_pages(cast(ChatRepository, repo), chat_id, user_id)
    ]

    expected_pages = [first_page] if expected_count == 1 else []
    assert collected == expected_pages
    assert [call[1] for call in repo.get_messages_calls] == expected_cursors
    assert all(call[2] == 512 and call[4] is True for call in repo.get_messages_calls)


@pytest.mark.asyncio
@pytest.mark.parametrize("after_first_page", [False, True])
async def test_message_pages_rejects_empty_page_with_has_more(
    after_first_page: bool,
) -> None:
    chat_id = uuid.uuid4()
    user_id = uuid.uuid4()
    first_page = [_make_message(chat_id)]
    pages = (
        [(first_page, True, "cursor-1"), ([], True, "cursor-2")]
        if after_first_page
        else [([], True, "cursor-1")]
    )
    repo = _RecordingRepository(pages)
    collected: list[list[MessageDTO]] = []

    with pytest.raises(
        RuntimeError, match=r"^chat maintenance page returned no cursor rows$"
    ):
        async for page in message_pages(cast(ChatRepository, repo), chat_id, user_id):
            collected.append(page)

    assert collected == ([first_page] if after_first_page else [])


@pytest.mark.asyncio
async def test_message_pages_returns_without_requiring_cursor_on_final_page() -> None:
    chat_id = uuid.uuid4()
    user_id = uuid.uuid4()
    only_page = [_make_message(chat_id)]
    repo = _RecordingRepository([(only_page, False, None)])

    collected = [
        page
        async for page in message_pages(cast(ChatRepository, repo), chat_id, user_id)
    ]

    assert collected == [only_page]
    assert repo.get_messages_calls == [(chat_id, None, 512, user_id, True)]


@pytest.mark.asyncio
async def test_message_pages_rejects_missing_next_cursor() -> None:
    chat_id = uuid.uuid4()
    user_id = uuid.uuid4()
    first_page = [_make_message(chat_id)]
    repo = _RecordingRepository([(first_page, True, None)])
    collected: list[list[MessageDTO]] = []

    with pytest.raises(
        RuntimeError, match=r"^chat maintenance page omitted its next cursor$"
    ):
        async for page in message_pages(cast(ChatRepository, repo), chat_id, user_id):
            collected.append(page)

    assert collected == [first_page]


@pytest.mark.asyncio
async def test_message_pages_passes_empty_string_cursor_when_has_more() -> None:
    chat_id = uuid.uuid4()
    user_id = uuid.uuid4()
    first_page = [_make_message(chat_id)]
    second_page = [_make_message(chat_id)]
    repo = _RecordingRepository([(first_page, True, ""), (second_page, False, None)])

    collected = [
        page
        async for page in message_pages(cast(ChatRepository, repo), chat_id, user_id)
    ]

    assert collected == [first_page, second_page]
    assert [call[1] for call in repo.get_messages_calls] == [None, ""]


def test_page_attachment_urls_filters_empty_and_preserves_order() -> None:
    chat_id = uuid.uuid4()
    assert page_attachment_urls([]) == []
    messages = [
        _make_message(chat_id, []),
        _make_message(chat_id, ["https://files.test/a", "", "https://files.test/b"]),
        _make_message(chat_id, ["https://files.test/a", "https://files.test/c"]),
    ]

    assert page_attachment_urls(messages) == [
        "https://files.test/a",
        "https://files.test/b",
        "https://files.test/a",
        "https://files.test/c",
    ]


@pytest.mark.parametrize(
    ("url_count", "expected_sizes"),
    [
        (0, []),
        (1, [1]),
        (127, [127]),
        (128, [128]),
        (129, [128, 1]),
        (257, [128, 128, 1]),
    ],
)
def test_stage_attachment_cleanup_events_splits_at_batch_boundary(
    url_count: int, expected_sizes: list[int]
) -> None:
    chat_id = uuid.uuid4()
    urls = [f"https://files.test/f{index}" for index in range(url_count)]
    repo = _RecordingRepository()

    stage_attachment_cleanup_events(cast(ChatRepository, repo), chat_id, urls)

    actual_sizes = [
        len(event.payload["attachment_urls"]) for event in repo.added_events
    ]
    assert actual_sizes == expected_sizes
    offset = 0
    for event, size in zip(repo.added_events, expected_sizes, strict=True):
        expected_batch = urls[offset : offset + size]
        offset += size
        assert event.event_type == AttachmentCleanupRequested.EVENT_TYPE
        assert event.aggregate_type == "Chat"
        assert event.aggregate_id == str(chat_id)
        assert event.payload == {
            "chat_id": str(chat_id),
            "attachment_urls": expected_batch,
        }


@pytest.mark.asyncio
async def test_delete_locked_chat_stages_events_notifies_and_flushes_per_page() -> None:
    chat_id = uuid.uuid4()
    reader_id = uuid.uuid4()
    member_one = uuid.uuid4()
    member_two = uuid.uuid4()
    msg_one = _make_message(
        chat_id, ["https://files.test/u1", "", "https://files.test/u2"]
    )
    msg_two = _make_message(chat_id, ["https://files.test/u3"])
    msg_three = _make_message(chat_id, [])
    msg_four = _make_message(
        chat_id, ["https://files.test/u4", "https://files.test/u5"]
    )
    repo = _RecordingRepository(
        [
            ([msg_one, msg_two], True, "cursor-1"),
            ([msg_three], True, "cursor-2"),
            ([msg_four], False, None),
        ]
    )

    async def record_flush() -> None:
        repo.events.append(("flush", ()))

    result = await delete_locked_chat(
        cast(ChatRepository, repo),
        chat_id,
        reader_id=reader_id,
        member_ids=(member_one, member_two),
        flush=record_flush,
    )

    assert result == (4, 5)
    assert repo.events == [
        (
            "add",
            (
                ChatDeleted.EVENT_TYPE,
                "Chat",
                str(chat_id),
                {"chat_id": str(chat_id), "participant_id": str(member_one)},
            ),
        ),
        (
            "add",
            (
                ChatDeleted.EVENT_TYPE,
                "Chat",
                str(chat_id),
                {"chat_id": str(chat_id), "participant_id": str(member_two)},
            ),
        ),
        ("get_messages", (chat_id, None, 512, reader_id, True)),
        ("delete_message_notifications", (chat_id, [msg_one.id, msg_two.id])),
        (
            "add",
            (
                AttachmentCleanupRequested.EVENT_TYPE,
                "Chat",
                str(chat_id),
                {
                    "chat_id": str(chat_id),
                    "attachment_urls": [
                        "https://files.test/u1",
                        "https://files.test/u2",
                        "https://files.test/u3",
                    ],
                },
            ),
        ),
        ("flush", ()),
        ("get_messages", (chat_id, "cursor-1", 512, reader_id, True)),
        ("delete_message_notifications", (chat_id, [msg_three.id])),
        ("flush", ()),
        ("get_messages", (chat_id, "cursor-2", 512, reader_id, True)),
        ("delete_message_notifications", (chat_id, [msg_four.id])),
        (
            "add",
            (
                AttachmentCleanupRequested.EVENT_TYPE,
                "Chat",
                str(chat_id),
                {
                    "chat_id": str(chat_id),
                    "attachment_urls": [
                        "https://files.test/u4",
                        "https://files.test/u5",
                    ],
                },
            ),
        ),
        ("flush", ()),
        ("delete_chat", chat_id),
    ]


@pytest.mark.asyncio
async def test_delete_locked_chat_with_no_messages_deletes_without_flushing() -> None:
    chat_id = uuid.uuid4()
    reader_id = uuid.uuid4()
    repo = _RecordingRepository([([], False, None)])

    async def record_flush() -> None:
        repo.events.append(("flush", ()))

    result = await delete_locked_chat(
        cast(ChatRepository, repo),
        chat_id,
        reader_id=reader_id,
        member_ids=(),
        flush=record_flush,
    )

    assert result == (0, 0)
    assert repo.events == [
        ("get_messages", (chat_id, None, 512, reader_id, True)),
        ("delete_chat", chat_id),
    ]


@pytest.mark.asyncio
async def test_erasure_avoids_account_check_when_alone_and_reads_as_erased_user(
    db_session: AsyncSession, user_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    erased_a = await _erased_user(user_factory)
    erased_b = await _erased_user(user_factory)
    earlier_erased, target_erased = sorted((erased_a, erased_b), key=lambda u: u.id)
    assert earlier_erased.id < target_erased.id
    alone = await _group_with_file(db_session, target_erased)
    with_earlier = await _group_with_file(db_session, target_erased, earlier_erased)

    checked_batches: list[list[uuid.UUID]] = []
    readers: dict[uuid.UUID, uuid.UUID] = {}
    flush_calls = 0

    original_check = ChatRepository.any_account_not_erased
    original_get_messages = ChatRepository.get_messages
    original_flush = db_session.flush

    async def spy_check(repository: ChatRepository, user_ids: Any) -> bool:
        checked_batches.append(list(user_ids))
        return await original_check(repository, user_ids)

    async def spy_get_messages(
        repository: ChatRepository, chat_id: uuid.UUID, *args: Any, **kwargs: Any
    ) -> Any:
        readers[chat_id] = kwargs["user_id"]
        return await original_get_messages(repository, chat_id, *args, **kwargs)

    async def spy_flush(*args: Any, **kwargs: Any) -> None:
        nonlocal flush_calls
        flush_calls += 1
        await original_flush(*args, **kwargs)

    monkeypatch.setattr(ChatRepository, "any_account_not_erased", spy_check)
    monkeypatch.setattr(ChatRepository, "get_messages", spy_get_messages)
    monkeypatch.setattr(db_session, "flush", spy_flush)

    await delete_groups_left_by_erased_account(db_session, target_erased.id)
    await db_session.commit()

    assert checked_batches == [[earlier_erased.id]]
    assert readers == {alone: target_erased.id, with_earlier: target_erased.id}
    assert flush_calls == 2
    assert await _remaining_counts(db_session, alone) == (0, 0, 0, 0)
    assert await _remaining_counts(db_session, with_earlier) == (0, 0, 0, 0)


@pytest.mark.asyncio
async def test_nightly_cleanup_avoids_account_check_for_empty_and_reads_first_erased(
    db_session: AsyncSession, user_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    living = await user_factory()
    erased_a = await _erased_user(user_factory)
    erased_b = await _erased_user(user_factory)
    low_erased, high_erased = sorted((erased_a, erased_b), key=lambda u: u.id)
    assert low_erased.id < high_erased.id
    expected_stand_in = min(living.id, low_erased.id, high_erased.id)
    empty = await _group_with_file(db_session, author=living)
    both_erased = await _group_with_file(db_session, high_erased, low_erased)

    checked_batches: list[list[uuid.UUID]] = []
    readers: dict[uuid.UUID, uuid.UUID] = {}
    flush_calls = 0

    original_check = ChatRepository.any_account_not_erased
    original_get_messages = ChatRepository.get_messages
    original_flush = AsyncSession.flush

    async def spy_check(repository: ChatRepository, user_ids: Any) -> bool:
        checked_batches.append(list(user_ids))
        return await original_check(repository, user_ids)

    async def spy_get_messages(
        repository: ChatRepository, chat_id: uuid.UUID, *args: Any, **kwargs: Any
    ) -> Any:
        readers[chat_id] = kwargs["user_id"]
        return await original_get_messages(repository, chat_id, *args, **kwargs)

    async def spy_flush(session: AsyncSession, *args: Any, **kwargs: Any) -> None:
        nonlocal flush_calls
        flush_calls += 1
        await original_flush(session, *args, **kwargs)

    monkeypatch.setattr(ChatRepository, "any_account_not_erased", spy_check)
    monkeypatch.setattr(ChatRepository, "get_messages", spy_get_messages)
    monkeypatch.setattr(AsyncSession, "flush", spy_flush)

    assert await delete_abandoned_group_chats() == 2

    assert checked_batches == [[low_erased.id, high_erased.id]]
    assert readers == {empty: expected_stand_in, both_erased: low_erased.id}
    assert flush_calls == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("tenant_id", "expected_scope"),
    [
        pytest.param(
            uuid.UUID("00000000-0000-4000-8000-000000000042"),
            ("00000000-0000-4000-8000-000000000042", False),
            id="configured_tenant",
        ),
        pytest.param(None, ("", True), id="no_tenant"),
    ],
)
async def test_nightly_cleanup_sets_and_restores_maintenance_tenant_scope(
    db_session: AsyncSession,
    user_factory: Any,
    monkeypatch: pytest.MonkeyPatch,
    tenant_id: uuid.UUID | None,
    expected_scope: tuple[str, bool],
) -> None:
    living = await user_factory()
    chat_id = await _group_with_file(db_session, author=living)

    seen_scopes: list[tuple[str, bool]] = []
    original_list = ChatRepository.abandoned_group_chat_ids
    original_lock = ChatRepository.lock_membership_snapshot

    async def spy_list(repository: ChatRepository) -> list[uuid.UUID]:
        seen_scopes.append((get_current_tenant(), get_bypass_rls()))
        return await original_list(repository)

    async def spy_lock(repository: ChatRepository, target_chat_id: uuid.UUID) -> Any:
        seen_scopes.append((get_current_tenant(), get_bypass_rls()))
        return await original_lock(repository, target_chat_id)

    monkeypatch.setattr(ChatRepository, "abandoned_group_chat_ids", spy_list)
    monkeypatch.setattr(ChatRepository, "lock_membership_snapshot", spy_lock)
    monkeypatch.setattr(settings, "mvp_tenant_id", tenant_id)

    tenant_token = tenant_id_ctx.set("")
    bypass_token = bypass_rls_ctx.set(False)
    try:
        assert await delete_abandoned_group_chats() == 1
        assert (get_current_tenant(), get_bypass_rls()) == ("", False)
    finally:
        tenant_id_ctx.reset(tenant_token)
        bypass_rls_ctx.reset(bypass_token)

    assert seen_scopes == [expected_scope, expected_scope]
    assert await _remaining_counts(db_session, chat_id) == (0, 0, 0, 0)


@pytest.mark.asyncio
async def test_nightly_cleanup_reraises_non_sqlalchemy_error_without_logging(
    db_session: AsyncSession, user_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    living = await user_factory()
    chat_id = await _group_with_file(db_session, author=living)

    async def fail_unexpectedly(
        repository: ChatRepository, target_chat_id: uuid.UUID
    ) -> None:
        raise RuntimeError("unexpected failure")

    monkeypatch.setattr(ChatRepository, "delete_chat", fail_unexpectedly)

    with structlog.testing.capture_logs() as logs:
        with pytest.raises(RuntimeError, match=r"^unexpected failure$"):
            await delete_abandoned_group_chats()

    assert [entry for entry in logs if entry["event"] == _CLEANUP_FAILED] == []
    assert await _remaining_counts(db_session, chat_id) == (1, 0, 1, 1)


@pytest.mark.asyncio
async def test_nightly_cleanup_logs_traceback_and_keeps_count_after_mid_run_error(
    db_session: AsyncSession, user_factory: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    living = await user_factory()
    first_id, refused_id, third_id = sorted(
        [
            await _group_with_file(db_session, author=living),
            await _group_with_file(db_session, author=living),
            await _group_with_file(db_session, author=living),
        ]
    )
    original_delete_chat = ChatRepository.delete_chat

    async def refuse_middle(
        repository: ChatRepository, target_chat_id: uuid.UUID
    ) -> None:
        if target_chat_id == refused_id:
            await repository.db.execute(text("SELECT id FROM no_such_table"))
        await original_delete_chat(repository, target_chat_id)

    monkeypatch.setattr(ChatRepository, "delete_chat", refuse_middle)

    with structlog.testing.capture_logs() as logs:
        assert await delete_abandoned_group_chats() == 2

    assert await _remaining_counts(db_session, first_id) == (0, 0, 0, 0)
    assert await _remaining_counts(db_session, refused_id) == (1, 0, 1, 1)
    assert await _cleanup_event_count(db_session, refused_id) == 0
    assert await _remaining_counts(db_session, third_id) == (0, 0, 0, 0)
    relevant_logs = [
        (
            entry["log_level"],
            entry["event"],
            entry.get("positional_args", ()),
            entry.get("exc_info"),
        )
        for entry in logs
        if entry["event"] in (_CLEANUP_FAILED, _CLEANUP_REMOVED)
    ]
    assert relevant_logs == [
        ("error", _CLEANUP_FAILED, (), True),
        ("info", _CLEANUP_REMOVED, (2,), None),
    ]
