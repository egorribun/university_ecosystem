"""Behavioural tests for Dishka application container composition."""

from __future__ import annotations

from unittest.mock import MagicMock

import grpc.aio
import pytest
from dishka import Provider, Scope, provide

from app.auth.rbac import PermissionChecker
from app.core.di.read_replica import READ_COMPONENT
from app.core.di_provider import create_dishka_container
from app.core.protocols import AsyncDatabaseSession
from app.cqrs.bus import CommandBus, QueryBus
from app.cqrs.queries import GetStatsHandler
from app.deps.cache import BaseCache
from app.services.auth.login_service import LoginService
from app.services.chat.creation_service import ChatCreationService
from app.services.chat.query_service import ChatQueryService
from app.services.news_service import NewsService
from app.services.search_listing import SearchListingService
from app.services.user.profile_service import UserProfileService


class _CustomOverride:
    def __init__(self, label: str) -> None:
        self.label = label


class _OverrideProvider(Provider):
    scope = Scope.APP

    @provide
    def custom_override(self) -> _CustomOverride:
        return _CustomOverride("from-override")


@pytest.mark.asyncio
async def test_container_resolves_services_from_every_provider_and_overrides(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def _fake_channel() -> grpc.aio.Channel:
        return MagicMock(spec=grpc.aio.Channel)

    monkeypatch.setattr(
        "app.core.di.spicedb.acquire_shared_spicedb_channel", _fake_channel
    )
    container = create_dishka_container(overrides=[_OverrideProvider()])
    try:
        override = await container.get(_CustomOverride)
        assert override.label == "from-override"

        async with container() as request_container:
            assert isinstance(await request_container.get(BaseCache), BaseCache)
            assert isinstance(await request_container.get(LoginService), LoginService)
            assert isinstance(
                await request_container.get(PermissionChecker), PermissionChecker
            )
            primary_user_service = await request_container.get(UserProfileService)
            primary_news_service = await request_container.get(NewsService)
            assert isinstance(primary_user_service, UserProfileService)
            assert isinstance(primary_news_service, NewsService)
            assert isinstance(
                await request_container.get(ChatCreationService), ChatCreationService
            )
            primary_chat_query = await request_container.get(ChatQueryService)
            assert isinstance(await request_container.get(CommandBus), CommandBus)
            assert isinstance(
                await request_container.get(SearchListingService), SearchListingService
            )

            primary_session = await request_container.get(AsyncDatabaseSession)
            read_session = await request_container.get(
                AsyncDatabaseSession, component=READ_COMPONENT
            )
            assert read_session is not primary_session

            read_user_service = await request_container.get(
                UserProfileService, component=READ_COMPONENT
            )
            read_news_service = await request_container.get(
                NewsService, component=READ_COMPONENT
            )
            read_chat_query = await request_container.get(
                ChatQueryService, component=READ_COMPONENT
            )
            read_query_bus = await request_container.get(
                QueryBus, component=READ_COMPONENT
            )
            read_stats = await request_container.get(
                GetStatsHandler, component=READ_COMPONENT
            )

            assert isinstance(read_user_service, UserProfileService)
            assert read_user_service is not primary_user_service
            assert isinstance(read_news_service, NewsService)
            assert read_news_service is not primary_news_service
            assert isinstance(read_chat_query, ChatQueryService)
            assert read_chat_query is not primary_chat_query
            assert isinstance(read_query_bus, QueryBus)
            assert isinstance(read_stats, GetStatsHandler)
    finally:
        await container.close()
