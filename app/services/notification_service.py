from __future__ import annotations

import uuid
from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING

from app.core.logging import get_logger

if TYPE_CHECKING:
    from app.core.protocols import AsyncDatabaseSession

from app.services.notifications.delivery import create_notifications_for_users

logger = get_logger(__name__)


class NotificationService:
    def __init__(self, db: AsyncDatabaseSession) -> None:
        self.db = db

    async def send_security_notification(
        self,
        user_ids: Sequence[uuid.UUID],
        title: str,
        body: str,
        *,
        title_translations: Mapping[str, str] | None = None,
        body_translations: Mapping[str, str] | None = None,
    ) -> int:
        """Directly create security notifications in the database."""
        return await create_notifications_for_users(
            self.db,
            title=title,
            body=body,
            title_translations=title_translations,
            body_translations=body_translations,
            type="security",
            user_ids=list(user_ids),
            push_via_outbox_only=True,
        )
