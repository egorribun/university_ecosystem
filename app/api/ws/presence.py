"""Presence in the REST fields.

Who is connected is recorded by ws-hub (app/services/presence_service.py).
"""

from __future__ import annotations

import uuid
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from collections.abc import Iterable

    from app.core.protocols import AsyncDatabaseSession
    from app.schemas.chat import PresenceStatus

from app.core.database import async_session


async def build_presence_map(
    user_ids: Iterable[uuid.UUID],
    db: AsyncDatabaseSession | None = None,
) -> dict[uuid.UUID, PresenceStatus]:
    """Return presence info for a set of users.

    ``active`` comes from the record ws-hub keeps (app/services/
    presence_service.py).  Accepts an optional open DB session (request-scoped
    callers) or opens its own session (background tasks / non-request contexts).
    """
    ids = {uid for uid in user_ids if uid is not None}
    if not ids:
        return {}

    # Lazy imports avoid a cycle through the repositories.
    from app.repositories.session_repository import SessionRepository
    from app.schemas.chat import PresenceStatus
    from app.services.presence_service import online_users

    if db:
        repo = SessionRepository(db)
        last_seen_map = await repo.get_last_seen_map(list(ids))
    else:
        async with async_session() as new_session:
            repo = SessionRepository(new_session)
            last_seen_map = await repo.get_last_seen_map(list(ids))

    online = await online_users(ids)
    return {
        uid: PresenceStatus(
            active=uid in online,
            last_seen_at=last_seen_map.get(uid),
        )
        for uid in ids
    }
