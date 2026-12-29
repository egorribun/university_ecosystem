"""Behavioral checks closing boundary and query gaps in event image cleanup."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.observability import get_periodic_task_metrics
from app.models import Event, News
from app.services import event_image_cleanup
from app.services.event_image_cleanup import (
    EVENT_IMAGE_PREFIX,
    cleanup_orphan_event_images,
    find_unreferenced_event_images,
    is_referenced,
    reference_tables,
    why_references_cannot_be_trusted,
)
from app.services.storage import StoredObject
from tests.helpers.log_events import captured_log_events

NOW = datetime(2030, 1, 10, 12, 0, tzinfo=UTC)
OLD = NOW - timedelta(hours=30)


def _key_with_part(part: str, extension: str = "jpg") -> str:
    return f"{EVENT_IMAGE_PREFIX}event_{uuid.UUID(int=1)}_{part}.{extension}"


def _event(image_url: str | None) -> Event:
    return Event(
        title="Open day",
        starts_at=NOW + timedelta(days=3),
        ends_at=NOW + timedelta(days=3, hours=1),
        image_url=image_url,
    )


class _Backend:
    def __init__(self, objects: list[StoredObject]) -> None:
        self.objects = objects
        self.deleted: list[str] = []
        self.listed: list[tuple[str, int]] = []

    async def list_objects(self, prefix: str, *, limit: int) -> list[StoredObject]:
        self.listed.append((prefix, limit))
        return self.objects

    async def delete_file(self, file_url: str) -> None:
        self.deleted.append(file_url)


class _NoValues:
    def __aiter__(self) -> _NoValues:
        return self

    async def __anext__(self) -> str:
        raise StopAsyncIteration


def _errors_total() -> float:
    metric = get_periodic_task_metrics("event_image_cleanup")
    return next(
        sample.value
        for family in metric.errors_total.collect()
        for sample in family.samples
        if sample.name == f"{metric.metric_prefix}_errors_total"
    )


class _TextWrapper(sa.types.TypeDecorator[str]):
    impl = sa.Text
    cache_ok = True


class _JsonWrapper(sa.types.TypeDecorator[Any]):
    impl = sa.JSON
    cache_ok = True


class _ExactStringWrapper(sa.types.TypeDecorator[str]):
    impl = sa.String(79)
    cache_ok = True


class _ShortStringWrapper(sa.types.TypeDecorator[str]):
    impl = sa.String(78)
    cache_ok = True


class _EnumWrapper(sa.types.TypeDecorator[str]):
    impl = sa.Enum("a", "b", name="wrapped_kind")
    cache_ok = True


def test_reference_tables_orders_tables_drops_empty_and_unwraps_types() -> None:
    metadata = sa.MetaData()
    sa.Table(
        "zebra",
        metadata,
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("note", sa.Text),
    )
    sa.Table(
        "numbers_only",
        metadata,
        sa.Column("id", sa.Integer, primary_key=True),
    )
    sa.Table(
        "alpha",
        metadata,
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("wrapped_text", _TextWrapper()),
        sa.Column("wrapped_json", _JsonWrapper()),
        sa.Column("wrapped_exact", _ExactStringWrapper()),
        sa.Column("wrapped_short", _ShortStringWrapper()),
        sa.Column("wrapped_enum", _EnumWrapper()),
    )

    found = reference_tables(metadata)

    assert [table.name for table, _columns in found] == ["alpha", "zebra"]
    assert [column.name for column in found[0][1]] == [
        "wrapped_text",
        "wrapped_json",
        "wrapped_exact",
    ]
    assert [column.name for column in found[1][1]] == ["note"]


@pytest.mark.asyncio
async def test_row_text_separates_adjacent_columns_with_a_space(
    db_session: AsyncSession,
) -> None:
    part = "09af" * 8
    key = _key_with_part(part)
    db_session.add(News(title=f"event {part[:16]}", content=f"{part[16:]}.jpg"))
    await db_session.commit()

    unused = await find_unreferenced_event_images(
        db_session,
        _Backend([StoredObject(key, OLD)]),
        cutoff=NOW,
        limit=10,
    )

    assert [item.key for item in unused] == [key]
    assert not await is_referenced(db_session, key)


@pytest.mark.asyncio
async def test_reference_pattern_boundaries_and_disallowed_separators(
    db_session: AsyncSession,
) -> None:
    zero_gap_part = "09af" * 8
    cases: list[tuple[str, str, str, bool]] = [
        ("zero_gap_hex_edges", zero_gap_part, f"event {zero_gap_part}jpg", True),
        ("gap_length_12", f"{2:032x}", f"event {2:032x}{'-' * 12}jpg", True),
        ("non_ascii_space", f"{3:032x}", f"event {3:032x}\u00a0jpg", True),
        ("gap_length_13", f"{4:032x}", f"event {4:032x}{'-' * 13}jpg", False),
        ("hex_33_alpha", f"{5:032x}", f"event {5:032x}a.jpg", False),
        ("hex_33_digit", f"{6:032x}", f"event {6:032x}0.jpg", False),
        ("sep_space", f"{7:032x}", f"event {7:032x} jpg", False),
        ("sep_tab", f"{8:032x}", f"event {8:032x}\tjpg", False),
        ("sep_newline", f"{9:032x}", f"event {9:032x}\njpg", False),
        ("sep_double_quote", f"{10:032x}", f'event {10:032x}"jpg', False),
        ("sep_single_quote", f"{11:032x}", f"event {11:032x}'jpg", False),
        ("sep_lt", f"{12:032x}", f"event {12:032x}<jpg", False),
        ("sep_gt", f"{13:032x}", f"event {13:032x}>jpg", False),
        ("sep_slash", f"{14:032x}", f"event {14:032x}/jpg", False),
        ("ext_gif", f"{15:032x}", f"event {15:032x}.gif", False),
    ]
    key_to_label: dict[str, str] = {}
    objects: list[StoredObject] = []
    expected_unreferenced: set[str] = set()
    for label, part, content, should_keep in cases:
        key = _key_with_part(part)
        key_to_label[key] = label
        objects.append(StoredObject(key, OLD))
        db_session.add(News(title="Note", content=content))
        if not should_keep:
            expected_unreferenced.add(label)
    await db_session.commit()

    unused = await find_unreferenced_event_images(
        db_session,
        _Backend(objects),
        cutoff=NOW,
        limit=50,
    )

    assert {key_to_label[item.key] for item in unused} == expected_unreferenced


@pytest.mark.asyncio
async def test_find_unreferenced_forwards_limit_and_returns_empty() -> None:
    db = MagicMock()
    db.stream_scalars = AsyncMock()
    backend = _Backend([StoredObject(_key_with_part("1" * 32), NOW)])

    result = await find_unreferenced_event_images(
        db,
        backend,
        cutoff=NOW - timedelta(hours=1),
        limit=7,
    )

    assert result == []
    assert backend.listed == [(EVENT_IMAGE_PREFIX, 7)]
    db.stream_scalars.assert_not_awaited()


@pytest.mark.asyncio
async def test_cleanup_without_candidates_avoids_db_queries() -> None:
    db = MagicMock()
    db.scalar = AsyncMock()
    db.stream_scalars = AsyncMock()
    backend = _Backend([StoredObject(_key_with_part("1" * 32), NOW)])

    deleted = await cleanup_orphan_event_images(
        db=db,
        backend=backend,
        now=NOW,
        retention=timedelta(hours=1),
    )

    assert deleted == 0
    db.scalar.assert_not_awaited()
    db.stream_scalars.assert_not_awaited()


@pytest.mark.asyncio
async def test_is_referenced_escapes_like_wildcards(
    db_session: AsyncSession,
) -> None:
    db_session.add(News(title="News", content="x" * 32))
    await db_session.commit()

    assert not await is_referenced(db_session, _key_with_part("%" * 32))


@pytest.mark.asyncio
async def test_double_prefixed_key_is_not_treated_as_canonical(
    db_session: AsyncSession,
) -> None:
    doubled = f"{EVENT_IMAGE_PREFIX}{_key_with_part('1' * 32)}"
    db_session.add(_event(None))
    await db_session.commit()
    backend = _Backend([StoredObject(doubled, OLD)])

    deleted = await cleanup_orphan_event_images(
        db=db_session,
        backend=backend,
        now=NOW,
        retention=timedelta(hours=24),
    )

    assert deleted == 0
    assert backend.deleted == []


@pytest.mark.asyncio
async def test_unsupported_dialect_stops_before_querying_events() -> None:
    session = MagicMock()
    session.get_bind.return_value.dialect.name = "mysql"
    session.scalar = AsyncMock(return_value=uuid.UUID(int=1))

    reason = await why_references_cannot_be_trusted(session)

    assert reason == "unsupported_dialect"
    session.scalar.assert_not_awaited()


@pytest.mark.asyncio
async def test_refused_run_logs_reclaim_command_and_counts_named_metric(
    db_session: AsyncSession,
) -> None:
    backend = _Backend([StoredObject(_key_with_part("1" * 32), OLD)])
    before = _errors_total()

    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_orphan_event_images(
            db=db_session,
            backend=backend,
            now=NOW,
            retention=timedelta(hours=24),
        )

    assert deleted == 0
    assert backend.deleted == []
    assert _errors_total() == before + 1
    assert [
        (e["event"], e["log_level"], e["reason"], e["candidates"], e["command"])
        for e in events
    ] == [
        (
            "event_image_cleanup_refused",
            "warning",
            "no_visible_events",
            1,
            "python -m app.management.reclaim_event_images",
        )
    ]


@pytest.mark.asyncio
async def test_delete_batch_defaults_to_two_hundred() -> None:
    keys = [_key_with_part(f"{index:032x}") for index in range(1, 202)]
    timeline: list[str] = []

    class _TrackingBackend(_Backend):
        async def delete_file(self, file_url: str) -> None:
            timeline.append("delete")
            await super().delete_file(file_url)

    async def _scan(*_args: object, **_kwargs: object) -> _NoValues:
        timeline.append("scan")
        return _NoValues()

    session = MagicMock()
    session.get_bind.return_value.dialect.name = "sqlite"
    session.scalar = AsyncMock(return_value=uuid.UUID(int=1))
    session.stream_scalars = AsyncMock(side_effect=_scan)
    backend = _TrackingBackend([StoredObject(key, OLD) for key in keys])

    deleted = await cleanup_orphan_event_images(
        db=session,
        backend=backend,
        now=NOW,
        retention=timedelta(hours=24),
    )

    assert deleted == 201
    assert backend.deleted == keys
    assert timeline == ["scan", "scan", *(["delete"] * 200), "scan", "delete"]


@pytest.mark.asyncio
async def test_time_budget_stops_just_over_fifteen_seconds_and_reports_remaining(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_DELETE_BATCH", 3)
    clock = [100.0]
    monkeypatch.setattr(event_image_cleanup, "monotonic", lambda: clock[0])
    keys = [_key_with_part(f"{index:032x}") for index in range(1, 5)]

    class _SlowBatchBackend(_Backend):
        async def delete_file(self, file_url: str) -> None:
            await super().delete_file(file_url)
            if len(self.deleted) == 3:
                clock[0] = 115.01

    db_session.add(_event(None))
    await db_session.commit()
    backend = _SlowBatchBackend([StoredObject(key, OLD) for key in keys])

    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_orphan_event_images(
            db=db_session,
            backend=backend,
            now=NOW,
            retention=timedelta(hours=24),
        )

    assert deleted == 3
    assert backend.deleted == keys[:3]
    assert [
        (e["event"], e["log_level"], e.get("count", e.get("remaining"))) for e in events
    ] == [
        ("event_image_orphans_removed", "info", 3),
        ("event_image_cleanup_out_of_time", "warning", 1),
    ]


@pytest.mark.asyncio
async def test_time_budget_counts_time_spent_listing_objects(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [100.0]
    monkeypatch.setattr(event_image_cleanup, "monotonic", lambda: clock[0])
    key = _key_with_part("1" * 32)

    class _SlowListBackend(_Backend):
        async def list_objects(self, prefix: str, *, limit: int) -> list[StoredObject]:
            clock[0] = 115.01
            return await super().list_objects(prefix, limit=limit)

    db_session.add(_event(None))
    await db_session.commit()
    backend = _SlowListBackend([StoredObject(key, OLD)])

    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_orphan_event_images(
            db=db_session,
            backend=backend,
            now=NOW,
            retention=timedelta(hours=24),
        )

    assert deleted == 0
    assert backend.deleted == []
    assert [(e["event"], e["log_level"], e.get("remaining")) for e in events] == [
        ("event_image_cleanup_out_of_time", "warning", 1)
    ]


@pytest.mark.asyncio
async def test_fully_reattached_batch_logs_no_removal_event(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(event_image_cleanup, "_DELETE_BATCH", 1)
    first, second = _key_with_part("1" * 32), _key_with_part("2" * 32)
    db_session.add(_event(None))
    await db_session.commit()

    class _AttachingBackend(_Backend):
        async def delete_file(self, file_url: str) -> None:
            await super().delete_file(file_url)
            db_session.add(_event(f"/api/v1/img/{second}"))
            await db_session.commit()

    backend = _AttachingBackend([StoredObject(first, OLD), StoredObject(second, OLD)])

    with captured_log_events(event_image_cleanup) as events:
        deleted = await cleanup_orphan_event_images(
            db=db_session,
            backend=backend,
            now=NOW,
            retention=timedelta(hours=24),
        )

    assert deleted == 1
    assert backend.deleted == [first]
    assert [(e["event"], e["log_level"], e.get("count")) for e in events] == [
        ("event_image_orphans_removed", "info", 1)
    ]


@pytest.mark.asyncio
async def test_postgresql_queries_cover_retained_tables_and_batching() -> None:
    pg = postgresql.dialect()
    expected_tables = {
        table.name
        for table, _columns in event_image_cleanup._reference_tables("postgresql")
    }
    assert "login_history" in expected_tables
    assert "notification_queue_jobs" in expected_tables

    session = MagicMock()
    session.get_bind.return_value.dialect.name = "postgresql"
    session.scalar = AsyncMock(side_effect=[False, uuid.UUID(int=1)])
    session.stream_scalars = AsyncMock(return_value=_NoValues())

    assert await why_references_cannot_be_trusted(session) is None
    rls_compiled = session.scalar.await_args_list[0].args[0].compile(dialect=pg)
    rls_sql = str(rls_compiled)
    assert rls_sql.count("pg_catalog.row_security_active(") == len(expected_tables)
    assert rls_sql.count(" OR ") == len(expected_tables) - 1
    assert " AND " not in rls_sql
    assert set(rls_compiled.params.values()) == expected_tables

    event_compiled = (
        session.scalar.await_args_list[1]
        .args[0]
        .compile(
            dialect=pg,
            compile_kwargs={"literal_binds": True},
        )
    )
    assert " ".join(str(event_compiled).split()) == (
        "SELECT events.id FROM events LIMIT 1"
    )

    candidate_part = "1" * 32
    await find_unreferenced_event_images(
        session,
        _Backend([StoredObject(_key_with_part(candidate_part), OLD)]),
        cutoff=NOW,
        limit=1,
    )
    assert session.stream_scalars.await_args is not None
    statement = session.stream_scalars.await_args.args[0]
    assert statement.get_execution_options().get("yield_per") == 1000
    search_compiled = statement.compile(dialect=pg)
    search_sql = str(search_compiled)
    assert "DISTINCT" in search_sql
    assert search_sql.count("UNION ALL") == len(expected_tables) - 1
    assert search_sql.count("regexp_matches(") == len(expected_tables)
    assert search_sql.count("unnest(") == len(expected_tables)
    assert "CAST(stored_events.payload AS TEXT)" in search_sql
    search_params = list(search_compiled.params.values())
    assert search_params.count("event") == len(expected_tables)
    assert search_params.count("g") == len(expected_tables)
    assert candidate_part not in search_params
    assert candidate_part not in search_sql

    session.scalar = AsyncMock(return_value=1)
    assert await is_referenced(session, _key_with_part(candidate_part)) is True
    assert session.scalar.await_args is not None
    ref_sql = str(
        session.scalar.await_args.args[0].compile(
            dialect=pg, compile_kwargs={"literal_binds": True}
        )
    )
    assert ref_sql.count("UNION ALL") == len(expected_tables) - 1
    assert "login_history" in ref_sql
    assert "notification_queue_jobs" in ref_sql
    assert ref_sql.endswith(" LIMIT 1")
