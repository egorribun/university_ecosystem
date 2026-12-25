"""Behaviour tests for stats and news cache warm-up isolation and refresh rules."""

from __future__ import annotations

import time
import uuid
from unittest.mock import AsyncMock, patch

import pytest

from app.api.deps.etag import generate_cache_key
from app.core.cache_versioning import news_cache_version
from app.core.tenant import (
    bypass_rls_ctx,
    set_bypass_rls,
    set_current_tenant,
    tenant_id_ctx,
)
from app.deps.cache import BaseCache, CacheEntry, MemoryCache
from app.services import cache_warmup


class _SelectiveFailureCache(MemoryCache):
    """In-memory cache that raises a configured error for selected keys."""

    def __init__(self, failures: dict[str, Exception]) -> None:
        super().__init__()
        self._failures = failures
        self.requested_keys: list[str] = []

    async def get(self, key: str) -> CacheEntry | None:
        self.requested_keys.append(key)
        error = self._failures.get(key)
        if error is not None:
            raise error
        return await super().get(key)


class _RecordingAnalyticsService:
    """Records all statistics calls made during cache warm-up."""

    def __init__(self, db: object) -> None:
        self.db = db
        self.calls: list[tuple[str, dict[str, object]]] = []

    async def get_attendance_stats(
        self,
        *,
        user_id: uuid.UUID | str,
        period_days: int,
        period_key: str,
        cache: BaseCache,
        skip_cache: bool,
    ) -> None:
        self.calls.append(
            (
                "get_attendance_stats",
                {
                    "user_id": user_id,
                    "period_days": period_days,
                    "period_key": period_key,
                    "cache": cache,
                    "skip_cache": skip_cache,
                },
            )
        )

    async def get_grade_stats(
        self,
        *,
        user_id: uuid.UUID | str,
        period_days: int,
        period_key: str,
        cache: BaseCache,
        skip_cache: bool,
    ) -> None:
        self.calls.append(
            (
                "get_grade_stats",
                {
                    "user_id": user_id,
                    "period_days": period_days,
                    "period_key": period_key,
                    "cache": cache,
                    "skip_cache": skip_cache,
                },
            )
        )

    async def get_participation_stats(
        self,
        *,
        user_id: uuid.UUID | str,
        period_days: int,
        period_key: str,
        cache: BaseCache,
        skip_cache: bool,
    ) -> None:
        self.calls.append(
            (
                "get_participation_stats",
                {
                    "user_id": user_id,
                    "period_days": period_days,
                    "period_key": period_key,
                    "cache": cache,
                    "skip_cache": skip_cache,
                },
            )
        )


class _RecordingNewsService:
    """Records news list queries and returns canned payloads per locale."""

    def __init__(
        self,
        uow: object,
        vector_service: object,
        *,
        payloads: dict[str, dict[str, object]],
        fail_locales: set[str] | None = None,
    ) -> None:
        self.uow = uow
        self.vector_service = vector_service
        self._payloads = payloads
        self._fail_locales = fail_locales or set()
        self.calls: list[tuple[int, str | None, str]] = []

    async def list_news(
        self,
        *,
        limit: int,
        cursor: str | None,
        locale: str,
    ) -> dict[str, object]:
        self.calls.append((limit, cursor, locale))
        if locale in self._fail_locales:
            raise OSError("news backend unavailable")
        return self._payloads[locale]


class _SyncCloseVectorService:
    """Vector service double with a synchronous close method."""

    def __init__(self, db: object, events: list[str]) -> None:
        self.db = db
        self._events = events

    def close(self) -> None:
        self._events.append("closed")


class _AsyncCloseVectorService:
    """Vector service double with an asynchronous close method."""

    def __init__(self, db: object, events: list[str]) -> None:
        self.db = db
        self._events = events

    async def close(self) -> None:
        self._events.append("closed")


def _news_cache_key(version: str, locale: str) -> str:
    return generate_cache_key(
        cache_prefix="news:list",
        version=version,
        locale=locale,
        params={"limit": 20, "cursor": None, "__tenant_id": ""},
    )


@pytest.mark.asyncio
async def test_warm_stats_does_nothing_when_no_users_are_configured(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(cache_warmup.settings, "cache_warmup_stats_user_ids", ())
    monkeypatch.setattr(
        cache_warmup.settings, "cache_warmup_period_keys", ("7d", "30d")
    )
    cache = _SelectiveFailureCache({})
    built: list[_RecordingAnalyticsService] = []

    def build_analytics(db: object) -> _RecordingAnalyticsService:
        service = _RecordingAnalyticsService(db)
        built.append(service)
        return service

    with patch(
        "app.services.user.analytics_service.UserAnalyticsService", build_analytics
    ):
        await cache_warmup._warm_stats(cache, AsyncMock())

    assert cache.requested_keys == []
    assert built == []


@pytest.mark.asyncio
async def test_warm_stats_refreshes_missing_and_stale_pairs_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [1_000_000.0]
    monkeypatch.setattr(time, "time", lambda: clock[0])
    monkeypatch.setattr(cache_warmup.settings, "cache_warmup_max_age_seconds", 60)
    user_one = uuid.UUID("11111111-1111-1111-1111-111111111111")
    user_two = "user-two"
    monkeypatch.setattr(
        cache_warmup.settings,
        "cache_warmup_stats_user_ids",
        (user_one, user_two),
    )
    monkeypatch.setattr(
        cache_warmup.settings,
        "cache_warmup_period_keys",
        (" 7D ", "30d"),
    )
    cache = _SelectiveFailureCache({})
    stale_key = "stats:attendance:11111111-1111-1111-1111-111111111111:7d"
    fresh_key = "stats:attendance:user-two:30d"
    await cache.set(stale_key, {"total": 1})
    clock[0] = 1_000_061.0
    await cache.set(fresh_key, {"total": 9})
    clock[0] = 1_000_062.0

    db = AsyncMock()
    built: list[_RecordingAnalyticsService] = []

    def build_analytics(session: object) -> _RecordingAnalyticsService:
        service = _RecordingAnalyticsService(session)
        built.append(service)
        return service

    with patch(
        "app.services.user.analytics_service.UserAnalyticsService", build_analytics
    ):
        await cache_warmup._warm_stats(cache, db)

    assert cache.requested_keys == [
        "stats:attendance:11111111-1111-1111-1111-111111111111:7d",
        "stats:attendance:11111111-1111-1111-1111-111111111111:30d",
        "stats:attendance:user-two:7d",
        "stats:attendance:user-two:30d",
    ]
    assert [service.db for service in built] == [db, db, db]
    all_calls = [call_item for service in built for call_item in service.calls]
    assert all_calls == [
        (
            name,
            {
                "user_id": user_id,
                "period_days": days,
                "period_key": period_key,
                "cache": cache,
                "skip_cache": False,
            },
        )
        for user_id, days, period_key in (
            ("11111111-1111-1111-1111-111111111111", 7, "7d"),
            ("11111111-1111-1111-1111-111111111111", 30, "30d"),
            ("user-two", 7, "7d"),
        )
        for name in (
            "get_attendance_stats",
            "get_grade_stats",
            "get_participation_stats",
        )
    ]
    fresh_entry = await cache.get(fresh_key)
    assert fresh_entry is not None
    assert fresh_entry.payload == {"total": 9}
    assert fresh_entry.stored_at == 1_000_061.0


@pytest.mark.asyncio
@pytest.mark.parametrize("error_type", [RuntimeError, OSError])
async def test_warm_stats_continues_remaining_pairs_when_one_pair_raises(
    monkeypatch: pytest.MonkeyPatch,
    error_type: type[Exception],
) -> None:
    user_one = uuid.UUID("11111111-1111-1111-1111-111111111111")
    user_two = "user-two"
    monkeypatch.setattr(
        cache_warmup.settings,
        "cache_warmup_stats_user_ids",
        (user_one, user_two),
    )
    monkeypatch.setattr(
        cache_warmup.settings,
        "cache_warmup_period_keys",
        ("7d", "30d"),
    )
    failing_key = "stats:attendance:11111111-1111-1111-1111-111111111111:7d"
    cache = _SelectiveFailureCache({failing_key: error_type("cache read failed")})
    db = AsyncMock()
    built: list[_RecordingAnalyticsService] = []

    def build_analytics(session: object) -> _RecordingAnalyticsService:
        service = _RecordingAnalyticsService(session)
        built.append(service)
        return service

    with patch(
        "app.services.user.analytics_service.UserAnalyticsService", build_analytics
    ):
        await cache_warmup._warm_stats(cache, db)

    assert cache.requested_keys == [
        "stats:attendance:11111111-1111-1111-1111-111111111111:7d",
        "stats:attendance:11111111-1111-1111-1111-111111111111:30d",
        "stats:attendance:user-two:7d",
        "stats:attendance:user-two:30d",
    ]
    all_calls = [call_item for service in built for call_item in service.calls]
    assert all_calls == [
        (
            name,
            {
                "user_id": user_id,
                "period_days": days,
                "period_key": period_key,
                "cache": cache,
                "skip_cache": False,
            },
        )
        for user_id, days, period_key in (
            ("11111111-1111-1111-1111-111111111111", 30, "30d"),
            ("user-two", 7, "7d"),
            ("user-two", 30, "30d"),
        )
        for name in (
            "get_attendance_stats",
            "get_grade_stats",
            "get_participation_stats",
        )
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("fresh_locale", "other_locale", "other_initial_state"),
    [
        ("ru", "en", "missing"),
        ("ru", "en", "stale"),
        ("en", "ru", "stale"),
        ("en", "ru", "missing"),
    ],
)
async def test_warm_news_refreshes_only_missing_or_stale_locale(
    monkeypatch: pytest.MonkeyPatch,
    fresh_locale: str,
    other_locale: str,
    other_initial_state: str,
) -> None:
    clock = [1_000_000.0]
    monkeypatch.setattr(time, "time", lambda: clock[0])
    monkeypatch.setattr(cache_warmup.settings, "cache_warmup_max_age_seconds", 60)

    cache = MemoryCache()
    await news_cache_version.prepare_warmup(cache)
    version = await news_cache_version.get_version(cache)
    fresh_key = _news_cache_key(version, fresh_locale)
    other_key = _news_cache_key(version, other_locale)
    kept_payload: dict[str, object] = {
        "items": [{"id": f"kept-{fresh_locale}"}],
        "has_more": False,
        "next_cursor": None,
    }
    fresh_payload: dict[str, object] = {
        "items": [{"id": f"fresh-{other_locale}"}],
        "has_more": False,
        "next_cursor": None,
    }

    if other_initial_state == "stale":
        await cache.set(
            other_key,
            {
                "items": [{"id": f"old-{other_locale}"}],
                "has_more": True,
                "next_cursor": "old-cursor",
            },
        )
    clock[0] = 1_000_061.0
    await cache.set(fresh_key, kept_payload)
    clock[0] = 1_000_062.0

    db = AsyncMock()
    uow_sentinel = object()
    uow_calls: list[object] = []
    vector_events: list[str] = []
    vector_instances: list[_SyncCloseVectorService] = []
    news_instances: list[_RecordingNewsService] = []

    def build_uow(session: object) -> object:
        uow_calls.append(session)
        return uow_sentinel

    def build_vector(*, db: object) -> _SyncCloseVectorService:
        instance = _SyncCloseVectorService(db, vector_events)
        vector_instances.append(instance)
        return instance

    def build_news(uow: object, vector_service: object) -> _RecordingNewsService:
        instance = _RecordingNewsService(
            uow,
            vector_service,
            payloads={"ru": fresh_payload, "en": fresh_payload},
        )
        news_instances.append(instance)
        return instance

    with (
        patch("app.repositories.unit_of_work.uow_from_session", build_uow),
        patch("app.services.vector_service.VectorService", build_vector),
        patch("app.services.news_service.NewsService", build_news),
    ):
        await cache_warmup._warm_news(cache, db)

    assert uow_calls == [db]
    assert [instance.db for instance in vector_instances] == [db]
    assert len(news_instances) == 1
    assert news_instances[0].uow is uow_sentinel
    assert news_instances[0].vector_service is vector_instances[0]
    assert news_instances[0].calls == [(20, None, other_locale)]
    assert vector_events == ["closed"]

    preserved_entry = await cache.get(fresh_key)
    assert preserved_entry is not None
    assert preserved_entry.payload == kept_payload
    assert preserved_entry.stored_at == 1_000_061.0

    updated_entry = await cache.get(other_key)
    assert updated_entry is not None
    assert updated_entry.payload == fresh_payload
    assert updated_entry.stored_at == 1_000_062.0


@pytest.mark.asyncio
async def test_warm_news_makes_no_queries_when_both_locales_are_fresh(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [1_000_061.0]
    monkeypatch.setattr(time, "time", lambda: clock[0])
    monkeypatch.setattr(cache_warmup.settings, "cache_warmup_max_age_seconds", 60)

    cache = MemoryCache()
    await news_cache_version.prepare_warmup(cache)
    version = await news_cache_version.get_version(cache)
    ru_key = _news_cache_key(version, "ru")
    en_key = _news_cache_key(version, "en")
    ru_payload: dict[str, object] = {
        "items": [{"id": "kept-ru"}],
        "has_more": False,
        "next_cursor": None,
    }
    en_payload: dict[str, object] = {
        "items": [{"id": "kept-en"}],
        "has_more": False,
        "next_cursor": None,
    }
    await cache.set(ru_key, ru_payload)
    await cache.set(en_key, en_payload)

    vector_events: list[str] = []
    news_instances: list[_RecordingNewsService] = []

    def build_vector(*, db: object) -> _AsyncCloseVectorService:
        return _AsyncCloseVectorService(db, vector_events)

    def build_news(uow: object, vector_service: object) -> _RecordingNewsService:
        instance = _RecordingNewsService(uow, vector_service, payloads={})
        news_instances.append(instance)
        return instance

    with (
        patch("app.repositories.unit_of_work.uow_from_session", return_value=object()),
        patch("app.services.vector_service.VectorService", build_vector),
        patch("app.services.news_service.NewsService", build_news),
    ):
        await cache_warmup._warm_news(cache, AsyncMock())

    assert len(news_instances) == 1
    assert news_instances[0].calls == []
    assert vector_events == ["closed"]
    ru_entry = await cache.get(ru_key)
    en_entry = await cache.get(en_key)
    assert ru_entry is not None
    assert ru_entry.payload == ru_payload
    assert en_entry is not None
    assert en_entry.payload == en_payload


@pytest.mark.asyncio
async def test_warm_news_closes_vector_service_when_listing_fails() -> None:
    cache = MemoryCache()
    await news_cache_version.prepare_warmup(cache)
    version = await news_cache_version.get_version(cache)
    vector_events: list[str] = []
    news_instances: list[_RecordingNewsService] = []

    def build_vector(*, db: object) -> _SyncCloseVectorService:
        return _SyncCloseVectorService(db, vector_events)

    def build_news(uow: object, vector_service: object) -> _RecordingNewsService:
        instance = _RecordingNewsService(
            uow,
            vector_service,
            payloads={},
            fail_locales={"ru"},
        )
        news_instances.append(instance)
        return instance

    with (
        patch("app.repositories.unit_of_work.uow_from_session", return_value=object()),
        patch("app.services.vector_service.VectorService", build_vector),
        patch("app.services.news_service.NewsService", build_news),
        pytest.raises(OSError, match="news backend unavailable"),
    ):
        await cache_warmup._warm_news(cache, AsyncMock())

    assert len(news_instances) == 1
    assert news_instances[0].calls == [(20, None, "ru")]
    assert vector_events == ["closed"]
    assert await cache.get(_news_cache_key(version, "ru")) is None
    assert await cache.get(_news_cache_key(version, "en")) is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("tenant_id", "bypass_rls"),
    [
        ("00000000-0000-0000-0000-000000000001", False),
        ("", True),
    ],
)
async def test_warm_news_leaves_public_cache_empty_in_scoped_context(
    tenant_id: str,
    bypass_rls: bool,
) -> None:
    cache = MemoryCache()
    await news_cache_version.prepare_warmup(cache)
    version = await news_cache_version.get_version(cache)
    vector_built: list[object] = []
    news_built: list[object] = []

    def build_vector(*, db: object) -> _SyncCloseVectorService:
        instance = _SyncCloseVectorService(db, [])
        vector_built.append(instance)
        return instance

    def build_news(uow: object, vector_service: object) -> _RecordingNewsService:
        instance = _RecordingNewsService(uow, vector_service, payloads={})
        news_built.append(instance)
        return instance

    tenant_token = set_current_tenant(tenant_id)
    bypass_token = set_bypass_rls(bypass_rls)
    try:
        with (
            patch(
                "app.repositories.unit_of_work.uow_from_session", return_value=object()
            ),
            patch("app.services.vector_service.VectorService", build_vector),
            patch("app.services.news_service.NewsService", build_news),
        ):
            await cache_warmup._warm_news(cache, AsyncMock())
    finally:
        tenant_id_ctx.reset(tenant_token)
        bypass_rls_ctx.reset(bypass_token)

    assert vector_built == []
    assert news_built == []
    assert await cache.get(_news_cache_key(version, "ru")) is None
    assert await cache.get(_news_cache_key(version, "en")) is None
