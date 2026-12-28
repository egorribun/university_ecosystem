"""Behaviour tests for stats summary caching, fencing, and validation."""

from __future__ import annotations

import hashlib
from collections.abc import Awaitable, Callable
from unittest.mock import AsyncMock
from uuid import UUID

import pytest

from app.core.config import settings
from app.cqrs.queries import GetStatsHandler, GetStatsQuery
from app.deps.cache import MemoryCache
from app.services.stats_fill_fence import StatsFillFence

_USER_ID = UUID("00000000-0000-0000-0000-000000000101")
_OTHER_USER_ID = UUID("00000000-0000-0000-0000-000000000202")
_HEX_DIGITS = frozenset("0123456789abcdef")


class _RecordingAnalyticsService:
    """In-memory analytics boundary recording every summary request."""

    def __init__(
        self,
        responses: list[dict[str, dict[str, object]]],
        *,
        on_call: Callable[[int], Awaitable[None]] | None = None,
    ) -> None:
        self._responses = responses
        self._on_call = on_call
        self.calls: list[dict[str, object]] = []

    async def get_summary_stats(
        self,
        *,
        user_id: object,
        period_days: object,
        period_key: object,
        kinds: list[str],
    ) -> dict[str, dict[str, object]]:
        index = len(self.calls)
        self.calls.append(
            {
                "user_id": user_id,
                "period_days": period_days,
                "period_key": period_key,
                "kinds": list(kinds),
            }
        )
        if self._on_call is not None:
            await self._on_call(index)
        return self._responses[index]


class _RecordingFillFence:
    """Fence boundary wrapping MemoryCache with optional reserve override."""

    def __init__(
        self,
        cache: MemoryCache,
        *,
        reserve_outcome: bool | None = True,
    ) -> None:
        self._backend = StatsFillFence(cache)
        self._reserve_outcome = reserve_outcome
        self.reserve_calls: list[tuple[str, str, int]] = []
        self.complete_calls: list[tuple[str, str, object, int]] = []

    @property
    def supported(self) -> bool:
        return True

    async def reserve(self, key: str, token: str, ttl: int) -> bool | None:
        self.reserve_calls.append((key, token, ttl))
        if self._reserve_outcome is not True:
            return self._reserve_outcome
        return await self._backend.reserve(key, token, ttl)

    async def complete(
        self, key: str, token: str, payload: object, ttl: int
    ) -> bool | None:
        self.complete_calls.append((key, token, payload, ttl))
        return await self._backend.complete(key, token, payload, ttl)


def _summary_queries(
    *,
    user_id: UUID = _USER_ID,
    period_key: str = "30d",
    period_days: int = 30,
    locale: str = "en",
    skip_cache: bool = False,
    if_none_match: tuple[str | None, str | None, str | None] = (None, None, None),
) -> tuple[GetStatsQuery, GetStatsQuery, GetStatsQuery]:
    return (
        GetStatsQuery(
            kind="attendance",
            user_id=user_id,
            period_key=period_key,
            period_days=period_days,
            locale=locale,
            if_none_match=if_none_match[0],
            skip_cache=skip_cache,
        ),
        GetStatsQuery(
            kind="grades",
            user_id=user_id,
            period_key=period_key,
            period_days=period_days,
            locale=locale,
            if_none_match=if_none_match[1],
            skip_cache=skip_cache,
        ),
        GetStatsQuery(
            kind="participation",
            user_id=user_id,
            period_key=period_key,
            period_days=period_days,
            locale=locale,
            if_none_match=if_none_match[2],
            skip_cache=skip_cache,
        ),
    )


def _etag(canonical_json: bytes) -> str:
    return f'"{hashlib.sha256(canonical_json).hexdigest()}"'


@pytest.mark.asyncio
async def test_summary_refreshes_evicted_hot_entry_with_exact_scope(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "stats_cache_ttl_seconds", 180)
    cache = MemoryCache(default_ttl=300)
    attendance_key = f"stats:attendance:{_USER_ID}:90d"
    grades_key = f"stats:grades:{_USER_ID}:90d"
    participation_key = f"stats:participation:{_USER_ID}:90d"
    await cache.set(attendance_key, {"attended": 10, "total": 12})

    async def evict_attendance(call_index: int) -> None:
        if call_index == 0:
            await cache.invalidate(attendance_key)

    analytics = _RecordingAnalyticsService(
        [
            {"grades": {"average": 4.2}, "participation": {"events": 3}},
            {"attendance": {"attended": 11, "total": 12}},
        ],
        on_call=evict_attendance,
    )
    fence = _RecordingFillFence(cache)
    handler = GetStatsHandler(AsyncMock(), cache, analytics, fill_fence=fence)

    attendance, grades, participation = await handler.handle_summary(
        _summary_queries(period_key="90d", period_days=90)
    )

    assert analytics.calls == [
        {
            "user_id": _USER_ID,
            "period_days": 90,
            "period_key": "90d",
            "kinds": ["grades", "participation"],
        },
        {
            "user_id": _USER_ID,
            "period_days": 90,
            "period_key": "90d",
            "kinds": ["attendance"],
        },
    ]
    assert attendance.payload == {
        "attended": 11,
        "period_key": "90d",
        "period_label": "Last 90 days",
        "total": 12,
    }
    assert attendance.etag == _etag(
        b'{"attended":11,"period_key":"90d","period_label":"Last 90 days","total":12}'
    )
    assert attendance.not_modified is False
    assert grades.payload == {
        "average": 4.2,
        "period_key": "90d",
        "period_label": "Last 90 days",
    }
    assert grades.etag == _etag(
        b'{"average":4.2,"period_key":"90d","period_label":"Last 90 days"}'
    )
    assert participation.payload == {
        "events": 3,
        "period_key": "90d",
        "period_label": "Last 90 days",
    }
    assert participation.etag == _etag(
        b'{"events":3,"period_key":"90d","period_label":"Last 90 days"}'
    )
    assert await cache.get(attendance_key) is None
    assert [(key, ttl) for key, _, ttl in fence.reserve_calls] == [
        (grades_key, 30),
        (participation_key, 30),
    ]
    tokens = {key: token for key, token, _ in fence.reserve_calls}
    assert all(len(tok) == 32 and set(tok) <= _HEX_DIGITS for tok in tokens.values())
    assert fence.complete_calls == [
        (grades_key, tokens[grades_key], {"average": 4.2}, 180),
        (participation_key, tokens[participation_key], {"events": 3}, 180),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("reserve_outcome", [False, None])
async def test_summary_uses_concurrent_cache_entry_when_unreserved(
    monkeypatch: pytest.MonkeyPatch,
    reserve_outcome: bool | None,
) -> None:
    monkeypatch.setattr(settings, "stats_cache_ttl_seconds", 180)
    cache = MemoryCache(default_ttl=300)
    attendance_key = f"stats:attendance:{_USER_ID}:30d"
    grades_key = f"stats:grades:{_USER_ID}:30d"
    participation_key = f"stats:participation:{_USER_ID}:30d"

    async def populate_replacement(_call_index: int) -> None:
        await cache.set(attendance_key, {"attended": 14, "total": 15})
        await cache.set(grades_key, {"average": 4.9})
        await cache.set(participation_key, {"events": 8})

    analytics = _RecordingAnalyticsService(
        [
            {
                "attendance": {"attended": 1, "total": 15},
                "grades": {"average": 2.0},
                "participation": {"events": 0},
            }
        ],
        on_call=populate_replacement,
    )
    fence = _RecordingFillFence(cache, reserve_outcome=reserve_outcome)
    handler = GetStatsHandler(AsyncMock(), cache, analytics, fill_fence=fence)

    attendance, grades, participation = await handler.handle_summary(_summary_queries())

    assert [(key, ttl) for key, _, ttl in fence.reserve_calls] == [
        (attendance_key, 30),
        (grades_key, 30),
        (participation_key, 30),
    ]
    assert fence.complete_calls == []
    assert attendance.payload == {
        "attended": 14,
        "period_key": "30d",
        "period_label": "Last 30 days",
        "total": 15,
    }
    assert attendance.etag == _etag(
        b'{"attended":14,"period_key":"30d","period_label":"Last 30 days","total":15}'
    )
    assert grades.payload == {
        "average": 4.9,
        "period_key": "30d",
        "period_label": "Last 30 days",
    }
    assert grades.etag == _etag(
        b'{"average":4.9,"period_key":"30d","period_label":"Last 30 days"}'
    )
    assert participation.payload == {
        "events": 8,
        "period_key": "30d",
        "period_label": "Last 30 days",
    }
    assert participation.etag == _etag(
        b'{"events":8,"period_key":"30d","period_label":"Last 30 days"}'
    )
    stored_grades = await cache.get(grades_key)
    assert stored_grades is not None
    assert stored_grades.payload == {"average": 4.9}


@pytest.mark.asyncio
async def test_summary_returns_computed_payload_when_unreserved_and_cache_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "stats_cache_ttl_seconds", 180)
    cache = MemoryCache(default_ttl=300)
    analytics = _RecordingAnalyticsService(
        [
            {
                "attendance": {"attended": 7, "total": 10},
                "grades": {"average": 3.8},
                "participation": {"events": 2},
            }
        ]
    )
    fence = _RecordingFillFence(cache, reserve_outcome=False)
    handler = GetStatsHandler(AsyncMock(), cache, analytics, fill_fence=fence)

    attendance, grades, participation = await handler.handle_summary(_summary_queries())

    assert fence.complete_calls == []
    assert attendance.payload == {
        "attended": 7,
        "period_key": "30d",
        "period_label": "Last 30 days",
        "total": 10,
    }
    assert grades.payload == {
        "average": 3.8,
        "period_key": "30d",
        "period_label": "Last 30 days",
    }
    assert participation.payload == {
        "events": 2,
        "period_key": "30d",
        "period_label": "Last 30 days",
    }
    assert await cache.get(f"stats:attendance:{_USER_ID}:30d") is None
    assert await cache.get(f"stats:grades:{_USER_ID}:30d") is None
    assert await cache.get(f"stats:participation:{_USER_ID}:30d") is None


@pytest.mark.asyncio
async def test_summary_commits_reserved_payload_and_serves_warm_validators(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "stats_cache_ttl_seconds", 180)
    cache = MemoryCache(default_ttl=300)
    attendance_key = f"stats:attendance:{_USER_ID}:30d"
    grades_key = f"stats:grades:{_USER_ID}:30d"
    participation_key = f"stats:participation:{_USER_ID}:30d"
    analytics = _RecordingAnalyticsService(
        [
            {
                "attendance": {"attended": 9, "total": 10},
                "grades": {"average": 4.6},
                "participation": {"events": 5},
            }
        ]
    )
    fence = _RecordingFillFence(cache)
    handler = GetStatsHandler(AsyncMock(), cache, analytics, fill_fence=fence)

    first_att, first_grades, first_part = await handler.handle_summary(
        _summary_queries()
    )

    tokens = {key: token for key, token, _ in fence.reserve_calls}
    assert fence.complete_calls == [
        (attendance_key, tokens[attendance_key], {"attended": 9, "total": 10}, 180),
        (grades_key, tokens[grades_key], {"average": 4.6}, 180),
        (participation_key, tokens[participation_key], {"events": 5}, 180),
    ]
    assert first_att.payload == {
        "attended": 9,
        "period_key": "30d",
        "period_label": "Last 30 days",
        "total": 10,
    }
    assert first_att.etag == _etag(
        b'{"attended":9,"period_key":"30d","period_label":"Last 30 days","total":10}'
    )
    stored_att = await cache.get(attendance_key)
    assert stored_att is not None
    assert stored_att.payload == {"attended": 9, "total": 10}

    second_att, second_grades, second_part = await handler.handle_summary(
        _summary_queries(if_none_match=(first_att.etag, None, first_part.etag))
    )

    assert len(analytics.calls) == 1
    assert second_att.not_modified is True
    assert second_att.payload is None
    assert second_att.etag == first_att.etag
    assert second_grades.not_modified is False
    assert second_grades.payload == first_grades.payload
    assert second_grades.etag == first_grades.etag
    assert second_part.not_modified is True
    assert second_part.payload is None
    assert second_part.etag == first_part.etag


@pytest.mark.asyncio
async def test_summary_rereads_cache_when_marker_replaced_before_complete(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "stats_cache_ttl_seconds", 180)
    cache = MemoryCache(default_ttl=300)
    grades_key = f"stats:grades:{_USER_ID}:30d"

    async def displace_grades_marker(_call_index: int) -> None:
        await cache.set(grades_key, {"average": 4.8})

    analytics = _RecordingAnalyticsService(
        [
            {
                "attendance": {"attended": 6, "total": 10},
                "grades": {"average": 2.1},
                "participation": {"events": 1},
            }
        ],
        on_call=displace_grades_marker,
    )
    fence = _RecordingFillFence(cache)
    handler = GetStatsHandler(AsyncMock(), cache, analytics, fill_fence=fence)

    attendance, grades, participation = await handler.handle_summary(_summary_queries())

    assert len(fence.complete_calls) == 3
    assert attendance.payload == {
        "attended": 6,
        "period_key": "30d",
        "period_label": "Last 30 days",
        "total": 10,
    }
    assert grades.payload == {
        "average": 4.8,
        "period_key": "30d",
        "period_label": "Last 30 days",
    }
    assert participation.payload == {
        "events": 1,
        "period_key": "30d",
        "period_label": "Last 30 days",
    }
    stored_grades = await cache.get(grades_key)
    assert stored_grades is not None
    assert stored_grades.payload == {"average": 4.8}


@pytest.mark.asyncio
async def test_summary_localizes_period_label_and_keeps_utf8_etag() -> None:
    cache = MemoryCache(default_ttl=300)
    analytics = _RecordingAnalyticsService(
        [
            {
                "attendance": {"attended": 8, "total": 10},
                "grades": {"average": 4.5},
                "participation": {"events": 4},
            }
        ]
    )
    handler = GetStatsHandler(
        AsyncMock(), cache, analytics, fill_fence=_RecordingFillFence(cache)
    )

    _, grades, _ = await handler.handle_summary(_summary_queries(locale="ru"))

    assert grades.payload == {
        "average": 4.5,
        "period_key": "30d",
        "period_label": "За последние 30 дней",
    }
    expected_json = (
        '{"average":4.5,"period_key":"30d","period_label":"За последние 30 дней"}'
    ).encode()
    assert grades.etag == _etag(expected_json)


@pytest.mark.asyncio
async def test_summary_skip_cache_bypasses_cache_and_fence() -> None:
    cache = MemoryCache(default_ttl=300)
    grades_key = f"stats:grades:{_USER_ID}:30d"
    await cache.set(grades_key, {"average": 1.5})
    analytics = _RecordingAnalyticsService(
        [
            {
                "attendance": {"attended": 5, "total": 5},
                "grades": {"average": 4.7},
                "participation": {"events": 6},
            }
        ]
    )
    fence = _RecordingFillFence(cache)
    handler = GetStatsHandler(AsyncMock(), cache, analytics, fill_fence=fence)

    _, grades, _ = await handler.handle_summary(_summary_queries(skip_cache=True))

    assert analytics.calls == [
        {
            "user_id": _USER_ID,
            "period_days": 30,
            "period_key": "30d",
            "kinds": ["attendance", "grades", "participation"],
        }
    ]
    assert fence.reserve_calls == []
    assert fence.complete_calls == []
    assert grades.payload == {
        "average": 4.7,
        "period_key": "30d",
        "period_label": "Last 30 days",
    }
    stored_grades = await cache.get(grades_key)
    assert stored_grades is not None
    assert stored_grades.payload == {"average": 1.5}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "kind_order",
    [
        ("grades", "attendance", "participation"),
        ("attendance", "participation", "grades"),
        ("attendance", "attendance", "participation"),
        ("attendance", "grades", "grades"),
    ],
)
async def test_summary_rejects_invalid_kind_order_or_duplicates(
    kind_order: tuple[str, str, str],
) -> None:
    cache = MemoryCache(default_ttl=300)
    analytics = _RecordingAnalyticsService([])
    fence = _RecordingFillFence(cache)
    handler = GetStatsHandler(AsyncMock(), cache, analytics, fill_fence=fence)
    base = _summary_queries()
    by_kind = {query.kind: query for query in base}
    queries = (by_kind[kind_order[0]], by_kind[kind_order[1]], by_kind[kind_order[2]])

    with pytest.raises(ValueError, match=r"^Invalid summary kinds$"):
        await handler.handle_summary(queries)

    assert analytics.calls == []
    assert fence.reserve_calls == []
    assert fence.complete_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("index", "field", "value"),
    [
        (1, "user_id", _OTHER_USER_ID),
        (2, "period_key", "90d"),
        (1, "period_days", 90),
        (2, "locale", "ru"),
        (1, "skip_cache", True),
    ],
)
async def test_summary_rejects_mismatched_scope_across_queries(
    index: int,
    field: str,
    value: object,
) -> None:
    cache = MemoryCache(default_ttl=300)
    analytics = _RecordingAnalyticsService([])
    fence = _RecordingFillFence(cache)
    handler = GetStatsHandler(AsyncMock(), cache, analytics, fill_fence=fence)
    queries = list(_summary_queries())
    target = queries[index]
    setattr(target, field, value)

    with pytest.raises(
        ValueError,
        match=r"^Summary queries must share user and representation scope$",
    ):
        await handler.handle_summary((queries[0], queries[1], queries[2]))

    assert analytics.calls == []
    assert fence.reserve_calls == []
    assert fence.complete_calls == []
