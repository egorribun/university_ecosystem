"""The session repository hands out DTOs of the stored rows."""

from __future__ import annotations

import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from app.models import ActiveSession
from app.repositories.session_repository import SessionRepository
from app.schemas.dtos.session import ActiveSessionDTO


@pytest.mark.asyncio
async def test_a_session_is_read_back_as_its_dto(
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

    found = await repository.get(session.id)

    assert isinstance(found, ActiveSessionDTO)
    assert (found.id, found.user_id, found.jti) == (session.id, user.id, session.jti)
    assert await repository.get(uuid.uuid4()) is None
