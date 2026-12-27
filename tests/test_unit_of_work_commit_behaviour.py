"""Behavioural tests for UnitOfWork ownership, binding, and exit cleanup."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.repositories import unit_of_work as uow_module
from app.repositories.active_session_repository import ActiveSessionRepository
from app.repositories.auth_repository import AuthRepository
from app.repositories.chat_repository import ChatRepository
from app.repositories.event_repository import EventRepository
from app.repositories.news_repository import NewsRepository
from app.repositories.notification_repository import NotificationRepository
from app.repositories.schedule_repository import GroupRepository, ScheduleRepository
from app.repositories.story_repository import StoryRepository
from app.repositories.unit_of_work import (
    UnitOfWork,
    get_unit_of_work,
    uow_from_session,
)
from app.repositories.user_repository import UserRepository
from tests.helpers.log_events import captured_log_events


def _assert_repositories_bound(uow: UnitOfWork, session: object) -> None:
    expected = (
        ("users", UserRepository),
        ("auth", AuthRepository),
        ("chats", ChatRepository),
        ("events", EventRepository),
        ("notifications", NotificationRepository),
        ("news", NewsRepository),
        ("stories", StoryRepository),
        ("sessions", ActiveSessionRepository),
        ("schedules", ScheduleRepository),
        ("groups", GroupRepository),
    )
    for name, repo_type in expected:
        repo = getattr(uow, name)
        assert isinstance(repo, repo_type)
        assert repo.db is session


@pytest.mark.asyncio
async def test_owned_unit_of_work_binds_all_repositories_and_closes_on_exit() -> None:
    session = AsyncMock(spec=AsyncSession)
    uow = get_unit_of_work(lambda: session)

    with pytest.raises(RuntimeError, match="UnitOfWork not initialized"):
        _ = uow.session

    async with uow as entered:
        assert entered is uow
        assert uow.session is session
        _assert_repositories_bound(uow, session)
        await uow.flush()
        await uow.commit()
        await uow.rollback()

    session.flush.assert_awaited_once()
    session.commit.assert_awaited_once()
    session.rollback.assert_awaited_once()
    session.close.assert_awaited_once()
    with pytest.raises(RuntimeError, match="UnitOfWork not initialized"):
        _ = uow.session


@pytest.mark.asyncio
async def test_owned_unit_of_work_rolls_back_and_logs_close_failure() -> None:
    session = AsyncMock(spec=AsyncSession)
    rollback_error = RuntimeError("rollback failed")
    close_error = RuntimeError("close failed")
    session.rollback.side_effect = rollback_error
    session.close.side_effect = close_error
    uow = UnitOfWork(lambda: session)

    with (
        captured_log_events(uow_module) as events,
        pytest.raises(RuntimeError) as caught,
    ):
        async with uow:
            raise ValueError("work failed")

    assert caught.value is rollback_error
    session.rollback.assert_awaited_once()
    session.close.assert_awaited_once()
    assert events == [
        {
            "event": "Owned UnitOfWork close failed after rollback failure",
            "log_level": "warning",
        }
    ]
    assert uow.session is session


@pytest.mark.asyncio
async def test_owned_unit_of_work_closes_when_rollback_raises() -> None:
    session = AsyncMock(spec=AsyncSession)
    rollback_error = RuntimeError("rollback failed")
    session.rollback.side_effect = rollback_error
    uow = UnitOfWork(lambda: session)

    with pytest.raises(RuntimeError) as caught:
        async with uow:
            raise ValueError("work failed")

    assert caught.value is rollback_error
    session.rollback.assert_awaited_once()
    session.close.assert_awaited_once()
    with pytest.raises(RuntimeError, match="UnitOfWork not initialized"):
        _ = uow.session


@pytest.mark.asyncio
async def test_borrowed_unit_of_work_binds_repositories_without_closing() -> None:
    session = AsyncMock(spec=AsyncSession)
    uow = uow_from_session(session)

    assert uow.session is session
    _assert_repositories_bound(uow, session)

    async with uow:
        await uow.commit()

    session.commit.assert_awaited_once()
    session.close.assert_not_awaited()
    assert uow.session is session

    with pytest.raises(ValueError, match="borrowed error"):
        async with uow:
            raise ValueError("borrowed error")

    session.rollback.assert_awaited_once()
    session.close.assert_not_awaited()
    assert uow.session is session
