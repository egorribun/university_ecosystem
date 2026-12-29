"""The session and notification repositories hand out DTOs of the stored rows."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from app.models import ActiveSession, Notification
from app.repositories.notification_repository import NotificationRepository
from app.repositories.session_repository import SessionRepository
from app.schemas.dtos.notification import NotificationDTO
from app.schemas.dtos.session import ActiveSessionDTO


@pytest.mark.asyncio
async def test_a_session_is_found_by_its_token_id(
    db_session: Any, user_factory: Any
) -> None:
    user = await user_factory()
    session = ActiveSession(
        user_id=user.id,
        jti=str(uuid.uuid4()),
        signing_key=secrets.token_hex(16),
        expires_at=datetime.now(UTC) + timedelta(days=1),
    )
    db_session.add(session)
    await db_session.commit()
    repository = SessionRepository(db_session)

    found = await repository.get_by_jti(session.jti)

    assert isinstance(found, ActiveSessionDTO)
    assert (found.id, found.user_id, found.jti) == (session.id, user.id, session.jti)
    assert await repository.get_by_jti(str(uuid.uuid4())) is None
    # The inherited read by primary key goes to the same table.
    assert await repository.get(session.id) == found


@pytest.mark.asyncio
async def test_a_notification_is_read_back_as_its_dto(
    db_session: Any, user_factory: Any
) -> None:
    user = await user_factory()
    notification = Notification(user_id=user.id, title="Room changed")
    db_session.add(notification)
    await db_session.commit()
    repository = NotificationRepository(db_session)

    found = await repository.get(notification.id)

    assert isinstance(found, NotificationDTO)
    assert (found.id, found.user_id, found.title) == (
        notification.id,
        user.id,
        "Room changed",
    )
    assert await repository.get(uuid.uuid4()) is None
