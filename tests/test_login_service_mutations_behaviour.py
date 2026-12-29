"""Behavioural tests for sign-in language persistence in LoginService."""

from __future__ import annotations

from collections.abc import AsyncIterator
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from fastapi import BackgroundTasks, Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.models import User
from app.models.enums import UserRole
from app.schemas import schemas
from app.services.auth.login_service import LoginService
from tests.fixtures.database.database import create_sqlite_schema


@pytest.fixture
async def _sqlite_session() -> AsyncIterator[AsyncSession]:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    await create_sqlite_schema(engine)
    factory = async_sessionmaker(engine, expire_on_commit=True)
    async with factory() as session:
        yield session
    await engine.dispose()


async def _add_user(session: AsyncSession) -> User:
    user_id = uuid4()
    placeholder_hash = "placeholder-hash-value"
    user = User(
        id=user_id,
        email=f"login-{user_id.hex[:8]}@example.edu",
        hashed_password=placeholder_hash,
        role=UserRole.STUDENT,
        is_active=True,
        notification_language=None,
    )
    session.add(user)
    await session.commit()
    await session.refresh(user)
    return user


def _make_request(accept_language: str) -> Request:
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/auth/login",
            "query_string": b"",
            "headers": [(b"accept-language", accept_language.encode("ascii"))],
        }
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("accept_language", "expected_language"),
    [
        ("en-GB,en;q=0.9", "en"),
        ("ru-RU,ru;q=0.8", "ru"),
        ("de-DE", None),
    ],
)
async def test_finalize_login_stores_normalized_language_after_session_expires_user(
    _sqlite_session: AsyncSession,
    accept_language: str,
    expected_language: str | None,
) -> None:
    """User id is captured before session commit expires the ORM row."""
    user = await _add_user(_sqlite_session)
    saved_user_id = user.id
    expected_response = schemas.TokenWithProfile(
        user=schemas.UserOut(id=saved_user_id, email=user.email, is_active=True),
        session=None,
    )

    async def _commit_and_return(
        *, db_session: AsyncSession, **_kwargs: object
    ) -> schemas.TokenWithProfile:
        await db_session.commit()
        return expected_response

    session_manager = MagicMock()
    session_manager.finalize_login = AsyncMock(side_effect=_commit_and_return)
    service = LoginService(
        validator=MagicMock(),
        mfa_coord=MagicMock(repo=MagicMock()),
        session_manager=session_manager,
        db_session=_sqlite_session,
    )
    response = Response()

    result = await service.finalize_login(
        user, _make_request(accept_language), response, BackgroundTasks()
    )

    stored_language = await _sqlite_session.scalar(
        select(User.notification_language).where(User.id == saved_user_id)
    )
    assert result is expected_response
    assert stored_language == expected_language
    assert "known_device=" in response.headers.get("set-cookie", "")


@pytest.mark.asyncio
async def test_finalize_login_leaves_language_unset_when_session_creation_fails(
    _sqlite_session: AsyncSession,
) -> None:
    """A sign-in whose session creation fails must not record a language."""
    user = await _add_user(_sqlite_session)
    saved_user_id = user.id
    session_manager = MagicMock()
    session_manager.finalize_login = AsyncMock(
        side_effect=RuntimeError("session creation failed")
    )
    service = LoginService(
        validator=MagicMock(),
        mfa_coord=MagicMock(repo=MagicMock()),
        session_manager=session_manager,
        db_session=_sqlite_session,
    )
    response = Response()

    with pytest.raises(RuntimeError, match=r"^session creation failed$"):
        await service.finalize_login(
            user, _make_request("en-GB,en;q=0.9"), response, BackgroundTasks()
        )

    stored_language = await _sqlite_session.scalar(
        select(User.notification_language).where(User.id == saved_user_id)
    )
    assert stored_language is None
    assert "set-cookie" not in response.headers
