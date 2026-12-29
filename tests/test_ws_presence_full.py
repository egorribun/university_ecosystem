"""Tests for app/api/ws/presence.py: cache invalidation and build_presence_map."""

from __future__ import annotations

import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.api.ws.presence import (
    build_presence_map,
    invalidate_chat_participants_cache,
    invalidate_presence_audience_cache,
)

# ===========================================================================
# Cache invalidation helpers
# ===========================================================================


class TestPresenceCacheInvalidation:
    @pytest.mark.asyncio
    async def test_invalidate_audience_cache(self):
        user_id = uuid.uuid4()

        with patch("app.api.ws.presence.get_cache") as mock_cache:
            cache_instance = AsyncMock()
            cache_instance.enabled = True
            cache_instance.invalidate = AsyncMock()
            mock_cache.return_value = cache_instance

            await invalidate_presence_audience_cache(user_id)

        cache_instance.invalidate.assert_called_once()

    @pytest.mark.asyncio
    async def test_invalidate_audience_cache_disabled(self):
        with patch("app.api.ws.presence.get_cache") as mock_cache:
            cache_instance = MagicMock()
            cache_instance.enabled = False
            mock_cache.return_value = cache_instance

            assert (await invalidate_presence_audience_cache(uuid.uuid4())) is None
            cache_instance.invalidate.assert_not_called()

    @pytest.mark.asyncio
    async def test_invalidate_chat_participants(self):
        chat_id = uuid.uuid4()

        with patch("app.api.ws.presence.get_cache") as mock_cache:
            cache_instance = AsyncMock()
            cache_instance.enabled = True
            cache_instance.invalidate = AsyncMock()
            mock_cache.return_value = cache_instance

            await invalidate_chat_participants_cache(chat_id)

        cache_instance.invalidate.assert_called_once()

    @pytest.mark.asyncio
    async def test_invalidate_chat_participants_disabled(self):
        with patch("app.api.ws.presence.get_cache") as mock_cache:
            cache_instance = MagicMock()
            cache_instance.enabled = False
            mock_cache.return_value = cache_instance

            assert (await invalidate_chat_participants_cache(uuid.uuid4())) is None
            cache_instance.invalidate.assert_not_called()


# ===========================================================================
# build_presence_map
# ===========================================================================


class TestBuildPresenceMap:
    @pytest.mark.asyncio
    async def test_empty_ids(self):
        result = await build_presence_map([])
        assert result == {}

    @pytest.mark.asyncio
    async def test_with_db_session(self):
        user_id = uuid.uuid4()
        mock_repo = MagicMock()
        mock_repo.get_last_seen_map = AsyncMock(
            return_value={user_id: datetime.now(UTC)}
        )

        with (
            patch(
                "app.services.presence_service.online_users",
                AsyncMock(return_value={user_id}),
            ),
            patch(
                "app.repositories.session_repository.SessionRepository",
                return_value=mock_repo,
            ),
        ):
            db = AsyncMock()
            result = await build_presence_map([user_id], db=db)

        assert user_id in result
        assert result[user_id].active is True

    @pytest.mark.asyncio
    async def test_without_db_session(self):
        user_id = uuid.uuid4()
        mock_repo = MagicMock()
        mock_repo.get_last_seen_map = AsyncMock(return_value={})

        @asynccontextmanager
        async def fake_session():
            yield AsyncMock()

        with (
            patch("app.api.ws.presence.async_session", fake_session),
            patch(
                "app.services.presence_service.online_users",
                AsyncMock(return_value=set()),
            ),
            patch(
                "app.repositories.session_repository.SessionRepository",
                return_value=mock_repo,
            ),
        ):
            result = await build_presence_map([user_id])

        assert user_id in result
        assert result[user_id].active is False

    @pytest.mark.asyncio
    async def test_filters_none_ids(self):
        user_id = uuid.uuid4()
        mock_repo = MagicMock()
        mock_repo.get_last_seen_map = AsyncMock(return_value={})

        with (
            patch(
                "app.services.presence_service.online_users",
                AsyncMock(return_value=set()),
            ),
            patch(
                "app.repositories.session_repository.SessionRepository",
                return_value=mock_repo,
            ),
        ):
            db = AsyncMock()
            result = await build_presence_map([user_id, None], db=db)

        assert len(result) == 1
