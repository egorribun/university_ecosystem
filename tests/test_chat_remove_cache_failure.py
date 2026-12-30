"""A committed removal owns durable cache-repair intent."""

from __future__ import annotations

import uuid
from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException
from nats.errors import (
    BadSubjectError,
    ConnectionClosedError,
    ConnectionDrainingError,
    ConnectionReconnectingError,
    NoRespondersError,
    NoServersError,
    StaleConnectionError,
)
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.events import ChatParticipantRemoved
from app.models.domain_events import StoredEvent
from app.models.users import User
from app.repositories.chat_repository import ChatRepository
from app.repositories.unit_of_work import uow_from_session
from app.services.chat.attachment_service import ChatAttachmentService
from app.services.chat.command_service import ChatMaintenanceService


async def _stored_events(db_session: AsyncSession) -> list[StoredEvent]:
    return list(
        (
            await db_session.scalars(
                select(StoredEvent).where(
                    StoredEvent.event_type == ChatParticipantRemoved.EVENT_TYPE
                )
            )
        ).all()
    )


@pytest.mark.asyncio
async def test_failed_commit_rolls_back_membership_and_all_events(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)
    chat = await repo.create_group(owner, "rollback", [member])
    await db_session.commit()
    chat_id, owner_id, member_id = chat.id, owner.id, member.id
    uow = uow_from_session(db_session)
    monkeypatch.setattr(
        uow, "commit", AsyncMock(side_effect=RuntimeError("owned commit failure"))
    )
    hub = AsyncMock()
    monkeypatch.setattr("app.services.ws_hub_client.invalidate_ws_hub_cache", hub)
    service = ChatMaintenanceService(uow, ChatAttachmentService())

    with pytest.raises(RuntimeError, match="owned commit failure"):
        await service.remove_participant(chat_id, owner, member_id, "en")

    assert await repo.check_participant(chat_id, owner_id)
    assert await repo.check_participant(chat_id, member_id)
    assert await _stored_events(db_session) == []
    hub.assert_not_awaited()


@pytest.mark.asyncio
async def test_lost_commit_ack_preserves_removal_and_original_durable_events(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)
    chat = await repo.create_group(owner, "lost-ack", [member])
    await db_session.commit()
    chat_id, member_id = chat.id, member.id
    hub = AsyncMock()
    monkeypatch.setattr("app.services.ws_hub_client.invalidate_ws_hub_cache", hub)
    uow = uow_from_session(db_session)
    original_commit = uow.commit

    async def commit_then_fail() -> None:
        await original_commit()
        raise ConnectionError("owned lost commit acknowledgement")

    monkeypatch.setattr(uow, "commit", commit_then_fail)
    service = ChatMaintenanceService(uow, ChatAttachmentService())
    with pytest.raises(ConnectionError, match="owned lost commit acknowledgement"):
        await service.remove_participant(chat_id, owner, member_id, "en")
    assert not await repo.check_participant(chat_id, member_id)
    events = await _stored_events(db_session)
    assert {row.event_type for row in events} == {ChatParticipantRemoved.EVENT_TYPE}
    hub.assert_not_awaited()

    await db_session.refresh(owner)
    monkeypatch.setattr(uow, "commit", original_commit)
    await service.remove_participant(chat_id, owner, member_id, "en")
    assert {row.id for row in await _stored_events(db_session)} == {
        row.id for row in events
    }
    hub.assert_not_awaited()


@pytest.mark.asyncio
async def test_self_leave_retry_does_not_authorize_a_former_member(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)
    chat = await repo.create_group(owner, "self-leave", [member])
    await db_session.commit()
    member_id, chat_id = member.id, chat.id
    monkeypatch.setattr(
        "app.services.ws_hub_client.invalidate_ws_hub_cache", AsyncMock()
    )
    service = ChatMaintenanceService(
        uow_from_session(db_session), ChatAttachmentService()
    )

    await service.remove_participant(chat_id, member, member_id, "en")
    before = {row.id for row in await _stored_events(db_session)}
    with pytest.raises(HTTPException) as denied:
        await service.remove_participant(chat_id, member, member_id, "en")
    assert denied.value.status_code == 403
    assert {row.id for row in await _stored_events(db_session)} == before


@pytest.mark.asyncio
async def test_unavailable_jetstream_does_not_turn_committed_removal_into_failure(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)
    chat = await repo.create_group(owner, "hub-outage", [member])
    await db_session.commit()
    hub = AsyncMock(side_effect=RuntimeError("NATS JetStream not available"))
    monkeypatch.setattr("app.services.ws_hub_client.invalidate_ws_hub_cache", hub)
    service = ChatMaintenanceService(
        uow_from_session(db_session), ChatAttachmentService()
    )

    await service.remove_participant(chat.id, owner, member.id, "en")

    assert not await repo.check_participant(chat.id, member.id)
    assert len(await _stored_events(db_session)) == 1
    hub.assert_awaited_once()


@pytest.mark.asyncio
async def test_unexpected_hub_runtime_error_still_propagates_after_commit(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)
    chat = await repo.create_group(owner, "hub-unexpected", [member])
    await db_session.commit()
    hub = AsyncMock(side_effect=RuntimeError("unexpected bug"))
    monkeypatch.setattr("app.services.ws_hub_client.invalidate_ws_hub_cache", hub)
    service = ChatMaintenanceService(
        uow_from_session(db_session), ChatAttachmentService()
    )

    with pytest.raises(RuntimeError, match="unexpected bug"):
        await service.remove_participant(chat.id, owner, member.id, "en")
    assert not await repo.check_participant(chat.id, member.id)
    assert len(await _stored_events(db_session)) == 1


@pytest.mark.asyncio
async def test_missing_chat_has_no_locked_membership_snapshot(
    db_session: AsyncSession,
) -> None:
    assert (
        await ChatRepository(db_session).lock_membership_snapshot(uuid.uuid4()) is None
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["add", "remove"])
async def test_membership_rollback_failure_preserves_original_error(
    operation: str,
) -> None:
    failure = RuntimeError("owned original transaction failure")
    uow = MagicMock()
    uow.chats.lock_membership_snapshot = AsyncMock(side_effect=failure)
    uow.rollback = AsyncMock(side_effect=RuntimeError("owned rollback failure"))
    uow.commit = AsyncMock()
    user = SimpleNamespace(id=uuid.uuid4())
    service = ChatMaintenanceService(uow, ChatAttachmentService())

    with pytest.raises(RuntimeError) as caught:
        await getattr(service, f"{operation}_participant")(
            uuid.uuid4(), user, uuid.uuid4(), "en"
        )
    assert caught.value is failure
    uow.rollback.assert_awaited_once()
    uow.commit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure_type",
    [
        ConnectionClosedError,
        ConnectionDrainingError,
        ConnectionReconnectingError,
        NoRespondersError,
        NoServersError,
        StaleConnectionError,
    ],
)
async def test_nats_transport_failure_does_not_hide_committed_removal(
    failure_type: type[Exception],
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)
    chat = await repo.create_group(owner, "nats-fault", [member])
    await db_session.commit()
    hub = AsyncMock(side_effect=failure_type())
    monkeypatch.setattr("app.services.ws_hub_client.invalidate_ws_hub_cache", hub)
    service = ChatMaintenanceService(
        uow_from_session(db_session), ChatAttachmentService()
    )

    await service.remove_participant(chat.id, owner, member.id, "en")

    assert not await repo.check_participant(chat.id, member.id)
    assert len(await _stored_events(db_session)) == 1
    hub.assert_awaited_once()


@pytest.mark.asyncio
async def test_nats_bad_subject_error_is_not_hidden(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    owner, member = await user_factory(), await user_factory()
    repo = ChatRepository(db_session)
    chat = await repo.create_group(owner, "nats-invalid", [member])
    await db_session.commit()
    monkeypatch.setattr(
        "app.services.ws_hub_client.invalidate_ws_hub_cache",
        AsyncMock(side_effect=BadSubjectError()),
    )
    service = ChatMaintenanceService(
        uow_from_session(db_session), ChatAttachmentService()
    )

    with pytest.raises(BadSubjectError):
        await service.remove_participant(chat.id, owner, member.id, "en")
    assert not await repo.check_participant(chat.id, member.id)
    assert len(await _stored_events(db_session)) == 1
