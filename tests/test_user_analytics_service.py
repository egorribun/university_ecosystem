"""Behavior and calculation tests for user analytics services.

Pure-function coverage for ``_dt_to_iso`` (mirrors
tests/test_notification_templates_units.py) plus real-DB coverage for the three
stats methods with ``skip_cache=True`` (mirrors the repository-tier recipe:
real ``user_factory()`` ids through all FKs, explicit recent ``created_at``).
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

import app.models as models
from app.core.config import settings
from app.deps.cache import MemoryCache, NullCache
from app.repositories.user_stats_repository import (
    UserAttendanceRow,
    UserGradeRow,
    UserSummaryRows,
)
from app.schemas.dtos.analytics import ParticipationStatsDTO
from app.services import stats_cache
from app.services.user import analytics_service as analytics_module
from app.services.user.analytics_service import UserAnalyticsService


@pytest.fixture
def svc(db_session: AsyncSession) -> UserAnalyticsService:
    return UserAnalyticsService(db_session)


# ---------------------------------------------------------------------------
# _dt_to_iso
# ---------------------------------------------------------------------------


def test_dt_to_iso_none_returns_empty(svc):
    assert svc._dt_to_iso(None) == ""


def test_dt_to_iso_naive_coerced_to_utc(svc):
    naive = datetime(2026, 6, 1, 12, 0, 0)
    assert svc._dt_to_iso(naive) == "2026-06-01T12:00:00+00:00"


def test_dt_to_iso_aware_converted_to_utc(svc):
    aware = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
    assert svc._dt_to_iso(aware) == "2026-06-01T12:00:00+00:00"


# ---------------------------------------------------------------------------
# Real-DB fixtures
# ---------------------------------------------------------------------------


async def _add_attended_event(
    db: AsyncSession,
    user_id: uuid.UUID,
    *,
    title: str = "Event",
    event_type: str | None = "workshop",
    hours_ago: int = 2,
) -> models.Event:
    """Event in the recent past (inside any period window) + attendance row."""
    now = datetime.now(UTC)
    starts = now - timedelta(hours=hours_ago)
    event = models.Event(
        title=title,
        event_type=event_type,
        starts_at=starts,
        ends_at=starts + timedelta(hours=1),
        created_by=user_id,
        is_active=True,
        created_at=now,
    )
    db.add(event)
    await db.flush()
    attendance = models.EventAttendance(
        event_id=event.id,
        user_id=user_id,
        qr_secret="qr-secret",  # pragma: allowlist secret
        qr_hmac="qr-hmac",  # pragma: allowlist secret
        registered_at=now,
    )
    db.add(attendance)
    await db.flush()
    return event


async def _add_grade(
    db: AsyncSession,
    student_id: uuid.UUID,
    *,
    score: float,
    subject: str = "Math",
    days_ago: float = 1,
) -> models.Grade:
    grade = models.Grade(
        student_id=student_id,
        subject=subject,
        score=score,
        created_at=datetime.now(UTC) - timedelta(days=days_ago),
    )
    db.add(grade)
    await db.flush()
    return grade


# ---------------------------------------------------------------------------
# get_attendance_stats
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_attendance_stats_empty(svc, user_factory):
    user = await user_factory()
    result = await svc.get_attendance_stats(
        user_id=user.id, period_days=30, skip_cache=True
    )
    assert result["percent"] == 0.0
    assert result["present"] == 0
    assert result["total"] == 0
    assert result["recent"] == []


@pytest.mark.asyncio
async def test_attendance_stats_with_recent_events(svc, db_session, user_factory):
    user = await user_factory()
    await _add_attended_event(db_session, user.id, title="Lecture A")
    await _add_attended_event(db_session, user.id, title="Lecture B", hours_ago=4)

    result = await svc.get_attendance_stats(
        user_id=user.id, period_days=30, skip_cache=True
    )
    assert result["percent"] == 100.0
    assert result["present"] == 2
    assert result["total"] == 2
    assert result["trend"] == 100.0
    courses = {item["course"] for item in result["recent"]}
    assert courses == {"Lecture A", "Lecture B"}
    assert all(item["status"] == "present" for item in result["recent"])


@pytest.mark.asyncio
async def test_attendance_percent_counts_events_without_registration(
    svc, db_session, user_factory
):
    user = await user_factory()
    other = await user_factory()
    await _add_attended_event(db_session, user.id, title="Mine")
    await _add_attended_event(db_session, other.id, title="Not mine")

    result = await svc.get_attendance_stats(
        user_id=user.id, period_days=30, skip_cache=True
    )
    assert result["present"] == 1
    assert result["total"] == 2
    assert result["percent"] == 50.0
    assert [item["course"] for item in result["recent"]] == ["Mine"]


@pytest.mark.asyncio
async def test_attendance_stats_returns_cached_payload(svc, user_factory, monkeypatch):
    user = await user_factory()
    sentinel = {"percent": 42.0, "cached": True}
    monkeypatch.setattr(
        stats_cache,
        "get_cached_stats",
        AsyncMock(return_value=SimpleNamespace(payload=sentinel)),
    )
    result = await svc.get_attendance_stats(
        user_id=user.id,
        period_days=30,
        cache=MemoryCache(default_ttl=60),
        skip_cache=False,
    )
    assert result is sentinel


# ---------------------------------------------------------------------------
# get_grade_stats
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_grade_stats_average_trend_and_recent(svc, db_session, user_factory):
    user = await user_factory()
    await _add_grade(db_session, user.id, score=4, subject="Math", days_ago=1)
    await _add_grade(db_session, user.id, score=5, subject="Physics", days_ago=2)
    # Previous window (31-60 days ago).
    await _add_grade(db_session, user.id, score=3, subject="Old", days_ago=40)

    result = await svc.get_grade_stats(user_id=user.id, period_days=30, skip_cache=True)
    assert result["total_grades"] == 2
    assert result["average"] == pytest.approx(4.5)
    assert result["trend"] == pytest.approx(1.5)
    assert result["scale"] == "5"
    assert [item["course"] for item in result["recent"]] == ["Math", "Physics"]
    assert result["recent"][0]["score"] == 4.0
    assert result["recent"][0]["max"] is None


@pytest.mark.asyncio
async def test_grade_stats_detects_100_scale(svc, db_session, user_factory):
    user = await user_factory()
    await _add_grade(db_session, user.id, score=87, subject="Chemistry")
    result = await svc.get_grade_stats(user_id=user.id, period_days=30, skip_cache=True)
    assert result["scale"] == "100"
    assert result["average"] == pytest.approx(87.0)


@pytest.mark.asyncio
async def test_grade_stats_limits_recent_to_five(svc, db_session, user_factory):
    user = await user_factory()
    for index in range(7):
        await _add_grade(db_session, user.id, score=4, days_ago=index + 1)
    result = await svc.get_grade_stats(user_id=user.id, period_days=30, skip_cache=True)
    assert result["total_grades"] == 7
    assert len(result["recent"]) == 5


@pytest.mark.asyncio
async def test_grade_stats_ignores_other_students(svc, db_session, user_factory):
    user = await user_factory()
    other = await user_factory()
    await _add_grade(db_session, other.id, score=5)
    result = await svc.get_grade_stats(user_id=user.id, period_days=30, skip_cache=True)
    assert result["total_grades"] == 0
    assert result["average"] == 0.0
    assert result["recent"] == []


@pytest.mark.asyncio
async def test_grade_stats_handles_zero_score(svc, db_session, user_factory):
    user = await user_factory()
    await _add_grade(db_session, user.id, score=0)
    result = await svc.get_grade_stats(user_id=user.id, period_days=30, skip_cache=True)
    assert result["total_grades"] == 1
    assert result["average"] == 0.0


@pytest.mark.asyncio
async def test_grade_stats_returns_cached_payload(svc, user_factory, monkeypatch):
    user = await user_factory()
    sentinel = {"average": 5.0, "cached": True}
    monkeypatch.setattr(
        stats_cache,
        "get_cached_stats",
        AsyncMock(return_value=SimpleNamespace(payload=sentinel)),
    )
    result = await svc.get_grade_stats(
        user_id=user.id,
        period_days=30,
        cache=MemoryCache(default_ttl=60),
        skip_cache=False,
    )
    assert result is sentinel


@pytest.mark.asyncio
async def test_computed_stats_are_written_to_cache(svc, user_factory, monkeypatch):
    from app.core.config import settings
    from app.deps.cache import MemoryCache

    user = await user_factory()
    cache = MemoryCache(default_ttl=60)
    read = AsyncMock(wraps=svc.stats_repo.get_grades)
    monkeypatch.setattr(svc.stats_repo, "get_grades", read)
    result = await svc.get_grade_stats(user_id=user.id, period_days=7, cache=cache)
    key = stats_cache.make_stats_cache_key("grades", user.id, "7d")
    entry = await cache.get(key)
    assert entry is not None and entry.payload == result
    assert entry.ttl_seconds == float(settings.stats_cache_ttl_seconds)
    again = await svc.get_grade_stats(user_id=user.id, period_days=7, cache=cache)
    assert again == result
    read.assert_awaited_once()


# ---------------------------------------------------------------------------
# get_participation_stats
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_participation_stats_with_events(svc, db_session, user_factory):
    user = await user_factory()
    await _add_attended_event(
        db_session, user.id, title="Hackathon", event_type="hackathon"
    )

    result = await svc.get_participation_stats(
        user_id=user.id, period_days=30, skip_cache=True
    )
    assert result["events"] == 1
    assert result["hours"] == 1.0
    assert result["groups"] == 1
    assert result["trend"] == 1
    assert result["recent"][0]["title"] == "Hackathon"
    assert result["recent"][0]["role"] == "hackathon"


@pytest.mark.asyncio
async def test_participation_stats_empty(svc, user_factory):
    user = await user_factory()
    result = await svc.get_participation_stats(
        user_id=user.id, period_days=30, skip_cache=True
    )
    assert result["events"] == 0
    assert result["recent"] == []


@pytest.mark.asyncio
async def test_participation_stats_returns_cached_payload(
    svc, user_factory, monkeypatch
):
    user = await user_factory()
    sentinel = {"events": 9, "cached": True}
    monkeypatch.setattr(
        stats_cache,
        "get_cached_stats",
        AsyncMock(return_value=SimpleNamespace(payload=sentinel)),
    )
    result = await svc.get_participation_stats(
        user_id=user.id,
        period_days=30,
        cache=MemoryCache(default_ttl=60),
        skip_cache=False,
    )
    assert result is sentinel


class _UnsupportedMemoryCache(MemoryCache):
    """Enabled cache subclass rejected by StatsFillFence."""


class _StubStatsRepository:
    def __init__(
        self,
        *,
        attendance: list[UserAttendanceRow] | None = None,
        grades: list[UserGradeRow] | None = None,
        participation: list[ParticipationStatsDTO] | None = None,
        fail_if_called: bool = False,
    ) -> None:
        self._attendance = attendance or []
        self._grades = grades or []
        self._participation = participation or []
        self._fail_if_called = fail_if_called
        self.calls = 0

    async def get_attendance_stats_raw(
        self,
        _user_id: uuid.UUID | str,
        _window_start: datetime,
        _previous_start: datetime,
        _now: datetime,
    ) -> list[UserAttendanceRow]:
        if self._fail_if_called:
            raise AssertionError("repository must not be called on a cache hit")
        self.calls += 1
        return list(self._attendance)

    async def get_grades(
        self,
        _user_id: uuid.UUID | str,
        _start_date: datetime,
        _end_date: datetime,
    ) -> list[UserGradeRow]:
        if self._fail_if_called:
            raise AssertionError("repository must not be called on a cache hit")
        self.calls += 1
        return list(self._grades)

    async def get_participation_stats_raw(
        self,
        *,
        user_id: uuid.UUID | str,
        window_start: datetime,
        now: datetime,
    ) -> list[ParticipationStatsDTO]:
        del user_id, window_start, now
        if self._fail_if_called:
            raise AssertionError("repository must not be called on a cache hit")
        self.calls += 1
        return list(self._participation)

    async def get_summary_rows(
        self,
        user_id: uuid.UUID | str,
        window_start: datetime,
        previous_start: datetime,
        now: datetime,
        *,
        kinds: frozenset[str],
    ) -> UserSummaryRows:
        del user_id, window_start, previous_start, now, kinds
        if self._fail_if_called:
            raise AssertionError("repository must not be called")
        self.calls += 1
        return UserSummaryRows(
            attendance=list(self._attendance),
            grades=list(self._grades),
            participation=list(self._participation),
        )


def _service_with_repo(repo: _StubStatsRepository) -> UserAnalyticsService:
    service = UserAnalyticsService(None)
    service.stats_repo = repo
    return service


@pytest.mark.asyncio
async def test_disabled_cache_passes_resolved_period_key_to_compute() -> None:
    service = _service_with_repo(_StubStatsRepository())
    result = await service.get_grade_stats(
        user_id=uuid.uuid4(),
        period_days=30,
        period_key="  Custom  ",
        cache=NullCache(),
    )
    assert result["period_key"] == "custom"


@pytest.mark.asyncio
async def test_unsupported_fence_cache_passes_resolved_period_key_to_compute() -> None:
    service = _service_with_repo(_StubStatsRepository())
    result = await service.get_grade_stats(
        user_id=uuid.uuid4(),
        period_days=30,
        period_key="  Quarter  ",
        cache=_UnsupportedMemoryCache(default_ttl=60),
    )
    assert result["period_key"] == "quarter"


@pytest.mark.asyncio
async def test_cached_lookup_uses_explicit_cache_user_and_period_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_id = uuid.uuid4()
    explicit_cache = MemoryCache(default_ttl=60)
    global_cache = MemoryCache(default_ttl=60)
    expected = {"average": 4.75, "period_key": "quarter"}
    wrong_global = {"average": 1.0, "period_key": "global"}
    wrong_user = {"average": 2.0, "period_key": "wrong-user"}
    wrong_period = {"average": 3.0, "period_key": "default"}

    await explicit_cache.set(
        stats_cache.make_stats_cache_key("grades", user_id, "quarter"), expected
    )
    await global_cache.set(
        stats_cache.make_stats_cache_key("grades", user_id, "quarter"), wrong_global
    )
    await explicit_cache.set(
        stats_cache.make_stats_cache_key("grades", "None", "quarter"), wrong_user
    )
    await explicit_cache.set(
        stats_cache.make_stats_cache_key("grades", user_id, "default"), wrong_period
    )

    monkeypatch.setattr(stats_cache, "get_cache", lambda: global_cache)
    monkeypatch.setattr(analytics_module, "get_cache", lambda: global_cache)

    repo = _StubStatsRepository(fail_if_called=True)
    service = _service_with_repo(repo)
    result = await service.get_grade_stats(
        user_id=user_id,
        period_days=30,
        period_key="  QUARTER ",
        cache=explicit_cache,
    )
    assert result == expected
    assert repo.calls == 0


def test_attendance_recent_tie_break_never_compares_row_objects(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "campus_timezone", "UTC")
    now = datetime(2026, 9, 30, 12, 0, tzinfo=UTC)
    window_start = now - timedelta(days=30)
    previous_start = window_start - timedelta(days=30)
    shared_start = datetime(2026, 9, 29, 9, 0, tzinfo=UTC)
    rows = [
        UserAttendanceRow(
            starts_at=shared_start,
            title="First Registered",
            registered_at=datetime(2026, 9, 28, 10, 0, tzinfo=UTC),
            is_registered=True,
        ),
        UserAttendanceRow(
            starts_at=shared_start,
            title="Second Registered",
            registered_at=datetime(2026, 9, 29, 10, 0, tzinfo=UTC),
            is_registered=True,
        ),
    ]
    service = _service_with_repo(_StubStatsRepository())
    payload = service._attendance_payload(
        rows,
        now=now,
        window_start=window_start,
        previous_start=previous_start,
        cache_period_key="30d",
    )
    assert [item["course"] for item in payload["recent"]] == [
        "First Registered",
        "Second Registered",
    ]


def test_attendance_recent_orders_by_event_start_time(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "campus_timezone", "UTC")
    now = datetime(2026, 9, 30, 12, 0, tzinfo=UTC)
    window_start = now - timedelta(days=30)
    previous_start = window_start - timedelta(days=30)
    rows = [
        UserAttendanceRow(
            starts_at=datetime(2026, 9, 29, 10, 0, tzinfo=UTC),
            title="Newest Event",
            registered_at=datetime(2026, 9, 1, 8, 0, tzinfo=UTC),
            is_registered=True,
        ),
        *[
            UserAttendanceRow(
                starts_at=datetime(2026, 9, 24 - index, 10, 0, tzinfo=UTC),
                title=f"Earlier Event {index}",
                registered_at=datetime(2026, 9, 25 + index, 8, 0, tzinfo=UTC),
                is_registered=True,
            )
            for index in range(5)
        ],
    ]
    service = _service_with_repo(_StubStatsRepository())
    payload = service._attendance_payload(
        rows,
        now=now,
        window_start=window_start,
        previous_start=previous_start,
        cache_period_key="30d",
    )
    assert [item["course"] for item in payload["recent"]] == [
        "Newest Event",
        "Earlier Event 0",
        "Earlier Event 1",
        "Earlier Event 2",
        "Earlier Event 3",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("campus_timezone", "now", "event_starts_at"),
    [
        (
            "Pacific/Kiritimati",
            datetime(2026, 9, 30, 11, 0, tzinfo=UTC),
            datetime(2026, 9, 30, 10, 30, tzinfo=UTC),
        ),
        (
            "Pacific/Niue",
            datetime(2026, 9, 30, 0, 30, tzinfo=UTC),
            datetime(2026, 9, 28, 12, 0, tzinfo=UTC),
        ),
    ],
)
async def test_attendance_streak_anchor_uses_campus_timezone_not_host_timezone(
    monkeypatch: pytest.MonkeyPatch,
    campus_timezone: str,
    now: datetime,
    event_starts_at: datetime,
) -> None:
    monkeypatch.setattr(settings, "campus_timezone", campus_timezone)
    window_start = now - timedelta(days=30)
    previous_start = window_start - timedelta(days=30)
    rows = [
        UserAttendanceRow(
            starts_at=event_starts_at,
            title="Timezone Event",
            registered_at=event_starts_at,
            is_registered=True,
        )
    ]
    service = _service_with_repo(_StubStatsRepository())
    payload = service._attendance_payload(
        rows,
        now=now,
        window_start=window_start,
        previous_start=previous_start,
        cache_period_key="30d",
    )
    assert payload["streak_days"] == 1


def test_participation_includes_window_start_boundary_and_empty_title() -> None:
    window_start = datetime(2026, 9, 1, 12, 0, tzinfo=UTC)
    row = ParticipationStatsDTO(
        event_id=uuid.uuid4(),
        title="",
        event_type="workshop",
        starts_at=window_start,
        ends_at=window_start + timedelta(hours=1),
    )
    service = _service_with_repo(_StubStatsRepository())
    payload = service._participation_payload(
        [row],
        window_start=window_start,
        cache_period_key="30d",
    )
    assert payload["events"] == 1
    assert payload["hours"] == 1.0
    assert payload["trend"] == 1
    assert payload["recent"] == [
        {
            "title": "",
            "date": "2026-09-01T12:00:00+00:00",
            "role": "workshop",
        }
    ]


@pytest.mark.asyncio
async def test_get_summary_stats_rejects_unknown_kind_with_exact_message() -> None:
    repo = _StubStatsRepository(fail_if_called=True)
    service = _service_with_repo(repo)
    with pytest.raises(ValueError) as exc_info:
        await service.get_summary_stats(
            user_id=uuid.uuid4(),
            period_days=30,
            period_key="30d",
            kinds=("attendance", "unknown"),
        )
    assert str(exc_info.value) == "Unknown summary kind"
    assert repo.calls == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("period_days", "period_key", "expected_period_key"),
    [
        (30, "  Quarter ", "quarter"),
        (14, None, "14d"),
    ],
)
async def test_get_summary_stats_propagates_resolved_period_key_to_every_section(
    period_days: int,
    period_key: str | None,
    expected_period_key: str,
) -> None:
    service = _service_with_repo(_StubStatsRepository())
    result = await service.get_summary_stats(
        user_id=uuid.uuid4(),
        period_days=period_days,
        period_key=period_key,
        kinds=("attendance", "grades", "participation"),
    )
    assert set(result) == {"attendance", "grades", "participation"}
    assert result["attendance"]["period_key"] == expected_period_key
    assert result["grades"]["period_key"] == expected_period_key
    assert result["participation"]["period_key"] == expected_period_key
