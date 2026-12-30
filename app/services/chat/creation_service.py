"""Chat creation service — DM creation with Redis lock and presence hydration.

Extracted from ChatCommandService to satisfy SRP.
Creating a chat has fundamentally different dependencies (Redis distributed lock,
presence map, DM deduplication) from sending messages or maintaining chat state.
Separating it allows each service to be tested and evolved independently.
"""

from __future__ import annotations

import asyncio
import contextlib
import sqlite3
import uuid
from typing import TYPE_CHECKING, Any

from sqlalchemy.exc import IntegrityError

if TYPE_CHECKING:
    from app.models import User
    from app.repositories.unit_of_work import UnitOfWork
    from app.schemas.dtos.chat import ChatDTO, ChatParticipantDTO

from app.api.validation import ensure_exists, raise_not_found, raise_validation_error
from app.api.ws.presence import build_presence_map
from app.core.config import settings
from app.core.exceptions import BusinessRuleViolation
from app.core.protocols import AsyncDatabaseSession
from app.deps.cache import BaseCache
from app.models.chat import dm_key_for
from app.repositories.chat_repository import ErasedParticipantError
from app.schemas.chat import ChatParticipant, ChatResponse, PresenceStatus


def _is_dm_key_conflict(exc: IntegrityError) -> bool:
    """Recognize only the chats.dm_key uniqueness constraint from our schemas."""
    current: BaseException | None = exc.orig
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        diagnostic = getattr(current, "diag", current)
        sqlstate = getattr(current, "sqlstate", None) or getattr(
            current, "pgcode", None
        )
        if (
            sqlstate == "23505"
            and getattr(diagnostic, "constraint_name", None) == "uq_chats_dm_key"
            and getattr(diagnostic, "table_name", None) in (None, "chats")
        ):
            return True
        if (
            isinstance(current, sqlite3.IntegrityError)
            and getattr(current, "sqlite_errorcode", None)
            == sqlite3.SQLITE_CONSTRAINT_UNIQUE
            and str(current)
            in {
                "UNIQUE constraint failed: chats.dm_key",
                "UNIQUE constraint failed: index 'uq_chats_dm_key'",
            }
        ):
            return True
        current = current.__cause__
    return False


class ChatCreationService:
    """Handles chat creation with Redis-based DM deduplication.

    Single responsibility — create a DM chat between two users,
    ensuring exactly one chat per pair via a distributed Redis lock.

    Cache is injected via Dishka (DIP) — no hidden module-level
    get_cache_client() call inside create_chat().  Tests can supply a mock
    BaseCache without patching any module globals.
    """

    def __init__(
        self, uow: UnitOfWork, session: AsyncDatabaseSession, cache: BaseCache
    ) -> None:
        self.uow = uow
        self.session = session
        self.repository = uow.chats
        self._cache = cache

    async def create_chat(
        self, user: User, participant_id: uuid.UUID | None, locale: str
    ) -> ChatResponse:
        """Create a new DM chat or return the existing one.

        Uses a Redis distributed lock keyed on the sorted pair of user IDs to
        prevent duplicate DM chats under concurrent creation requests.
        """
        if not participant_id:
            raise_validation_error("errors.chat.missing_participant", locale)

        if participant_id == user.id:
            raise_validation_error("errors.chat.self_chat", locale)

        participant = await self.repository.get_user_not_erased(participant_id)
        if participant is None:
            # An erased account never signs in again: a conversation with it
            # still opens, but no new one starts.
            kept = await self.repository.find_existing_dm(user.id, participant_id)
            return await self._existing_chat_response(
                ensure_exists(kept, "users", locale)
            )

        # Use the injected cache to obtain the underlying Redis client
        # so that locks can be acquired without a hidden module-level import.
        cache_obj: Any = self._cache
        if hasattr(cache_obj, "l2"):
            cache_obj = cache_obj.l2
        if not hasattr(cache_obj, "_get_client"):
            raise RuntimeError(
                "ChatCreationService requires a Redis-backed cache for distributed locks."
            )
        # _get_client is a private method on the internal Redis-backed
        # cache implementation.  There is no public API for obtaining the raw
        # redis.asyncio.Redis client from BaseCache at this time.  This access
        # is intentional and guarded by the hasattr check above.
        # Expose public get_redis_client on BaseCache so this can
        # be replaced with a stable API call.
        cache_client = await cache_obj._get_client()

        if not user.id or not participant_id:
            raise BusinessRuleViolation("errors.chat.invalid_participants")

        user_id = user.id
        lock_name = f"chat_init:{dm_key_for(user_id, participant_id)}"

        # Use explicit acquire/release with try/finally so the
        # distributed lock is guaranteed to be released even when
        # asyncio.TimeoutError fires mid-lock.  Using `async with lock` +
        # outer asyncio.timeout is unsafe because TimeoutError (a subclass of
        # CancelledError in Python 3.11+) can interrupt __aexit__ before
        # lock.release() executes, leaving a ghost key in Valkey until TTL.
        lock = cache_client.lock(lock_name, timeout=10, blocking_timeout=4)
        acquired = False
        try:
            async with asyncio.timeout(5.5):
                acquired = await lock.acquire()
                if not acquired:
                    raise_validation_error("errors.chat.lock_timeout", locale)

                existing_chat = await self.repository.find_existing_dm(
                    user_id, participant_id
                )
                if existing_chat:
                    if await self.repository.get_user_not_erased(user_id) is None:
                        raise_not_found("users", locale)
                    return await self._existing_chat_response(existing_chat)

                try:
                    async with self.uow:
                        new_chat = await self.repository.create_chat(
                            [user, participant],
                            reject_erased=True,
                        )
                        await self.uow.commit()
                except ErasedParticipantError as exc:
                    if user_id in exc.erased_ids:
                        raise_not_found("users", locale)
                    kept = await self.repository.find_existing_dm(
                        user_id, participant_id
                    )
                    return await self._existing_chat_response(
                        ensure_exists(kept, "users", locale)
                    )
                except IntegrityError as exc:
                    if not _is_dm_key_conflict(exc):
                        raise
                    # UnitOfWork.__aexit__ already rolled back the failed transaction.
                    existing_chat = await self.repository.find_existing_dm(
                        user_id, participant_id
                    )
                    if existing_chat is None:
                        raise
                    return await self._existing_chat_response(existing_chat)
        except TimeoutError:
            raise_validation_error("errors.chat.lock_timeout", locale)
        finally:
            # Always release the lock — suppress errors since the chat operation
            # may have completed successfully even if release fails.
            if acquired:
                with contextlib.suppress(
                    Exception
                ):  # RZ-22-01-JUSTIFIED: best-effort cleanup — lock release after chat creation
                    await lock.release()

        presence_map = await build_presence_map(
            [p.id for p in new_chat.participants], db=self.session
        )

        return ChatResponse(
            id=new_chat.id,
            # DMs carry chat_type="dm" (the ChatDTO default) + null
            # name/created_by; passed explicitly per the 5-site discipline.
            chat_type=new_chat.chat_type,
            name=new_chat.name,
            created_by=new_chat.created_by,
            participants=await self._project_participants(new_chat.participants),
            created_at=new_chat.created_at,
            updated_at=new_chat.updated_at,
            presence={
                p.id: presence_map.get(p.id, PresenceStatus())
                for p in new_chat.participants
            },
        )

    async def create_group(
        self,
        user: User,
        name: str,
        participant_ids: list[uuid.UUID],
        locale: str,
    ) -> ChatResponse:
        """Create a named group chat owned by ``user``.

        No Redis lock — a group has no DM-style find-or-create uniqueness
        invariant. The creator is always a member; ``participant_ids`` are the
        *other* members, de-duplicated with the creator dropped. Enforces the
        settings.chat_group_min_members..max_members total-size bound (creator +
        distinct members), then mirrors create_chat's post-commit
        presence hydration.
        """
        clean_name = name.strip()
        if not clean_name:
            raise_validation_error("errors.chat.group_name_required", locale)

        seen: set[uuid.UUID] = set()
        member_ids: list[uuid.UUID] = []
        for pid in participant_ids:
            if pid == user.id or pid in seen:
                continue
            seen.add(pid)
            member_ids.append(pid)

        total = len(member_ids) + 1  # + the creator
        if total < settings.chat_group_min_members:
            raise_validation_error(
                "errors.chat.group_too_few_members",
                locale,
                min_members=settings.chat_group_min_members,
            )
        if total > settings.chat_group_max_members:
            raise_validation_error(
                "errors.chat.group_too_many_members",
                locale,
                max_members=settings.chat_group_max_members,
            )

        found = {
            m.id: m for m in await self.repository.get_users_not_erased(member_ids)
        }
        members: list[User] = []
        for pid in member_ids:
            member = found.get(pid)
            ensure_exists(member, "users", locale)
            assert member is not None  # noqa: S101
            members.append(member)

        new_chat = await self.repository.create_group(user, clean_name, members)
        async with self.uow:
            await self.uow.commit()

        participant_ids_all: list[uuid.UUID] = [p.id for p in new_chat.participants]

        presence_map = await build_presence_map(participant_ids_all, db=self.session)

        return ChatResponse(
            id=new_chat.id,
            chat_type=new_chat.chat_type,
            name=new_chat.name,
            created_by=new_chat.created_by,
            participants=await self._project_participants(new_chat.participants),
            created_at=new_chat.created_at,
            updated_at=new_chat.updated_at,
            presence={
                p.id: presence_map.get(p.id, PresenceStatus())
                for p in new_chat.participants
            },
        )

    async def _existing_chat_response(self, existing_chat: ChatDTO) -> ChatResponse:
        return ChatResponse(
            id=existing_chat.id,
            chat_type=existing_chat.chat_type,
            name=existing_chat.name,
            created_by=existing_chat.created_by,
            participants=await self._project_participants(existing_chat.participants),
            created_at=existing_chat.created_at,
            updated_at=existing_chat.updated_at,
        )

    async def _project_participants(
        self, participants: list[ChatParticipantDTO]
    ) -> list[ChatParticipant]:
        """Names and avatars live on UserProfile, not on the User rows in the DTO."""
        profiles = await self.repository.get_message_sender_profiles(
            [p.id for p in participants]
        )
        return [
            ChatParticipant(
                id=p.id,
                full_name=profiles.get(p.id, (None, None))[0],
                avatar_url=profiles.get(p.id, (None, None))[1],
                is_active=p.is_active,
            )
            for p in participants
        ]
