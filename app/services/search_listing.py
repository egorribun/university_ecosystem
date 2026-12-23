"""Check what the search index returned against the database."""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import select

from app import models
from app.core.protocols import AsyncDatabaseSession


class SearchListingService:
    """The index can be behind the database.

    A removal that failed (the index was unreachable when an event was hidden or
    a row deleted) leaves the document in it until the next rebuild, so a hit is
    answered only while its row is still listed.
    """

    def __init__(self, session: AsyncDatabaseSession) -> None:
        self.session = session

    async def keep_listed(
        self, search_type: str, hits: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """The ``news`` or ``events`` hits that may still be shown, in order."""
        if not hits:
            return []
        model: type[models.News] | type[models.Event]
        model = models.Event if search_type == "events" else models.News
        statement = select(model.id).where(
            model.id.in_([uuid.UUID(hit["id"]) for hit in hits])
        )
        if model is models.Event:
            statement = statement.where(models.Event.is_active.is_(True))
        found = await self.session.execute(statement)
        listed = {str(row_id) for row_id in found.scalars()}
        return [hit for hit in hits if hit["id"] in listed]
