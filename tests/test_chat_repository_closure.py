"""Focused branch-closure tests for ChatRepository."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import app.repositories.chat_repository as chat_module
from app.models import User
from app.repositories.chat_repository import ChatRepository
from app.schemas.dtos.chat import ChatDTO, ChatParticipantDTO, MessageDTO

CHAT_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df79")
USER_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df7a")
OTHER_ID = uuid.UUID("019c1468-f495-7980-9ad0-d8f31705df7b")
NOW = datetime(2026, 7, 23, 9, 0, tzinfo=UTC)


class _FakeMessageDTO:
    @classmethod
    def model_validate(cls, value: object) -> tuple[str, object]:
        return ("message-dto", value)


def _result(
    *,
    rows: list[object] | None = None,
    scalar: object = None,
    scalar_one: object = 0,
    scalar_one_or_none: object = None,
    rowcount: int | None = 0,
) -> MagicMock:
    result = MagicMock()
    result.all.return_value = rows or []
    result.scalar.return_value = scalar
    result.scalar_one.return_value = scalar_one
    result.scalar_one_or_none.return_value = scalar_one_or_none
    result.rowcount = rowcount
    result.scalars.return_value.all.return_value = rows or []
    result.scalars.return_value.first.return_value = scalar_one_or_none
    return result


def _repo() -> tuple[ChatRepository, MagicMock]:
    db = MagicMock()
    db.execute = AsyncMock()
    db.get = AsyncMock()
    db.flush = AsyncMock()
    db.in_transaction.return_value = True
    return ChatRepository(db), db


async def test_properties_rls_and_get_by_id_variants() -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "postgresql"
    assert repo.model is chat_module.Chat
    assert repo.dto_class is chat_module.ChatDTO

    await repo._set_rls_user(USER_ID)
    db.execute.assert_awaited_once()
    db.in_transaction.return_value = False
    with pytest.raises(AssertionError, match="active transaction"):
        await repo._set_rls_user(USER_ID)

    row = SimpleNamespace(id=CHAT_ID)
    repo._to_dto = MagicMock(return_value="chat-dto")  # type: ignore[method-assign]
    db.get.return_value = row
    db.in_transaction.return_value = True
    assert await repo.get_by_id(CHAT_ID) == "chat-dto"
    assert (
        await repo.get_by_id(CHAT_ID, load_messages=True, user_id=USER_ID) == "chat-dto"
    )
    db.get.return_value = None
    assert await repo.get_by_id(CHAT_ID) is None


async def test_public_message_rls_setter_starts_postgres_transaction() -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "postgresql"
    db.in_transaction.return_value = False

    async def begin_transaction() -> None:
        db.in_transaction.return_value = True

    db.begin = AsyncMock(side_effect=begin_transaction)

    await repo.set_message_rls_user(USER_ID)

    db.begin.assert_awaited_once()
    db.execute.assert_awaited_once()
    statement, parameters = db.execute.await_args.args
    assert "set_config('app.current_user_id'" in str(statement)
    assert parameters == {"uid": str(USER_ID)}


async def test_get_by_id_refreshes_identity_map_for_authorized_message_load() -> None:
    repo, db = _repo()
    row = SimpleNamespace(id=CHAT_ID)
    repo._to_dto = MagicMock(return_value="chat-dto")  # type: ignore[method-assign]
    db.get.return_value = row

    assert (
        await repo.get_by_id(CHAT_ID, load_messages=True, user_id=USER_ID) == "chat-dto"
    )

    db.get.assert_awaited_once()
    assert db.get.await_args.kwargs["populate_existing"] is True


async def test_get_chats_for_user_covers_cursor_pagination_and_empty_result() -> None:
    repo, db = _repo()
    repo._to_dto = MagicMock(  # type: ignore[method-assign]
        side_effect=lambda value: ChatDTO(
            id=value.id, created_at=NOW, updated_at=value.updated_at
        )
    )
    chat_a = SimpleNamespace(id=CHAT_ID, updated_at=NOW)
    chat_b = SimpleNamespace(id=OTHER_ID, updated_at=NOW)
    projected_last_message_at = datetime(2026, 7, 22, 9, 0, tzinfo=UTC)
    db.execute.return_value = _result(
        rows=[
            (chat_a, 1, None, None),
            (chat_b, 2, uuid.UUID(int=4), projected_last_message_at),
            (chat_a, 3, uuid.UUID(int=5), NOW),
        ]
    )

    with patch.object(
        chat_module, "encode_datetime_cursor", return_value="next"
    ) as encode:
        items, has_more, next_cursor = await repo.get_chats_for_user(USER_ID, None, 2)

    assert [(chat.id, unread, message_id) for chat, unread, message_id in items] == [
        (CHAT_ID, 1, None),
        (OTHER_ID, 2, uuid.UUID(int=4)),
    ]
    assert has_more is True
    assert next_cursor == "next"
    encode.assert_called_once_with(projected_last_message_at, str(OTHER_ID))
    statement = db.execute.await_args.args[0]
    assert "message_rank = 1" in str(
        statement.compile(compile_kwargs={"literal_binds": True})
    )

    db.execute.return_value = _result(rows=[])
    with patch.object(
        chat_module, "decode_datetime_cursor", return_value=(NOW, str(CHAT_ID))
    ):
        items, has_more, next_cursor = await repo.get_chats_for_user(
            USER_ID, "cursor", 10
        )
    assert items == []
    assert has_more is False
    assert next_cursor is None


async def test_message_and_user_lookup_helpers() -> None:
    repo, db = _repo()
    message_a = MessageDTO(
        id=CHAT_ID, chat_id=CHAT_ID, sender_id=USER_ID, content="A", created_at=NOW
    )
    message_b = MessageDTO(
        id=OTHER_ID, chat_id=CHAT_ID, sender_id=OTHER_ID, content="B", created_at=NOW
    )
    db.execute.side_effect = [
        _result(rows=[message_a, message_b]),
        _result(
            rows=[
                (USER_ID, True, "Alice"),
                (OTHER_ID, False, None),
            ]
        ),
    ]
    assert await repo.get_last_messages([]) == {}
    result = await repo.get_last_messages([CHAT_ID, OTHER_ID])
    assert result == {
        CHAT_ID: message_a.model_copy(
            update={
                "sender": ChatParticipantDTO(
                    id=USER_ID,
                    is_active=True,
                    full_name="Alice",
                )
            }
        ),
        OTHER_ID: message_b.model_copy(
            update={
                "sender": ChatParticipantDTO(
                    id=OTHER_ID,
                    is_active=False,
                    full_name=None,
                )
            }
        ),
    }
    assert message_a.sender is None and message_b.sender is None
    assert result[CHAT_ID].sender.full_name == "Alice"
    assert result[OTHER_ID].sender.is_active is False
    db.execute.side_effect = None

    user_a = SimpleNamespace(id=USER_ID)
    user_b = SimpleNamespace(id=OTHER_ID)
    assert await repo.get_users_by_ids([]) == []
    db.execute.return_value = _result(rows=[user_a, user_b])
    assert await repo.get_users_by_ids([USER_ID, OTHER_ID]) == [user_a, user_b]

    assert await repo.get_user_display_names([]) == {}
    result = _result(rows=[(USER_ID, "Alice"), (OTHER_ID, None)])
    db.execute.return_value = result
    assert await repo.get_user_display_names([USER_ID, OTHER_ID]) == {
        USER_ID: "Alice",
        OTHER_ID: None,
    }


async def test_message_lookup_sets_explicit_rls_identity_before_query() -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "postgresql"
    db.in_transaction.return_value = False
    executed: list[object] = []

    async def record_execute(statement: object, *args: object) -> MagicMock:
        executed.append(statement)
        return _result(scalar_one_or_none=None)

    async def begin_transaction() -> None:
        db.in_transaction.return_value = True

    db.begin = AsyncMock(side_effect=begin_transaction)
    db.execute.side_effect = record_execute

    await repo.get_message_by_id(CHAT_ID, user_id=USER_ID, chat_id=OTHER_ID)

    db.begin.assert_awaited_once()
    assert len(executed) == 2
    assert "set_config('app.current_user_id'" in str(executed[0])
    assert "messages.id =" in str(executed[1])
    assert "messages.chat_id =" in str(executed[1])


async def test_message_lookup_requires_identity_for_postgresql() -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "postgresql"

    with pytest.raises(ValueError, match="user_id is required"):
        await repo.get_message_by_id(CHAT_ID)

    db.execute.assert_not_awaited()


@pytest.mark.parametrize("message_exists", [True, False])
@pytest.mark.parametrize("transaction_active", [True, False])
async def test_message_exists_preserves_postgres_identity_and_result(
    message_exists: bool, transaction_active: bool
) -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "postgresql"
    db.in_transaction.return_value = transaction_active

    async def begin_transaction() -> None:
        db.in_transaction.return_value = True

    db.begin = AsyncMock(side_effect=begin_transaction)
    db.execute.side_effect = [_result(), _result(scalar=message_exists)]

    assert (
        await repo.message_exists_in_chat(OTHER_ID, CHAT_ID, user_id=USER_ID)
        is message_exists
    )

    assert db.execute.await_count == 2
    assert db.execute.await_args_list[0].args[1] == {"uid": str(USER_ID)}
    if transaction_active:
        db.begin.assert_not_awaited()
    else:
        db.begin.assert_awaited_once()


async def test_message_exists_requires_identity_for_postgresql() -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "postgresql"

    with pytest.raises(ValueError):
        await repo.message_exists_in_chat(OTHER_ID, CHAT_ID)

    db.execute.assert_not_awaited()


async def test_get_reactors_sets_rls_identity_and_joins_visible_message() -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "postgresql"
    user = SimpleNamespace(id=OTHER_ID)

    with patch.object(
        repo, "_set_message_rls_user", new_callable=AsyncMock
    ) as set_identity:
        db.execute.return_value = _result(rows=[user])
        assert await repo.get_reactors(CHAT_ID, "👍", user_id=USER_ID) == [user]

    set_identity.assert_awaited_once_with(USER_ID)
    statement = db.execute.await_args.args[0]
    compiled = str(statement.compile())
    assert "JOIN message_reactions" in compiled
    assert "JOIN messages" in compiled
    assert "messages.id = message_reactions.message_id" in compiled
    assert "messages.id =" in compiled


async def test_get_user_display_names_projects_identity_and_profile_columns() -> None:
    repo, db = _repo()
    db.execute.return_value = _result(rows=[(USER_ID, "Alice"), (OTHER_ID, None)])

    assert await repo.get_user_display_names([USER_ID, OTHER_ID]) == {
        USER_ID: "Alice",
        OTHER_ID: None,
    }

    statement = db.execute.await_args.args[0]
    sql = str(statement.compile())
    assert "users.id" in sql
    assert "user_profiles.full_name" in sql
    assert "hashed_password" not in sql
    assert "user_profiles.about" not in sql


async def test_dm_creation_and_participant_mutations() -> None:
    repo, db = _repo()
    repo._to_dto = MagicMock(return_value="chat-dto")  # type: ignore[method-assign]
    user = User(id=USER_ID, email="one@example.com")
    other = User(id=OTHER_ID, email="two@example.com")

    db.execute.return_value = _result(scalar_one_or_none=None)
    assert await repo.find_existing_dm(USER_ID, OTHER_ID) is None
    db.execute.return_value = _result(scalar_one_or_none=SimpleNamespace(id=CHAT_ID))
    assert await repo.find_existing_dm(USER_ID, OTHER_ID) == "chat-dto"

    assert await repo.create_chat([user, other]) == "chat-dto"
    db.flush.assert_awaited()

    with patch.object(
        repo, "check_participant", new_callable=AsyncMock, return_value=True
    ):
        assert await repo.add_participant(CHAT_ID, USER_ID) is False
    with patch.object(
        repo, "check_participant", new_callable=AsyncMock, return_value=False
    ):
        assert await repo.add_participant(CHAT_ID, USER_ID) is True

    db.execute.return_value = _result(rowcount=3)
    assert await repo.remove_participant(CHAT_ID, USER_ID) == 3
    db.execute.return_value = _result(rowcount=0)
    assert await repo.remove_participant(CHAT_ID, USER_ID) == 0
    db.execute.return_value = _result(rowcount=-1)
    assert await repo.remove_participant(CHAT_ID, USER_ID) == 0
    db.execute.return_value = _result(rowcount=2)
    assert await repo.rename_chat(CHAT_ID, "Renamed") == 2


async def test_group_creation_deduplicates_creator_and_members() -> None:
    repo, db = _repo()
    repo._to_dto = MagicMock(return_value="group-dto")  # type: ignore[method-assign]
    creator = User(id=USER_ID, email="creator@example.com")
    member = User(id=OTHER_ID, email="member@example.com")

    assert await repo.create_group(creator, "Group", [creator, member]) == "group-dto"
    created = db.add.call_args.args[0]
    assert created.chat_type == "group"
    assert created.name == "Group"
    assert [user.id for user in created.participants] == [USER_ID, OTHER_ID]


async def test_unread_and_last_message_paths() -> None:
    repo, db = _repo()
    db.execute.return_value = _result(scalar_one=4)
    with patch.object(repo, "_set_rls_user", new_callable=AsyncMock):
        assert await repo.get_unread_count(CHAT_ID, USER_ID, "dm") == 4
        assert await repo.get_unread_count(CHAT_ID, USER_ID, "group") == 4

    db.execute.return_value = _result(scalar_one_or_none=None)
    assert await repo.get_last_message(CHAT_ID) is None
    message = MessageDTO(
        id=OTHER_ID,
        chat_id=CHAT_ID,
        sender_id=USER_ID,
        content="Last",
        created_at=NOW,
    )
    db.execute.side_effect = [
        _result(scalar_one_or_none=message),
        _result(rows=[(USER_ID, True, "Alice")]),
    ]
    result = await repo.get_last_message(CHAT_ID)
    assert result == message.model_copy(
        update={
            "sender": ChatParticipantDTO(
                id=USER_ID,
                is_active=True,
                full_name="Alice",
            )
        }
    )
    assert message.sender is None
    db.execute.side_effect = None


async def test_get_messages_covers_rls_cursor_and_next_cursor() -> None:
    repo, db = _repo()
    repo._set_message_rls_user = AsyncMock()  # type: ignore[method-assign]
    messages = [
        MessageDTO(
            id=message_id,
            chat_id=CHAT_ID,
            sender_id=USER_ID,
            content="Page",
            created_at=NOW,
        )
        for message_id in [CHAT_ID, OTHER_ID, uuid.UUID(int=6)]
    ]
    db.execute.return_value = _result(rows=messages)
    with (
        patch.object(
            chat_module, "decode_datetime_cursor", return_value=(NOW, str(CHAT_ID))
        ),
        patch.object(
            chat_module, "encode_datetime_cursor", return_value="cursor-next"
        ) as encode,
    ):
        result, has_more, next_cursor = await repo.get_messages(
            CHAT_ID, "cursor", 2, user_id=USER_ID
        )
    assert result == messages[:2]
    assert has_more is True
    assert next_cursor == "cursor-next"
    encode.assert_called_once_with(NOW, str(OTHER_ID))
    repo._set_message_rls_user.assert_awaited_once_with(USER_ID)

    db.execute.return_value = _result(rows=[])
    with patch.object(chat_module, "MessageDTO", _FakeMessageDTO):
        result, has_more, next_cursor = await repo.get_messages(CHAT_ID, None, 2)
    assert result == []
    assert has_more is False
    assert next_cursor is None


async def test_create_message_and_mark_read_dm_and_group() -> None:
    repo, db = _repo()
    message = SimpleNamespace(id=CHAT_ID)
    with patch.object(chat_module, "MessageDTO", _FakeMessageDTO):
        assert await repo.create_message(message) == ("message-dto", message)
    db.flush.assert_awaited()

    db.execute.return_value = _result(rowcount=3)
    read_at, affected = await repo.mark_messages_read(CHAT_ID, USER_ID, "dm")
    assert read_at.tzinfo is not None
    assert affected == 3
    db.execute.return_value = _result(rowcount=-1)
    _, affected = await repo.mark_messages_read(CHAT_ID, USER_ID, "dm")
    assert affected == 0

    old_read = _result(scalar_one_or_none=None)
    count = _result(scalar_one=2)
    insert_result = _result()
    db.execute.side_effect = [old_read, count, insert_result]
    _, affected = await repo.mark_messages_read(CHAT_ID, USER_ID, "group")
    assert affected == 2

    old_read = _result(scalar_one_or_none=NOW)
    count = _result(scalar_one=1)
    update_result = _result()
    db.execute.side_effect = [old_read, count, update_result]
    _, affected = await repo.mark_messages_read(CHAT_ID, USER_ID, "group")
    assert affected == 1
    db.execute.side_effect = None


async def test_edit_delete_exists_and_reactions_cover_rowcount_edges() -> None:
    repo, db = _repo()
    message = SimpleNamespace(
        id=CHAT_ID,
        chat_id=CHAT_ID,
        content="old",
        edited_at=None,
        deleted_at=None,
        record_event=MagicMock(),
    )
    db.execute.return_value = _result(scalar_one_or_none=message)
    edited_at, affected = await repo.edit_message(
        CHAT_ID, USER_ID, "new", chat_id=CHAT_ID
    )
    assert edited_at is not None and affected == 1
    db.execute.return_value = _result(scalar_one_or_none=None)
    edited_at, affected = await repo.edit_message(
        CHAT_ID, USER_ID, "new", chat_id=CHAT_ID
    )
    assert edited_at is None and affected == 0
    db.execute.return_value = _result(scalar_one_or_none=None)
    _, affected = await repo.edit_message(CHAT_ID, USER_ID, "new", chat_id=CHAT_ID)
    assert affected == 0

    message = SimpleNamespace(
        id=CHAT_ID,
        chat_id=CHAT_ID,
        content="old",
        edited_at=None,
        deleted_at=None,
        record_event=MagicMock(),
    )
    db.execute.return_value = _result(scalar_one_or_none=message)
    deleted_at, affected = await repo.soft_delete_message(
        CHAT_ID, USER_ID, chat_id=CHAT_ID
    )
    assert deleted_at is not None and affected == 1
    db.execute.return_value = _result(scalar_one_or_none=None)
    deleted_at, affected = await repo.soft_delete_message(
        CHAT_ID, USER_ID, chat_id=CHAT_ID
    )
    assert deleted_at is None and affected == 0
    db.execute.return_value = _result(scalar_one_or_none=None)
    _, affected = await repo.soft_delete_message(CHAT_ID, USER_ID, chat_id=CHAT_ID)
    assert affected == 0

    db.execute.return_value = _result(scalar=True)
    assert await repo.message_exists_in_chat(CHAT_ID, CHAT_ID) is True
    db.execute.return_value = _result(scalar=False)
    assert await repo.message_exists_in_chat(CHAT_ID, CHAT_ID) is False

    db.execute.return_value = _result(rowcount=1)
    assert await repo.add_reaction(CHAT_ID, USER_ID, "👍") is True
    db.execute.return_value = _result(rowcount=0)
    assert await repo.add_reaction(CHAT_ID, USER_ID, "👍") is False
    db.execute.return_value = _result(rowcount=2)
    assert await repo.remove_reaction(CHAT_ID, USER_ID, "👍") == 2
    db.execute.return_value = _result(rowcount=0)
    assert await repo.remove_reaction(CHAT_ID, USER_ID, "👍") == 0


@pytest.mark.parametrize("operation", ["edit", "delete"])
async def test_message_mutations_set_rls_identity_before_chat_scoped_update(
    operation: str,
) -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "postgresql"
    executed: list[tuple[object, tuple[object, ...]]] = []
    message = SimpleNamespace(
        id=CHAT_ID,
        chat_id=OTHER_ID,
        content="old",
        edited_at=None,
        deleted_at=None,
        record_event=MagicMock(),
    )

    async def record_execute(statement: object, *args: object) -> MagicMock:
        executed.append((statement, args))
        if len(executed) == 1:
            return _result()
        return _result(scalar_one_or_none=message)

    db.execute.side_effect = record_execute

    if operation == "edit":
        await repo.edit_message(CHAT_ID, USER_ID, "edited", chat_id=OTHER_ID)
    else:
        await repo.soft_delete_message(CHAT_ID, USER_ID, chat_id=OTHER_ID)

    assert len(executed) == 2
    rls_statement, rls_args = executed[0]
    assert "set_config('app.current_user_id'" in str(rls_statement)
    assert rls_args == ({"uid": str(USER_ID)},)

    scoped_select, _select_args = executed[1]
    compiled_select = scoped_select.compile()  # type: ignore[union-attr]
    assert "messages.chat_id =" in str(scoped_select)
    assert any(
        key.startswith("chat_id") and value == OTHER_ID
        for key, value in compiled_select.params.items()
    )


async def test_reactors_deletes_and_simple_crud_helpers() -> None:
    repo, db = _repo()
    users = [SimpleNamespace(id=USER_ID), SimpleNamespace(id=OTHER_ID)]
    db.execute.return_value = _result(rows=users)
    assert await repo.get_reactors(CHAT_ID, "👍", user_id=USER_ID) == users

    assert await repo.delete_messages([]) == 0
    db.execute.return_value = _result(rowcount=4)
    assert await repo.delete_messages([CHAT_ID]) == 4
    db.execute.return_value = _result(rowcount=-1)
    assert await repo.delete_messages([CHAT_ID]) == 0

    db.get_bind.return_value.dialect.name = "postgresql"
    prior_execute_count = db.execute.await_count
    with pytest.raises(ValueError, match="chat_id is required"):
        await repo.delete_messages([CHAT_ID], user_id=USER_ID)
    assert db.execute.await_count == prior_execute_count + 1
    assert "set_config('app.current_user_id'" in str(db.execute.await_args.args[0])

    await repo.delete_chat(CHAT_ID)
    await repo.update_timestamp_by_id(CHAT_ID, NOW)
    db.get.return_value = "user-row"
    assert await repo.get_user(USER_ID) == "user-row"


async def test_delete_messages_scopes_delete_to_requested_chat() -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "sqlite"
    db.execute.return_value = _result(rowcount=1)

    assert await repo.delete_messages([CHAT_ID], chat_id=OTHER_ID) == 1

    statement = db.execute.await_args.args[0]
    assert "messages.chat_id =" in str(statement)
    compiled = statement.compile()
    assert any(
        key.startswith("chat_id") and value == OTHER_ID
        for key, value in compiled.params.items()
    )


async def test_participants_receipts_type_message_and_presence() -> None:
    repo, db = _repo()
    db.execute.return_value = _result(scalar=True)
    assert await repo.check_participant(CHAT_ID, USER_ID) is True
    db.execute.return_value = _result(scalar=False)
    assert await repo.check_participant(CHAT_ID, USER_ID) is False

    db.execute.return_value = _result(rows=[(USER_ID,), (OTHER_ID,)])
    assert await repo.get_participants(CHAT_ID) == [USER_ID, OTHER_ID]
    db.execute.return_value = _result(rows=[(USER_ID, NOW)])
    assert await repo.get_read_receipts(CHAT_ID) == [(USER_ID, NOW)]

    db.execute.return_value = _result(scalar_one_or_none="group")
    assert await repo.get_chat_type(CHAT_ID) == "group"

    db.execute.return_value = _result(scalar_one_or_none=None)
    assert await repo.get_message_by_id(CHAT_ID) is None
    message = MessageDTO(
        id=CHAT_ID, chat_id=CHAT_ID, sender_id=USER_ID, content="Single", created_at=NOW
    )
    db.execute.side_effect = [
        _result(scalar_one_or_none=message),
        _result(rows=[(USER_ID, True, "Alice")]),
    ]
    result = await repo.get_message_by_id(CHAT_ID)
    assert result == message.model_copy(
        update={
            "sender": ChatParticipantDTO(
                id=USER_ID,
                is_active=True,
                full_name="Alice",
            )
        }
    )
    assert message.sender is None
    db.execute.side_effect = None

    db.execute.return_value = _result(rows=[(USER_ID,), (OTHER_ID,), (USER_ID,)])
    assert await repo.get_presence_audience(USER_ID) == {OTHER_ID}


async def test_set_rls_user_skips_non_postgresql_and_add_reaction_uses_sqlite() -> None:
    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "sqlite"

    await repo._set_rls_user(USER_ID)
    db.execute.assert_not_awaited()

    db.execute.return_value = _result(rowcount=1)
    assert await repo.add_reaction(CHAT_ID, USER_ID, "👍") is True
    statement = db.execute.await_args.args[0]
    assert "ON CONFLICT" in str(statement.compile())


async def test_seed_read_receipt_keeps_an_existing_mark_on_postgresql() -> None:
    from sqlalchemy.dialects import postgresql

    repo, db = _repo()
    db.get_bind.return_value.dialect.name = "postgresql"

    await repo.seed_read_receipt(CHAT_ID, USER_ID, NOW)

    statement = db.execute.await_args.args[0]
    sql = str(statement.compile(dialect=postgresql.dialect()))
    assert "INSERT INTO chat_read_receipts" in sql
    assert "ON CONFLICT (chat_id, user_id) DO NOTHING" in sql
