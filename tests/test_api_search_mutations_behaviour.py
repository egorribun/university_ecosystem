"""Behavioral tests for unified search locale selection and error propagation."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from dishka import Provider, Scope, make_async_container, provide
from httpx import AsyncClient
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user_from_dishka
from app.api.search import EventRepository, NewsRepository
from app.core.protocols import AsyncDatabaseSession
from app.main import app
from app.services.chat.query_service import ChatQueryService


class _SearchDependencies(Provider):
    def __init__(self, db: AsyncDatabaseSession, chat_svc: ChatQueryService) -> None:
        super().__init__()
        self._db = db
        self._chat_svc = chat_svc

    @provide(scope=Scope.REQUEST)
    def db(self) -> AsyncDatabaseSession:
        return self._db

    @provide(scope=Scope.APP)
    def chat_svc(self) -> ChatQueryService:
        return self._chat_svc


@pytest.mark.asyncio
async def test_unified_search_uses_user_preferred_locale_without_accept_language_header(
    async_client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = SimpleNamespace(id=uuid.uuid4(), role="student", preferred_locale="en")
    chat_svc = AsyncMock(spec=ChatQueryService)
    chat_svc.search_chats.return_value = []
    news_search = AsyncMock(return_value=[])
    event_search = AsyncMock(return_value=[])
    monkeypatch.setattr(NewsRepository, "search", news_search)
    monkeypatch.setattr(EventRepository, "search", event_search)

    container = make_async_container(
        _SearchDependencies(AsyncMock(spec=AsyncSession), chat_svc)
    )
    previous_override = app.dependency_overrides.get(get_current_user_from_dishka)
    original_container = getattr(app.state, "dishka_container", None)
    app.dependency_overrides[get_current_user_from_dishka] = lambda: user
    app.state.dishka_container = container
    try:
        response = await async_client.get(
            "/search",
            params={"q": "session", "type": "all"},
            headers={"Accept-Language": "ru"},
        )
    finally:
        await container.close()
        app.state.dishka_container = original_container
        if previous_override is None:
            app.dependency_overrides.pop(get_current_user_from_dishka, None)
        else:
            app.dependency_overrides[get_current_user_from_dishka] = previous_override

    assert response.status_code == 200
    news_search.assert_awaited_once_with("session", english=True, limit=10)
    event_search.assert_awaited_once_with("session", english=True, limit=10)


@pytest.mark.asyncio
async def test_unified_search_propagates_chat_search_failure(
    async_client: AsyncClient,
) -> None:
    user = SimpleNamespace(id=uuid.uuid4(), role="student", preferred_locale="en")
    chat_svc = AsyncMock(spec=ChatQueryService)
    chat_svc.search_chats.side_effect = OperationalError(
        "SELECT", {}, Exception("connection lost")
    )

    container = make_async_container(
        _SearchDependencies(AsyncMock(spec=AsyncSession), chat_svc)
    )
    previous_override = app.dependency_overrides.get(get_current_user_from_dishka)
    original_container = getattr(app.state, "dishka_container", None)
    app.dependency_overrides[get_current_user_from_dishka] = lambda: user
    app.state.dishka_container = container
    try:
        with pytest.raises(OperationalError):
            await async_client.get("/search", params={"q": "session", "type": "chats"})
    finally:
        await container.close()
        app.state.dishka_container = original_container
        if previous_override is None:
            app.dependency_overrides.pop(get_current_user_from_dishka, None)
        else:
            app.dependency_overrides[get_current_user_from_dishka] = previous_override
