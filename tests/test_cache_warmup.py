import asyncio
import time
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest

from app.api.deps.etag import generate_cache_key
from app.deps.cache import CacheEntry, MemoryCache
from app.schemas import schemas
from app.services import cache_warmup, stats_cache
from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_is_entry_fresh():
    entry = CacheEntry(payload={}, stored_at=time.time(), etag="123")

    with patch("app.services.cache_warmup.settings") as mock_settings:
        mock_settings.cache_warmup_max_age_seconds = 60
        assert cache_warmup._is_entry_fresh(entry)

        entry.stored_at = time.time() - 61
        assert not cache_warmup._is_entry_fresh(entry)

        mock_settings.cache_warmup_max_age_seconds = 0
        assert cache_warmup._is_entry_fresh(entry)


def test_period_days_from_key():
    assert cache_warmup._period_days_from_key("7d") == 7
    assert cache_warmup._period_days_from_key("30D") == 30
    assert cache_warmup._period_days_from_key("invalid") is None
    assert cache_warmup._period_days_from_key(None) is None


@pytest.mark.asyncio
async def test_warm_cache_disabled():
    with patch("app.services.cache_warmup.settings") as mock_settings:
        mock_settings.cache_warmup_enabled = False
        res = await cache_warmup.warm_cache()
        assert res is None


@pytest.mark.asyncio
async def test_warm_cache_enabled():
    with (
        patch("app.services.cache_warmup.settings") as mock_settings,
        patch("app.services.cache_warmup.get_cache") as mock_get_cache,
        patch("app.services.cache_warmup.async_session") as mock_session_cls,
        patch("app.services.cache_warmup._warm_stats") as mock_warm_stats,
        patch("app.services.cache_warmup._warm_news") as mock_warm_news,
        patch("app.services.cache_warmup.news_cache_version") as mock_news_version,
        patch("app.services.cache_warmup.get_current_tenant", return_value=None),
        patch("app.services.cache_warmup.get_bypass_rls", return_value=False),
    ):
        mock_settings.cache_warmup_enabled = True
        mock_cache = AsyncMock()
        mock_cache.enabled = True
        mock_get_cache.return_value = mock_cache

        mock_db = AsyncMock()
        mock_session_cls.return_value.__aenter__.return_value = mock_db
        mock_news_version.prepare_warmup = AsyncMock()
        steps = []

        def record_step(name):
            async def run(*_args):
                steps.append(f"{name}:start")
                await asyncio.sleep(0)
                steps.append(f"{name}:end")

            return run

        mock_warm_stats.side_effect = record_step("stats")
        mock_news_version.prepare_warmup.side_effect = record_step("prepare_news")
        mock_db.rollback.side_effect = record_step("rollback")
        mock_warm_news.side_effect = record_step("news")

        await cache_warmup.warm_cache()

        mock_warm_stats.assert_awaited_once_with(mock_cache, mock_db)
        mock_news_version.prepare_warmup.assert_awaited_once_with(mock_cache)
        mock_db.rollback.assert_awaited_once()
        mock_warm_news.assert_awaited_once_with(mock_cache, mock_db)
        assert steps == [
            f"{name}:{stage}"
            for name in ("stats", "prepare_news", "rollback", "news")
            for stage in ("start", "end")
        ]


@pytest.mark.asyncio
async def test_warm_stats_for_user():
    mock_cache = AsyncMock()
    mock_cache.enabled = True
    mock_cache.get.return_value = None
    mock_db = AsyncMock()

    with (
        patch(
            "app.services.cache_warmup.stats_cache.get_cached_stats", return_value=None
        ),
        patch(
            "app.services.user.analytics_service.UserAnalyticsService"
        ) as MockAnalyticsService,
        patch("app.repositories.user_repository.UserRepository"),
        patch("app.services.notification_service.NotificationService"),
    ):
        mock_service = MockAnalyticsService.return_value
        mock_service.get_attendance_stats = AsyncMock()
        mock_service.get_grade_stats = AsyncMock()
        mock_service.get_participation_stats = AsyncMock()

        user_id = uuid.uuid4()
        await cache_warmup._warm_stats_for_user(mock_cache, mock_db, user_id, "7d")

        mock_service.get_attendance_stats.assert_called_once()
        mock_service.get_grade_stats.assert_called_once()
        mock_service.get_participation_stats.assert_called_once()


@pytest.mark.asyncio
async def test_warm_news():
    mock_cache = AsyncMock()
    mock_cache.enabled = True
    mock_cache.get.return_value = None
    mock_db = AsyncMock()

    with (
        patch(
            "app.api.news._get_news_list_version",
            AsyncMock(return_value="v1"),
        ),
        patch("app.services.vector_service.VectorService") as MockVectorService,
        patch("app.repositories.unit_of_work.uow_from_session") as mock_uow_factory,
        patch("app.repositories.news_repository.NewsRepository"),
        patch("app.services.news_service.NewsService") as MockNewsService,
    ):
        mock_service = MockNewsService.return_value
        # results: list of (news_obj, l_count, c_count, liked)
        mock_news = MagicMock()
        mock_news.id = uuid.uuid4()
        mock_news.title = "Test News"
        mock_news.content = "Test Content"
        mock_news.title_en = "Test News EN"
        mock_news.content_en = "Test Content EN"
        mock_news.image_url = "http://example.com/image.jpg"
        mock_news.category = "general"
        mock_news.created_at = time.time()
        mock_news.published_at = time.time()
        mock_news.author_id = uuid.uuid4()
        mock_news.is_published = True
        mock_news.tags = []
        mock_news.image_url_optimized = None
        mock_service.list_news = AsyncMock(
            return_value=schemas.PaginatedNews(
                items=[mock_news], has_more=False, next_cursor=None
            )
        )
        mock_service.serialize_news = MagicMock(return_value={})

        await cache_warmup._warm_news(mock_cache, mock_db)

        # Warm-up owns its session, so every collaborator is built over it.
        mock_uow_factory.assert_called_once_with(mock_db)
        MockVectorService.assert_called_once_with(db=mock_db)
        MockNewsService.assert_called_once_with(
            mock_uow_factory.return_value, MockVectorService.return_value
        )
        assert mock_service.list_news.await_args_list == [
            call(limit=20, cursor=None, locale="ru"),
            call(limit=20, cursor=None, locale="en"),
        ]
        expected_keys = [
            generate_cache_key(
                cache_prefix="news:list",
                version="v1",
                locale=locale,
                params={"limit": 20, "cursor": None, "__tenant_id": ""},
            )
            for locale in ("ru", "en")
        ]
        assert [c.args[0] for c in mock_cache.set.await_args_list] == expected_keys
        for c in mock_cache.set.await_args_list:
            assert c.args[1]["has_more"] is False
            assert c.args[1]["next_cursor"] is None


# --------------------------------------------------------------------------- #
# Track C (session 6) additions — early-return guards +                         #
# _warm_stats wrapper + warm_cache backend-disabled/error.                   #
# --------------------------------------------------------------------------- #


@pytest.mark.asyncio
async def test_warm_stats_skips_without_user_ids():
    with (
        patch("app.services.cache_warmup.settings") as ms,
        patch("app.services.cache_warmup._warm_stats_for_user") as warm_user,
    ):
        ms.cache_warmup_stats_user_ids = []
        await cache_warmup._warm_stats(AsyncMock(), AsyncMock())

    warm_user.assert_not_awaited()


@pytest.mark.asyncio
async def test_warm_stats_fans_out_per_user_period():
    cache = AsyncMock()
    db = AsyncMock()
    with (
        patch("app.services.cache_warmup.settings") as ms,
        patch("app.services.cache_warmup._warm_stats_for_user", AsyncMock()) as mwsfu,
    ):
        ms.cache_warmup_stats_user_ids = ("u1", "u2")
        ms.cache_warmup_period_keys = ("30d", "90d")
        await cache_warmup._warm_stats(cache, db)
    assert mwsfu.await_args_list == [
        call(cache, db, user, period, skip_cache=False)
        for user in ("u1", "u2")
        for period in ("30d", "90d")
    ]


@pytest.mark.asyncio
async def test_warm_stats_for_user_skips_when_cached_fresh():
    cache = AsyncMock()
    cache.enabled = True
    db = AsyncMock()
    user_id = uuid.uuid4()
    fresh = CacheEntry(payload={}, stored_at=time.time(), etag="x")
    with (
        patch(
            "app.services.cache_warmup.stats_cache.get_cached_stats",
            AsyncMock(return_value=fresh),
        ) as get_cached_stats,
        patch("app.services.user.analytics_service.UserAnalyticsService") as analytics,
    ):
        await cache_warmup._warm_stats_for_user(cache, db, user_id, "30d")

    get_cached_stats.assert_awaited_once_with(
        cache=cache,
        kind="attendance",
        user_id=user_id,
        period_key="30d",
        skip_cache=False,
    )
    analytics.assert_not_called()


@pytest.mark.asyncio
async def test_warm_news_skips_when_cache_disabled():
    cache = AsyncMock()
    cache.enabled = False
    await cache_warmup._warm_news(cache, AsyncMock())
    cache.set.assert_not_called()


@pytest.mark.asyncio
async def test_warm_cache_skips_when_backend_disabled():
    with (
        patch("app.services.cache_warmup.settings") as ms,
        patch("app.services.cache_warmup.get_cache") as mgc,
        patch("app.services.cache_warmup.async_session") as session_factory,
    ):
        ms.cache_warmup_enabled = True
        backend = MagicMock()
        backend.enabled = False
        mgc.return_value = backend
        await cache_warmup.warm_cache()

    mgc.assert_called_once_with()
    session_factory.assert_not_called()


@pytest.mark.asyncio
async def test_warm_cache_swallows_connection_errors():
    with (
        patch("app.services.cache_warmup.settings") as ms,
        patch("app.services.cache_warmup.get_cache") as mgc,
        patch("app.services.cache_warmup.async_session") as msess,
        patch(
            "app.services.cache_warmup._warm_stats",
            AsyncMock(side_effect=ConnectionError("boom")),
        ) as warm_stats,
        patch("app.services.cache_warmup._warm_news", AsyncMock()) as warm_news,
        patch("app.services.cache_warmup.logger.exception") as log_exception,
    ):
        ms.cache_warmup_enabled = True
        backend = MagicMock()
        backend.enabled = True
        mgc.return_value = backend
        db = AsyncMock()
        msess.return_value.__aenter__.return_value = db
        await cache_warmup.warm_cache()

    warm_stats.assert_awaited_once_with(backend, db)
    warm_news.assert_not_awaited()
    db.rollback.assert_not_awaited()
    log_exception.assert_called_once_with("Cache warmup failed")
    msess.return_value.__aexit__.assert_awaited_once_with(None, None, None)


class _Analytics:
    """Records what the warm-up asks the analytics service for."""

    def __init__(self, db: object, *, failing: str = "") -> None:
        self.db = db
        self.failing = failing
        self.calls: list[tuple[str, object, dict[str, object]]] = []

    def __getattr__(self, name: str):
        async def stats(**kwargs: object) -> None:
            self.calls.append((name, self.db, kwargs))
            if name == self.failing:
                raise OSError("unavailable")

        return stats


async def _warm_one_user(
    cache: MemoryCache, period: str, *, failing: str = "", **options: bool
) -> list[tuple[str, object, dict[str, object]]]:
    built: list[_Analytics] = []

    def build(db: object) -> _Analytics:
        built.append(_Analytics(db, failing=failing))
        return built[-1]

    with patch("app.services.user.analytics_service.UserAnalyticsService", build):
        await cache_warmup._warm_stats_for_user(cache, "db", "u1", period, **options)
    return [call_ for service in built for call_ in service.calls]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("period", "key", "days"),
    [
        ("7d", "7d", 7),
        (" 90D ", "90d", 90),
        ("semester", "semester", 30),
        ("", "default", 30),
    ],
)
async def test_warmup_asks_for_all_three_statistics_of_the_period(period, key, days):
    cache = MemoryCache()

    calls = await _warm_one_user(cache, period)

    expected = {
        "user_id": "u1",
        "period_days": days,
        "period_key": key,
        "cache": cache,
        "skip_cache": False,
    }
    assert calls == [
        ("get_attendance_stats", "db", expected),
        ("get_grade_stats", "db", expected),
        ("get_participation_stats", "db", expected),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("skip_cache", [False, True])
async def test_warmup_leaves_fresh_statistics_of_the_given_cache_alone(skip_cache):
    cache = MemoryCache()
    await cache.set(
        stats_cache.make_stats_cache_key("attendance", "u1", "30d"), {"total": 1}
    )

    calls = await _warm_one_user(cache, "30d", skip_cache=skip_cache)

    assert [name for name, _, _ in calls] == (
        ["get_attendance_stats", "get_grade_stats", "get_participation_stats"]
        if skip_cache
        else []
    )
    assert [kwargs["skip_cache"] for _, _, kwargs in calls] == [True] * len(calls)


@pytest.mark.asyncio
async def test_a_failing_statistic_does_not_stop_the_other_ones():
    calls = await _warm_one_user(MemoryCache(), "30d", failing="get_attendance_stats")

    assert [name for name, _, _ in calls] == [
        "get_attendance_stats",
        "get_grade_stats",
        "get_participation_stats",
    ]


@pytest.mark.parametrize(
    ("max_age", "age", "fresh"),
    [
        (0, 10_000.0, True),
        (1, 1.0, True),
        (1, 1.5, False),
        (60, 60.0, True),
        (60, 60.5, False),
    ],
)
def test_an_entry_is_fresh_up_to_the_configured_age(monkeypatch, max_age, age, fresh):
    monkeypatch.setattr(cache_warmup, "time", SimpleNamespace(time=lambda: 1000.0))
    monkeypatch.setattr(cache_warmup.settings, "cache_warmup_max_age_seconds", max_age)
    entry = CacheEntry(payload={}, stored_at=1000.0 - age, etag="x")

    assert cache_warmup._is_entry_fresh(entry) is fresh


@pytest.mark.asyncio
@pytest.mark.parametrize("asynchronous", [False, True])
async def test_news_warmup_closes_its_vector_service(asynchronous):
    closed: list[str] = []

    async def close_later() -> None:
        closed.append("closed")

    def close_now() -> None:
        closed.append("closed")

    service = SimpleNamespace(close=close_later if asynchronous else close_now)
    cache = MemoryCache()

    with (
        patch("app.repositories.unit_of_work.uow_from_session"),
        patch("app.services.vector_service.VectorService", return_value=service),
        patch("app.services.news_service.NewsService") as news,
    ):
        news.return_value.list_news = AsyncMock(return_value={"items": []})
        await cache_warmup._warm_news(cache, MagicMock())

    assert closed == ["closed"]


@pytest.mark.asyncio
async def test_a_disabled_cache_backend_is_reported(monkeypatch):
    monkeypatch.setattr(cache_warmup.settings, "cache_warmup_enabled", True)
    monkeypatch.setattr(
        cache_warmup, "get_cache", lambda: SimpleNamespace(enabled=False)
    )

    with captured_log_events(cache_warmup) as events:
        await cache_warmup.warm_cache()

    assert events == [
        {
            "event": "Cache warmup requested but cache backend is disabled",
            "log_level": "info",
        }
    ]
