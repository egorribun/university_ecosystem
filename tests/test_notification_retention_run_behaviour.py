"""Behaviour tests for stale notification retention cleanup."""

from __future__ import annotations

import datetime as dt
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import UTC
from types import SimpleNamespace
from uuid import UUID

import pytest
from sqlalchemy import event, select, update
from sqlalchemy.engine import Connection, Engine, Result, ScalarResult
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.sql import Executable

from app.models import (
    Notification,
    NotificationDelivery,
    NotificationDeliveryOnce,
    User,
)
from app.services.notifications import cleanup
from app.services.notifications.cleanup import cleanup_stale_notifications
from tests.helpers.log_events import captured_log_events

_LOG_EVENT = "Removed %s notifications and %s deliveries older than %s days"
_UNSUPPORTED_DIALECT_MESSAGE = "Notification retention requires PostgreSQL or SQLite"
_KEEP_ROWCOUNT = object()

Snapshot = tuple[set[UUID], set[UUID], set[UUID]]


class _SessionProxy:
    """Thin boundary wrapper around a real AsyncSession for observing commits."""

    def __init__(
        self,
        session: AsyncSession,
        *,
        on_commit: Callable[[AsyncSession], Awaitable[None]] | None = None,
        before_execute: Callable[[AsyncSession], Awaitable[None]] | None = None,
        forced_rowcount: int | None | object = _KEEP_ROWCOUNT,
        max_scalars: int | None = None,
        forbid_execute: bool = False,
    ) -> None:
        self._session = session
        self._on_commit = on_commit
        self._before_execute = before_execute
        self._forced_rowcount = forced_rowcount
        self._max_scalars = max_scalars
        self._forbid_execute = forbid_execute
        self.scalars_calls = 0
        self.execute_calls = 0
        self.commit_calls = 0

    def get_bind(self) -> Connection | Engine:
        return self._session.get_bind()

    async def scalars(self, statement: Executable) -> ScalarResult[object]:
        self.scalars_calls += 1
        if self._max_scalars is not None and self.scalars_calls > self._max_scalars:
            raise AssertionError("Cleanup loop exceeded expected query count")
        return await self._session.scalars(statement)

    async def execute(
        self, statement: Executable
    ) -> Result[tuple[object, ...]] | SimpleNamespace:
        self.execute_calls += 1
        if self._forbid_execute:
            raise AssertionError("Unexpected database write statement")
        if self._before_execute is not None:
            await self._before_execute(self._session)
        result = await self._session.execute(statement)
        if self._forced_rowcount is not _KEEP_ROWCOUNT:
            return SimpleNamespace(rowcount=self._forced_rowcount)
        return result

    async def commit(self) -> None:
        self.commit_calls += 1
        await self._session.commit()
        if self._on_commit is not None:
            await self._on_commit(self._session)


class _DialectOnlySession:
    """Minimal session reporting an unsupported dialect and failing on any query."""

    def __init__(self, dialect_name: str) -> None:
        self._bind = SimpleNamespace(dialect=SimpleNamespace(name=dialect_name))

    def get_bind(self) -> SimpleNamespace:
        return self._bind

    async def scalars(self, statement: Executable) -> ScalarResult[object]:
        raise AssertionError("Unexpected scalar query for unsupported dialect")

    async def execute(self, statement: Executable) -> SimpleNamespace:
        raise AssertionError("Unexpected execute call for unsupported dialect")

    async def commit(self) -> None:
        raise AssertionError("Unexpected commit call for unsupported dialect")


def _build_notification(
    *,
    notification_id: UUID,
    user_id: UUID,
    created_at: dt.datetime,
    read: bool = False,
    read_at: dt.datetime | None = None,
) -> Notification:
    return Notification(
        id=notification_id,
        user_id=user_id,
        title="Retention item",
        body="Body",
        type="system",
        created_at=created_at,
        read=read,
        read_at=read_at,
    )


def _build_delivery(
    *,
    delivery_id: UUID,
    notification_id: UUID,
    notification_created_at: dt.datetime,
    attempted_at: dt.datetime,
) -> NotificationDelivery:
    return NotificationDelivery(
        id=delivery_id,
        notification_id=notification_id,
        notification_created_at=notification_created_at,
        channel="push",
        status="delivered",
        attempted_at=attempted_at,
    )


def _build_claim(
    *,
    claim_id: UUID,
    notification_id: UUID,
    created_at: dt.datetime,
) -> NotificationDeliveryOnce:
    return NotificationDeliveryOnce(
        id=claim_id,
        notification_id=notification_id,
        channel="push",
        created_at=created_at,
    )


async def _add_in_order(
    session: AsyncSession,
    rows: list[Notification | NotificationDelivery | NotificationDeliveryOnce],
) -> None:
    for row in rows:
        session.add(row)
        await session.flush()
    await session.commit()


async def _read_snapshot(session: AsyncSession) -> Snapshot:
    deliveries = set((await session.scalars(select(NotificationDelivery.id))).all())
    notifications = set((await session.scalars(select(Notification.id))).all())
    claims = set((await session.scalars(select(NotificationDeliveryOnce.id))).all())
    return (deliveries, notifications, claims)


def _normalize_utc(value: dt.datetime) -> dt.datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


@pytest.mark.parametrize(
    "configured_settings",
    [
        SimpleNamespace(),
        SimpleNamespace(notifications_retention_days=0),
        SimpleNamespace(notifications_retention_days=None),
        SimpleNamespace(notifications_retention_days=-5),
    ],
)
async def test_missing_or_non_positive_retention_setting_leaves_rows_untouched(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
    configured_settings: SimpleNamespace,
) -> None:
    now = dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC)
    old_time = dt.datetime(2027, 5, 1, 12, 0, tzinfo=UTC)
    user = await user_factory()
    parent_id = UUID(int=10)
    read_id = UUID(int=11)
    delivery_id = UUID(int=21)
    claim_id = UUID(int=31)
    await _add_in_order(
        db_session,
        [
            _build_notification(
                notification_id=parent_id,
                user_id=user.id,
                created_at=old_time,
                read=False,
            ),
            _build_notification(
                notification_id=read_id,
                user_id=user.id,
                created_at=old_time,
                read=True,
                read_at=old_time,
            ),
            _build_delivery(
                delivery_id=delivery_id,
                notification_id=parent_id,
                notification_created_at=old_time,
                attempted_at=old_time,
            ),
            _build_claim(
                claim_id=claim_id,
                notification_id=UUID(int=91),
                created_at=old_time,
            ),
        ],
    )
    monkeypatch.setattr(cleanup, "settings", configured_settings)

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications(db=db_session, now=now)

    assert result == (0, 0)
    assert events == []
    assert await _read_snapshot(db_session) == (
        {delivery_id},
        {parent_id, read_id},
        {claim_id},
    )


async def test_one_day_retention_removes_only_rows_older_than_cutoff(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC)
    cutoff = dt.datetime(2027, 6, 14, 12, 0, tzinfo=UTC)
    older = cutoff - dt.timedelta(seconds=1)
    user = await user_factory()
    parent_id = UUID(int=40)
    old_read_id = UUID(int=41)
    boundary_read_id = UUID(int=42)
    old_delivery_id = UUID(int=51)
    boundary_delivery_id = UUID(int=52)
    old_claim_id = UUID(int=61)
    boundary_claim_id = UUID(int=62)
    await _add_in_order(
        db_session,
        [
            _build_notification(
                notification_id=parent_id,
                user_id=user.id,
                created_at=older,
                read=False,
            ),
            _build_notification(
                notification_id=old_read_id,
                user_id=user.id,
                created_at=older,
                read=True,
                read_at=older,
            ),
            _build_notification(
                notification_id=boundary_read_id,
                user_id=user.id,
                created_at=cutoff,
                read=True,
                read_at=cutoff,
            ),
            _build_delivery(
                delivery_id=old_delivery_id,
                notification_id=parent_id,
                notification_created_at=older,
                attempted_at=older,
            ),
            _build_delivery(
                delivery_id=boundary_delivery_id,
                notification_id=parent_id,
                notification_created_at=older,
                attempted_at=cutoff,
            ),
            _build_claim(
                claim_id=old_claim_id,
                notification_id=UUID(int=941),
                created_at=older,
            ),
            _build_claim(
                claim_id=boundary_claim_id,
                notification_id=UUID(int=942),
                created_at=cutoff,
            ),
        ],
    )
    monkeypatch.setattr(cleanup, "settings", SimpleNamespace())

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications(
            db=db_session, retention_days=1, now=now
        )

    assert result == (1, 1)
    assert await _read_snapshot(db_session) == (
        {boundary_delivery_id},
        {parent_id, boundary_read_id},
        {boundary_claim_id},
    )
    assert [
        (event["event"], event["log_level"], event["positional_args"])
        for event in events
    ] == [(_LOG_EVENT, "info", (1, 1, 1))]


async def test_owned_session_forwards_retention_days_and_explicit_now(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = dt.datetime(2020, 6, 15, 12, 0, tzinfo=UTC)
    cutoff = dt.datetime(2020, 6, 8, 12, 0, tzinfo=UTC)
    older = cutoff - dt.timedelta(seconds=1)
    user = await user_factory()
    parent_id = UUID(int=70)
    old_read_id = UUID(int=71)
    boundary_read_id = UUID(int=72)
    old_delivery_id = UUID(int=81)
    boundary_delivery_id = UUID(int=82)
    await _add_in_order(
        db_session,
        [
            _build_notification(
                notification_id=parent_id,
                user_id=user.id,
                created_at=older,
                read=False,
            ),
            _build_notification(
                notification_id=old_read_id,
                user_id=user.id,
                created_at=older,
                read=True,
                read_at=older,
            ),
            _build_notification(
                notification_id=boundary_read_id,
                user_id=user.id,
                created_at=cutoff,
                read=True,
                read_at=cutoff,
            ),
            _build_delivery(
                delivery_id=old_delivery_id,
                notification_id=parent_id,
                notification_created_at=older,
                attempted_at=older,
            ),
            _build_delivery(
                delivery_id=boundary_delivery_id,
                notification_id=parent_id,
                notification_created_at=older,
                attempted_at=cutoff,
            ),
        ],
    )
    opened_sessions = 0

    @asynccontextmanager
    async def _open_session() -> AsyncIterator[AsyncSession]:
        nonlocal opened_sessions
        opened_sessions += 1
        yield db_session

    monkeypatch.setattr(
        cleanup,
        "settings",
        SimpleNamespace(
            notifications_retention_days=0,
            notifications_retention_batch_size=10,
        ),
    )
    monkeypatch.setattr(cleanup, "_async_session", _open_session)

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications(retention_days=7, now=now)

    assert opened_sessions == 1
    assert result == (1, 1)
    assert await _read_snapshot(db_session) == (
        {boundary_delivery_id},
        {parent_id, boundary_read_id},
        set(),
    )
    assert [
        (event["event"], event["log_level"], event["positional_args"])
        for event in events
    ] == [(_LOG_EVENT, "info", (1, 1, 7))]


async def test_default_clock_requests_utc_once_for_owned_session(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixed_now = dt.datetime(2020, 6, 15, 12, 0, tzinfo=UTC)
    cutoff = dt.datetime(2020, 6, 8, 12, 0, tzinfo=UTC)
    older = cutoff - dt.timedelta(seconds=1)
    seen_zones: list[dt.tzinfo | None] = []

    class _FixedDateTime(dt.datetime):
        @classmethod
        def now(cls, tz: dt.tzinfo | None = None) -> _FixedDateTime:
            seen_zones.append(tz)
            return cls(
                fixed_now.year,
                fixed_now.month,
                fixed_now.day,
                fixed_now.hour,
                fixed_now.minute,
                fixed_now.second,
                tzinfo=fixed_now.tzinfo,
            )

    user = await user_factory()
    old_read_id = UUID(int=91)
    boundary_read_id = UUID(int=92)
    await _add_in_order(
        db_session,
        [
            _build_notification(
                notification_id=old_read_id,
                user_id=user.id,
                created_at=older,
                read=True,
                read_at=older,
            ),
            _build_notification(
                notification_id=boundary_read_id,
                user_id=user.id,
                created_at=cutoff,
                read=True,
                read_at=cutoff,
            ),
        ],
    )

    @asynccontextmanager
    async def _open_session() -> AsyncIterator[AsyncSession]:
        yield db_session

    monkeypatch.setattr(
        cleanup,
        "dt",
        SimpleNamespace(datetime=_FixedDateTime, timedelta=dt.timedelta),
    )
    monkeypatch.setattr(
        cleanup,
        "settings",
        SimpleNamespace(
            notifications_retention_days=7,
            notifications_retention_batch_size=10,
        ),
    )
    monkeypatch.setattr(cleanup, "_async_session", _open_session)

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications()

    assert seen_zones == [UTC]
    assert result == (1, 0)
    assert await _read_snapshot(db_session) == (set(), {boundary_read_id}, set())
    assert [
        (event["event"], event["log_level"], event["positional_args"])
        for event in events
    ] == [(_LOG_EVENT, "info", (1, 0, 7))]


async def test_unsupported_dialect_raises_exact_error_before_database_work() -> None:
    session = _DialectOnlySession("mysql")

    with pytest.raises(RuntimeError) as exc_info:
        await cleanup_stale_notifications(
            db=session,
            retention_days=30,
            now=dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC),
        )

    assert str(exc_info.value) == _UNSUPPORTED_DIALECT_MESSAGE


async def test_batch_size_one_deletes_rows_in_ascending_id_order(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC)
    cutoff = dt.datetime(2027, 5, 16, 12, 0, tzinfo=UTC)
    oldest = dt.datetime(2027, 5, 11, 12, 0, tzinfo=UTC)
    older = dt.datetime(2027, 5, 14, 12, 0, tzinfo=UTC)
    after_cutoff = dt.datetime(2027, 5, 16, 12, 0, 1, tzinfo=UTC)
    user = await user_factory()

    parent_id = UUID(int=100)
    notif_low_id = UUID(int=101)
    notif_high_id = UUID(int=102)
    delivery_low_id = UUID(int=201)
    delivery_high_id = UUID(int=202)
    live_claim_id = UUID(int=300)
    claim_low_id = UUID(int=301)
    claim_high_id = UUID(int=302)
    boundary_claim_id = UUID(int=303)
    future_claim_id = UUID(int=304)

    # Insert higher IDs first with older timestamps so rowid and timestamp
    # scans both disagree with ascending ID order.
    await _add_in_order(
        db_session,
        [
            _build_notification(
                notification_id=parent_id,
                user_id=user.id,
                created_at=oldest,
                read=False,
            ),
            _build_delivery(
                delivery_id=delivery_high_id,
                notification_id=parent_id,
                notification_created_at=oldest,
                attempted_at=oldest,
            ),
            _build_delivery(
                delivery_id=delivery_low_id,
                notification_id=parent_id,
                notification_created_at=oldest,
                attempted_at=older,
            ),
            _build_notification(
                notification_id=notif_high_id,
                user_id=user.id,
                created_at=oldest,
                read=True,
                read_at=oldest,
            ),
            _build_notification(
                notification_id=notif_low_id,
                user_id=user.id,
                created_at=older,
                read=True,
                read_at=older,
            ),
            _build_claim(
                claim_id=claim_high_id,
                notification_id=UUID(int=901),
                created_at=oldest,
            ),
            _build_claim(
                claim_id=claim_low_id,
                notification_id=UUID(int=902),
                created_at=older,
            ),
            _build_claim(
                claim_id=live_claim_id,
                notification_id=parent_id,
                created_at=oldest,
            ),
            _build_claim(
                claim_id=boundary_claim_id,
                notification_id=UUID(int=903),
                created_at=cutoff,
            ),
            _build_claim(
                claim_id=future_claim_id,
                notification_id=UUID(int=904),
                created_at=after_cutoff,
            ),
        ],
    )

    snapshots: list[Snapshot] = []

    async def _record_commit(session: AsyncSession) -> None:
        snapshots.append(await _read_snapshot(session))

    proxy = _SessionProxy(db_session, on_commit=_record_commit, max_scalars=9)
    monkeypatch.setattr(
        cleanup,
        "settings",
        SimpleNamespace(
            notifications_retention_days=30,
            notifications_retention_batch_size=1,
        ),
    )

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications(db=proxy, retention_days=30, now=now)

    all_notifications = {parent_id, notif_low_id, notif_high_id}
    all_claims = {
        live_claim_id,
        claim_low_id,
        claim_high_id,
        boundary_claim_id,
        future_claim_id,
    }
    kept_claims = {live_claim_id, boundary_claim_id, future_claim_id}

    assert result == (2, 2)
    assert snapshots == [
        ({delivery_high_id}, all_notifications, all_claims),
        (set(), all_notifications, all_claims),
        (set(), all_notifications, all_claims),
        (set(), {parent_id, notif_high_id}, all_claims),
        (set(), {parent_id}, all_claims),
        (set(), {parent_id}, all_claims),
        (set(), {parent_id}, {claim_high_id, *kept_claims}),
        (set(), {parent_id}, kept_claims),
        (set(), {parent_id}, kept_claims),
    ]
    assert [
        (event["event"], event["log_level"], event["positional_args"])
        for event in events
    ] == [(_LOG_EVENT, "info", (2, 2, 30))]


async def test_missing_batch_size_setting_deletes_multiple_rows_per_batch(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC)
    old_time = dt.datetime(2027, 5, 1, 12, 0, tzinfo=UTC)
    user = await user_factory()
    parent_id = UUID(int=110)
    notif_one = UUID(int=111)
    notif_two = UUID(int=112)
    delivery_one = UUID(int=211)
    delivery_two = UUID(int=212)
    claim_one = UUID(int=311)
    claim_two = UUID(int=312)

    await _add_in_order(
        db_session,
        [
            _build_notification(
                notification_id=parent_id,
                user_id=user.id,
                created_at=old_time,
                read=False,
            ),
            _build_delivery(
                delivery_id=delivery_one,
                notification_id=parent_id,
                notification_created_at=old_time,
                attempted_at=old_time,
            ),
            _build_delivery(
                delivery_id=delivery_two,
                notification_id=parent_id,
                notification_created_at=old_time,
                attempted_at=old_time + dt.timedelta(seconds=1),
            ),
            _build_notification(
                notification_id=notif_one,
                user_id=user.id,
                created_at=old_time,
                read=True,
                read_at=old_time,
            ),
            _build_notification(
                notification_id=notif_two,
                user_id=user.id,
                created_at=old_time + dt.timedelta(seconds=1),
                read=True,
                read_at=old_time,
            ),
            _build_claim(
                claim_id=claim_one,
                notification_id=UUID(int=911),
                created_at=old_time,
            ),
            _build_claim(
                claim_id=claim_two,
                notification_id=UUID(int=912),
                created_at=old_time,
            ),
        ],
    )

    snapshots: list[Snapshot] = []

    async def _record_commit(session: AsyncSession) -> None:
        snapshots.append(await _read_snapshot(session))

    proxy = _SessionProxy(db_session, on_commit=_record_commit, max_scalars=6)
    monkeypatch.setattr(
        cleanup,
        "settings",
        SimpleNamespace(notifications_retention_days=30),
    )

    result = await cleanup_stale_notifications(db=proxy, now=now)

    all_notifications = {parent_id, notif_one, notif_two}
    all_claims = {claim_one, claim_two}
    assert result == (2, 2)
    assert proxy.commit_calls == 6
    assert snapshots == [
        (set(), all_notifications, all_claims),
        (set(), all_notifications, all_claims),
        (set(), {parent_id}, all_claims),
        (set(), {parent_id}, all_claims),
        (set(), {parent_id}, set()),
        (set(), {parent_id}, set()),
    ]


async def test_orphan_claim_updated_to_cutoff_before_delete_is_kept(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC)
    cutoff = dt.datetime(2027, 5, 16, 12, 0, tzinfo=UTC)
    older = cutoff - dt.timedelta(seconds=1)
    claim_id = UUID(int=320)
    await _add_in_order(
        db_session,
        [
            _build_claim(
                claim_id=claim_id,
                notification_id=UUID(int=920),
                created_at=older,
            )
        ],
    )
    shifted = False

    async def _shift_to_cutoff(session: AsyncSession) -> None:
        nonlocal shifted
        if not shifted:
            shifted = True
            await session.execute(
                update(NotificationDeliveryOnce)
                .where(NotificationDeliveryOnce.id == claim_id)
                .values(created_at=cutoff)
            )

    proxy = _SessionProxy(
        db_session,
        before_execute=_shift_to_cutoff,
        max_scalars=4,
    )
    monkeypatch.setattr(
        cleanup,
        "settings",
        SimpleNamespace(
            notifications_retention_days=30,
            notifications_retention_batch_size=10,
        ),
    )

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications(db=proxy, retention_days=30, now=now)

    rows = (
        await db_session.execute(
            select(NotificationDeliveryOnce.id, NotificationDeliveryOnce.created_at)
        )
    ).all()
    assert result == (0, 0)
    assert events == []
    assert proxy.execute_calls == 1
    assert proxy.commit_calls == 4
    assert [(row[0], _normalize_utc(row[1])) for row in rows] == [(claim_id, cutoff)]


async def test_none_rowcount_is_counted_as_zero_and_suppresses_log(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC)
    old_time = dt.datetime(2027, 5, 1, 12, 0, tzinfo=UTC)
    user = await user_factory()
    parent_id = UUID(int=130)
    read_id = UUID(int=131)
    delivery_id = UUID(int=231)
    await _add_in_order(
        db_session,
        [
            _build_notification(
                notification_id=parent_id,
                user_id=user.id,
                created_at=old_time,
                read=False,
            ),
            _build_notification(
                notification_id=read_id,
                user_id=user.id,
                created_at=old_time,
                read=True,
                read_at=old_time,
            ),
            _build_delivery(
                delivery_id=delivery_id,
                notification_id=parent_id,
                notification_created_at=old_time,
                attempted_at=old_time,
            ),
        ],
    )
    proxy = _SessionProxy(db_session, forced_rowcount=None, max_scalars=5)
    monkeypatch.setattr(
        cleanup,
        "settings",
        SimpleNamespace(
            notifications_retention_days=30,
            notifications_retention_batch_size=10,
        ),
    )

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications(db=proxy, retention_days=30, now=now)

    assert result == (0, 0)
    assert events == []
    assert proxy.execute_calls == 2
    assert await _read_snapshot(db_session) == (set(), {parent_id}, set())


@pytest.mark.parametrize(
    ("kind", "expected_result"),
    [
        ("delivery", (0, 1)),
        ("notification", (1, 0)),
    ],
)
async def test_single_category_cleanup_emits_info_log(
    db_session: AsyncSession,
    user_factory: Callable[[], Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
    expected_result: tuple[int, int],
) -> None:
    now = dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC)
    old_time = dt.datetime(2027, 5, 1, 12, 0, tzinfo=UTC)
    user = await user_factory()
    if kind == "delivery":
        parent_id = UUID(int=140)
        delivery_id = UUID(int=241)
        await _add_in_order(
            db_session,
            [
                _build_notification(
                    notification_id=parent_id,
                    user_id=user.id,
                    created_at=old_time,
                    read=False,
                ),
                _build_delivery(
                    delivery_id=delivery_id,
                    notification_id=parent_id,
                    notification_created_at=old_time,
                    attempted_at=old_time,
                ),
            ],
        )
        expected_snapshot: Snapshot = (set(), {parent_id}, set())
    else:
        read_id = UUID(int=141)
        await _add_in_order(
            db_session,
            [
                _build_notification(
                    notification_id=read_id,
                    user_id=user.id,
                    created_at=old_time,
                    read=True,
                    read_at=old_time,
                )
            ],
        )
        expected_snapshot = (set(), set(), set())

    monkeypatch.setattr(
        cleanup,
        "settings",
        SimpleNamespace(
            notifications_retention_days=30,
            notifications_retention_batch_size=10,
        ),
    )

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications(
            db=db_session, retention_days=30, now=now
        )

    assert result == expected_result
    assert await _read_snapshot(db_session) == expected_snapshot
    assert [
        (event["event"], event["log_level"], event["positional_args"])
        for event in events
    ] == [(_LOG_EVENT, "info", (*expected_result, 30))]


async def test_empty_database_stops_after_initial_reads_without_writes(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC)
    proxy = _SessionProxy(db_session, max_scalars=3, forbid_execute=True)
    monkeypatch.setattr(
        cleanup,
        "settings",
        SimpleNamespace(
            notifications_retention_days=30,
            notifications_retention_batch_size=10,
        ),
    )

    with captured_log_events(cleanup) as events:
        result = await cleanup_stale_notifications(db=proxy, retention_days=30, now=now)

    assert result == (0, 0)
    assert events == []
    assert proxy.scalars_calls == 3
    assert proxy.execute_calls == 0
    assert proxy.commit_calls == 3


async def test_delivery_batches_delete_in_ascending_id_order_against_time_index(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Use the model DDL (attempted_at, id) index so time order disagrees with id order."""
    now = dt.datetime(2027, 6, 15, 12, 0, tzinfo=UTC)
    oldest = dt.datetime(2027, 5, 11, 12, 0, tzinfo=UTC)
    older = dt.datetime(2027, 5, 14, 12, 0, tzinfo=UTC)
    delivery_low_id = UUID(int=201)
    delivery_high_id = UUID(int=202)
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")

    def _disable_foreign_keys(dbapi_conn: object, _record: object) -> None:
        cursor = dbapi_conn.cursor()
        cursor.execute("PRAGMA foreign_keys=OFF")
        cursor.close()

    event.listen(engine.sync_engine, "connect", _disable_foreign_keys)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Notification.__table__.create)
            await conn.run_sync(NotificationDelivery.__table__.create)
            await conn.run_sync(NotificationDeliveryOnce.__table__.create)
        session_maker = async_sessionmaker(engine, expire_on_commit=False)
        async with session_maker() as session:
            session.add_all(
                [
                    _build_delivery(
                        delivery_id=delivery_high_id,
                        notification_id=UUID(int=100),
                        notification_created_at=oldest,
                        attempted_at=oldest,
                    ),
                    _build_delivery(
                        delivery_id=delivery_low_id,
                        notification_id=UUID(int=100),
                        notification_created_at=oldest,
                        attempted_at=older,
                    ),
                ]
            )
            await session.commit()

            snapshots: list[Snapshot] = []

            async def _record_commit(current: AsyncSession) -> None:
                snapshots.append(await _read_snapshot(current))

            proxy = _SessionProxy(session, on_commit=_record_commit, max_scalars=5)
            monkeypatch.setattr(
                cleanup,
                "settings",
                SimpleNamespace(
                    notifications_retention_days=30,
                    notifications_retention_batch_size=1,
                ),
            )

            result = await cleanup_stale_notifications(
                db=proxy, retention_days=30, now=now
            )

        assert result == (0, 2)
        assert snapshots == [
            ({delivery_high_id}, set(), set()),
            (set(), set(), set()),
            (set(), set(), set()),
            (set(), set(), set()),
            (set(), set(), set()),
        ]
    finally:
        await engine.dispose()
