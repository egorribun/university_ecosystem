"""Deleting a chat message removes the bell entries that quote it (PostgreSQL)."""

from __future__ import annotations

import json
import os
import uuid
from collections.abc import Awaitable, Callable
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import text
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession

import app.services.chat.notification_service as chat_notifications
from app.core import database
from app.core.chat_notification_keys import chat_message_dedupe_key
from app.core.tenant import (
    bypass_rls_ctx,
    set_bypass_rls,
    set_current_tenant,
    tenant_id_ctx,
)
from app.models import Chat, Notification, User
from app.models.tenant import Tenant
from app.repositories.chat_repository import ChatRepository
from app.repositories.unit_of_work import uow_from_session
from app.services.chat.attachment_service import ChatAttachmentService
from app.services.chat.command_service import ChatMaintenanceService

_RUN = os.getenv("RUN_INTEGRATION_TESTS") == "1"
_HISTORY = 1_100

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        not _RUN,
        reason="Set RUN_INTEGRATION_TESTS=1 to run owned PostgreSQL regressions",
    ),
]


def _require_postgres() -> None:
    if database.engine.dialect.name != "postgresql":
        pytest.fail("Notification keys and tenant scope require PostgreSQL")


async def _tenants(db_session: AsyncSession) -> tuple[uuid.UUID, uuid.UUID]:
    first, second = uuid.uuid4(), uuid.uuid4()
    db_session.add_all(
        [
            Tenant(id=tenant, name="Fixture", slug=f"notif-{tenant.hex}")
            for tenant in (first, second)
        ]
    )
    await db_session.commit()
    return first, second


async def _seed_chat(
    db_session: AsyncSession, members: list[User], message_ids: list[uuid.UUID]
) -> uuid.UUID:
    chat = Chat()
    chat.participants.extend(members)
    db_session.add(chat)
    await db_session.flush()
    chat_id = chat.id
    sender_id = members[0].id
    await ChatRepository(db_session).set_message_rls_user(sender_id)
    for message_id in message_ids:
        await db_session.execute(
            text(
                "INSERT INTO messages (id, chat_id, sender_id, content, created_at, "
                "read_status) VALUES (:id, :chat_id, :sender_id, 'quoted text', "
                "now(), false)"
            ),
            {"id": message_id, "chat_id": chat_id, "sender_id": sender_id},
        )
    await db_session.commit()
    return chat_id


async def _announce(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    message_id: uuid.UUID,
    sender: User,
    recipients: list[User],
    replied: Any = None,
) -> None:
    """Write the entries with the real producer, so writer and deleter must agree."""
    sender_dto = SimpleNamespace(
        id=sender.id, profile=SimpleNamespace(full_name="Author")
    )
    members = [sender_dto, *(SimpleNamespace(id=user.id) for user in recipients)]
    message = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        sender_id=sender.id,
        content="quoted text",
        attachments=[],
    )
    with (
        patch.object(
            chat_notifications, "build_presence_map", new=AsyncMock(return_value={})
        ),
        patch.object(chat_notifications, "serialize_message", return_value={}),
        patch.object(
            chat_notifications.ws_manager, "broadcast_to_chat", new=AsyncMock()
        ),
    ):
        await chat_notifications.ChatNotificationService(db_session).notify_new_message(
            message, members, sender_dto, replied=replied
        )
    await db_session.commit()


async def _entries(db_session: AsyncSession) -> set[tuple[Any, ...]]:
    rows = await db_session.execute(
        text("SELECT user_id, type, dedupe_key, tenant_id FROM notifications")
    )
    return {tuple(row) for row in rows}


async def test_soft_delete_removes_every_recipient_entry_of_this_tenant_only(
    db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    _require_postgres()
    tenant_a, tenant_b = await _tenants(db_session)
    tenant_token = set_current_tenant(tenant_a)
    bypass_token = set_bypass_rls(False)
    try:
        author = await user_factory()
        bob = await user_factory()
        carol = await user_factory()
        first_id, second_id = uuid.uuid4(), uuid.uuid4()
        chat_id = await _seed_chat(
            db_session, [author, bob, carol], [first_id, second_id]
        )
        bob_id, carol_id = bob.id, carol.id

        await _announce(db_session, chat_id, first_id, author, [bob, carol])
        # The second message replies to bob, so bob is told by a chat.reply entry.
        await _announce(
            db_session,
            chat_id,
            second_id,
            author,
            [bob, carol],
            replied=SimpleNamespace(id=uuid.uuid4(), sender_id=bob_id),
        )
        # Controls: a chat link and key shape on an entry that is not a chat entry,
        # and the same key and link in another tenant.
        db_session.add(
            Notification(
                user_id=bob_id,
                title="Reminder",
                type="event.reminder",
                url=f"/messenger/{chat_id}",
                dedupe_key=chat_message_dedupe_key(first_id),
                _allow_system_managed_assignment=True,
            )
        )
        await db_session.commit()
        set_current_tenant(tenant_b)
        stranger = await user_factory()
        db_session.add(
            Notification(
                user_id=stranger.id,
                title="Author",
                type="chat.message",
                url=f"/messenger/{chat_id}",
                dedupe_key=chat_message_dedupe_key(first_id),
                _allow_system_managed_assignment=True,
            )
        )
        await db_session.commit()
        stranger_id = stranger.id
        set_current_tenant(tenant_a)
        before = await _entries(db_session)
        assert len(before) == 6

        await db_session.refresh(author)
        service = ChatMaintenanceService(
            uow_from_session(db_session), ChatAttachmentService()
        )
        await service.soft_delete_message(chat_id, first_id, author, "en")

        first_key = chat_message_dedupe_key(first_id)
        assert await _entries(db_session) == before - {
            (bob_id, "chat.message", first_key, tenant_a),
            (carol_id, "chat.message", first_key, tenant_a),
        }
        assert (stranger_id, "chat.message", first_key, tenant_b) in await _entries(
            db_session
        )
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)


async def _bulk_entries(
    db_session: AsyncSession,
    chat_id: uuid.UUID,
    recipient_id: uuid.UUID,
    kind: str = "chat.message",
) -> None:
    """One entry per message of ``chat_id``, keyed like the producer keys them."""
    await db_session.execute(
        text(
            "INSERT INTO notifications (id, user_id, title, type, url, dedupe_key, "
            "read, created_at) "
            "SELECT gen_random_uuid(), :user_id, 'Author', :kind, :url, "
            "'chat-message:' || id, false, now() FROM messages "
            "WHERE chat_id = :chat_id"
        ),
        {
            "user_id": recipient_id,
            "kind": kind,
            "url": f"/messenger/{chat_id}",
            "chat_id": chat_id,
        },
    )
    await db_session.commit()


@pytest.mark.parametrize("operation", ["clear_history", "delete_chat"])
async def test_moderator_clear_and_delete_remove_the_chats_entries_only(
    operation: str,
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _require_postgres()
    tenant_a, _ = await _tenants(db_session)
    tenant_token = set_current_tenant(tenant_a)
    bypass_token = set_bypass_rls(False)
    try:
        admin = await user_factory(role="admin")
        peer = await user_factory()
        history = [uuid.uuid4() for _ in range(_HISTORY)]
        chat_id = await _seed_chat(db_session, [admin, peer], history)
        elsewhere_id = await _seed_chat(db_session, [admin, peer], [uuid.uuid4()])
        peer_id = peer.id
        # Two recipients per message, across several maintenance pages.
        await _bulk_entries(db_session, chat_id, peer_id)
        await _bulk_entries(db_session, chat_id, admin.id, kind="chat.reply")
        await _bulk_entries(db_session, elsewhere_id, peer_id)
        # A different kind of entry that links to this chat and shares a key.
        await _bulk_entries(db_session, chat_id, peer_id, kind="event.reminder")
        for target in (
            "app.services.chat.command_service.invalidate_chat_participants_cache",
            "app.services.chat.command_service.invalidate_presence_audience_cache",
            "app.services.ws_hub_client.invalidate_ws_hub_cache",
        ):
            monkeypatch.setattr(target, AsyncMock())
        await db_session.refresh(admin)

        service = ChatMaintenanceService(
            uow_from_session(db_session), ChatAttachmentService()
        )
        await getattr(service, operation)(chat_id, admin, "en")

        remaining = {
            (kind, url)
            for kind, url in (
                await db_session.execute(text("SELECT type, url FROM notifications"))
            ).all()
        }
        assert remaining == {
            ("chat.message", f"/messenger/{elsewhere_id}"),
            ("event.reminder", f"/messenger/{chat_id}"),
        }
        kept = await db_session.scalar(
            text("SELECT count(*) FROM notifications WHERE type = 'event.reminder'")
        )
        assert kept == _HISTORY
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)


async def test_message_notification_delete_is_an_indexed_exact_match(
    db_session: AsyncSession, user_factory: Callable[..., Awaitable[User]]
) -> None:
    """The planner may not read the notifications table to find a message's rows."""
    _require_postgres()
    tenant_a, _ = await _tenants(db_session)
    tenant_token = set_current_tenant(tenant_a)
    bypass_token = set_bypass_rls(False)
    try:
        author = await user_factory()
        peer = await user_factory()
        history = [uuid.uuid4() for _ in range(20_000)]
        chat_id = await _seed_chat(db_session, [author, peer], history)
        await _bulk_entries(db_session, chat_id, peer.id)
        await db_session.execute(text("ANALYZE notifications"))
        # Statistics roll back with their transaction; the plan needs them kept.
        await db_session.commit()
        populated = {
            name
            for (name,) in await db_session.execute(
                text("SELECT DISTINCT tableoid::regclass::text FROM notifications")
            )
        }
        assert populated

        recorded: list[Any] = []
        original = db_session.execute

        async def record(statement: Any, *args: Any, **kwargs: Any) -> Any:
            recorded.append(statement)
            return await original(statement, *args, **kwargs)

        with patch.object(db_session, "execute", record):
            await ChatRepository(db_session).delete_message_notifications(
                chat_id, history[:3]
            )
        await db_session.rollback()

        (statement,) = recorded
        sql = str(
            statement.compile(
                dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
            )
        )
        plan = (
            await db_session.execute(text(f"EXPLAIN (FORMAT JSON) {sql}"))
        ).scalar_one()
        nodes: list[dict[str, Any]] = []

        def walk(node: dict[str, Any]) -> None:
            nodes.append(node)
            for child in node.get("Plans", []):
                walk(child)

        walk((json.loads(plan) if isinstance(plan, str) else plan)[0]["Plan"])
        scans = {
            node["Relation Name"]: node["Node Type"]
            for node in nodes
            if "Scan" in node["Node Type"] and "Relation Name" in node
        }
        # A partition that holds rows is never read through; an empty one costs
        # nothing to scan, whatever the planner picks for it.
        assert populated <= scans.keys(), scans
        assert all(scans[partition] != "Seq Scan" for partition in populated), scans
        index_names = {node["Index Name"] for node in nodes if "Index Name" in node}
        assert any(name.endswith("_dedupe_key_idx") for name in index_names), nodes
    finally:
        bypass_rls_ctx.reset(bypass_token)
        tenant_id_ctx.reset(tenant_token)
