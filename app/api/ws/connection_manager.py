"""Chat broadcasts.

Browsers hold their sockets on ws-hub, not here. The backend publishes each chat
frame on NATS with the chat's current roster, and ws-hub delivers it.
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING, Any

from app.core.logging import get_logger
from app.repositories.chat_repository import ChatRepository

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

logger = get_logger(__name__)


async def require_fresh_ws_reads(session: AsyncSession) -> None:
    """Reject PostgreSQL snapshots that can outlive committed revocations."""
    connection = await session.connection()
    if connection.dialect.name == "postgresql":
        if await connection.get_isolation_level() != "READ COMMITTED":
            raise RuntimeError("WebSocket authorization requires READ COMMITTED")


class ConnectionManager:
    """Publishes chat frames for the sockets ws-hub holds."""

    def __init__(
        self,
        session_factory: async_sessionmaker[AsyncSession] | None = None,
    ) -> None:
        # Inject session factory via constructor to
        # avoid bypassing Dishka DI.  Falls back to global async_session when
        # no factory is injected (backward compatibility).
        self._session_factory = session_factory

    async def _get_chat_participants(
        self, chat_id: uuid.UUID, db_session: AsyncSession | None = None
    ) -> list[uuid.UUID]:
        """Read an authoritative roster for each broadcast.

        A read started before removal can populate the participant cache after
        invalidation, including across processes. That cache cannot authorize
        delivery, so each broadcast reads a fresh database snapshot.
        """
        if db_session is not None:
            await require_fresh_ws_reads(db_session)
            with db_session.no_autoflush:
                return await ChatRepository(db_session).get_participants(chat_id)

        factory = self._session_factory
        if factory is None:
            from app.core.database import async_session

            factory = async_session

        async with factory() as session:
            repo = ChatRepository(session)
            return await repo.get_participants(chat_id)

    async def broadcast_to_chat(
        self,
        chat_id: uuid.UUID,
        message: dict[str, Any],
        *,
        propagate_nats_failure: bool = False,
        db_session: AsyncSession | None = None,
        event_id: str | None = None,
    ) -> None:
        """Publish a frame for the current participants of a chat."""
        # The authoritative roster is read once per broadcast, as a single
        # query for the whole recipient set, immediately before publishing.
        # A membership removal committed while this broadcast was starting is
        # therefore honored; a roster read taken at call start could not see it.
        if db_session is None:
            participant_ids = await self._get_chat_participants(chat_id)
        else:
            participant_ids = await self._get_chat_participants(chat_id, db_session)

        # ws-hub unmarshals the `{type, room, payload}` envelope on its `chat.*`
        # core subscription and re-fans it to room members (join-gated via
        # /api/internal/chat/check-participant).
        #
        # `audience` is the roster read above. ws-hub replaces the body of any
        # chat event without it by a cursor-only checkpoint and delivers only to
        # listed users, including on JetStream replay, so a removed member gets
        # no frame even if a stale room join survives. It is the whole roster:
        # the sender's other sessions need the frame, and the frontend self-echo
        # guard drops the sender's own echo.
        #
        # Best-effort by default. Durable outbox callers opt into propagating
        # NATS failures for retry. publish_core uses core NATS without a PubAck;
        # CHAT_EVENTS captures chat.* but this call does not confirm persistence
        # or recipient delivery. app.core.json_codec encodes UUIDs.
        try:
            from app.core.nats_broker import (  # lazy — avoid import cycle (ws_hub_client.py:52 pattern)
                broker,
            )

            await broker.publish_core(
                f"chat.{chat_id}",
                {
                    "type": message.get("type"),
                    "room": str(chat_id),
                    "audience": sorted({str(p_id) for p_id in participant_ids}),
                    "payload": message,
                },
                # The id of the stored event, so that a retried delivery is
                # recognised as the same frame by JetStream and ws-hub.
                msg_id=event_id,
                strict=propagate_nats_failure,
            )
        except (ConnectionError, TimeoutError, OSError, RuntimeError) as exc:
            # Narrowed NATS infra/connect errors. Best-effort callers leave the
            # screens to their refetch; durable callers propagate for retry.
            logger.debug(
                "ws-hub publish failed (self-heal via refetch): chat=%s err=%s",
                chat_id,
                exc,
            )
            if propagate_nats_failure:
                from app.core.events import DurableEventDeferred
                from app.core.nats_broker import NatsNotConnectedError

                if isinstance(exc, NatsNotConnectedError):
                    # The broker is reconnecting on its own. Keep the outbox event
                    # pending instead of spending its retry budget: the worker
                    # retries every few seconds, so a NATS outage of a few seconds
                    # used to dead-letter the frame.
                    raise DurableEventDeferred() from None
                raise


manager: ConnectionManager = ConnectionManager()
