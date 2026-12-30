"""create_message binds the sender's RLS identity before the INSERT.

The messages_participant_isolation policy also checks INSERT on PostgreSQL, so a
plain send (no Idempotency-Key) must bind app.current_user_id in the same
transaction before the flush. The real-role proof lives in
tests/integration/test_chat_send_nosuperuser_rls_postgres.py.
"""

from __future__ import annotations

import uuid
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import app.repositories.chat_repository as chat_module
from app.models.chat import Message
from app.repositories.chat_repository import ChatRepository

CHAT_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df79")
SENDER_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df7a")


class _FakeMessageDTO:
    @classmethod
    def model_validate(cls, value: object) -> tuple[str, object]:
        return ("message-dto", value)


def _repo(dialect: str) -> tuple[ChatRepository, MagicMock, list[str]]:
    """Return a repository whose session records the order of database calls."""
    order: list[str] = []
    db = MagicMock()

    async def execute(statement: object, parameters: object = None) -> MagicMock:
        order.append("execute")
        return MagicMock()

    async def flush() -> None:
        order.append("flush")

    db.execute = AsyncMock(side_effect=execute)
    db.flush = AsyncMock(side_effect=flush)
    db.add = MagicMock(side_effect=lambda _instance: order.append("add"))
    db.in_transaction.return_value = True
    db.get_bind.return_value.dialect.name = dialect
    return ChatRepository(db), db, order


async def test_create_message_binds_sender_before_insert_on_postgresql() -> None:
    repo, db, order = _repo("postgresql")
    message = Message(chat_id=CHAT_ID, sender_id=SENDER_ID, content="hello")

    with patch.object(chat_module, "MessageDTO", _FakeMessageDTO):
        await repo.create_message(message)

    assert order == ["execute", "add", "flush"]
    db.add.assert_called_once_with(message)
    statement, parameters = db.execute.await_args.args
    assert "set_config('app.current_user_id'" in str(statement)
    assert parameters == {"uid": str(SENDER_ID)}


async def test_create_message_skips_identity_binding_off_postgresql() -> None:
    repo, db, order = _repo("sqlite")
    message = Message(chat_id=CHAT_ID, sender_id=SENDER_ID, content="hello")

    with patch.object(chat_module, "MessageDTO", _FakeMessageDTO):
        await repo.create_message(message)

    db.execute.assert_not_awaited()
    assert order == ["add", "flush"]


async def test_create_message_rejects_missing_sender_on_postgresql() -> None:
    repo, db, order = _repo("postgresql")
    message = Message(chat_id=CHAT_ID, sender_id=None, content="hello")

    with pytest.raises(
        ValueError, match=r"^user_id is required for PostgreSQL message access$"
    ):
        await repo.create_message(message)

    assert order == []
    db.execute.assert_not_awaited()
    db.add.assert_not_called()
    db.flush.assert_not_awaited()


async def test_delete_message_attachments_binds_rls_user_on_postgresql() -> None:
    repo, db, order = _repo("postgresql")
    delete_result = MagicMock()
    delete_result.scalars.return_value.all.return_value = ["/file.pdf"]
    calls: list[tuple[str, object]] = []

    async def execute(statement: object, parameters: object = None) -> MagicMock:
        calls.append((str(statement), parameters))
        order.append("execute")
        return delete_result

    db.execute = AsyncMock(side_effect=execute)
    message_id = uuid.uuid4()

    urls = await repo.delete_message_attachments(
        message_id, chat_id=CHAT_ID, user_id=SENDER_ID
    )

    assert urls == ["/file.pdf"]
    assert len(calls) == 2
    assert "set_config('app.current_user_id'" in calls[0][0]
    assert calls[0][1] == {"uid": str(SENDER_ID)}
    assert "DELETE FROM attachments" in calls[1][0]


async def test_delete_message_attachments_requires_user_id_on_postgresql() -> None:
    repo, db, _ = _repo("postgresql")
    with pytest.raises(
        ValueError, match=r"^user_id is required for PostgreSQL message access$"
    ):
        await repo.delete_message_attachments(uuid.uuid4(), chat_id=CHAT_ID)
    db.execute.assert_not_awaited()
