"""Behaviour tests for streaming data-access log CSV exports."""

from __future__ import annotations

import csv
import io
import json
import uuid
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import DataAccessLog, User
from app.services.data_access import export_access_logs_stream

_EXPECTED_HEADER = (
    "created_at,actor_user_id,subject_user_id,resource_type,"
    "resource_id,action,ip_address,user_agent,context\n"
)
_EXPECTED_HEADER_FIELDS = [
    "created_at",
    "actor_user_id",
    "subject_user_id",
    "resource_type",
    "resource_id",
    "action",
    "ip_address",
    "user_agent",
    "context",
]


@contextmanager
def _recorded_statements(db_session: AsyncSession) -> Iterator[list[str]]:
    statements: list[str] = []
    sync_engine = db_session.sync_session.get_bind().engine

    def _capture(
        _conn: object,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _executemany: bool,
    ) -> None:
        statements.append(statement)

    event.listen(sync_engine, "before_cursor_execute", _capture)
    try:
        yield statements
    finally:
        event.remove(sync_engine, "before_cursor_execute", _capture)


def _read_csv_rows(chunks: list[str]) -> list[list[str]]:
    return list(csv.reader(io.StringIO("".join(chunks))))


@pytest.mark.asyncio
@pytest.mark.parametrize("max_rows", [0, -1])
async def test_export_returns_header_without_querying_for_non_positive_cap(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    max_rows: int,
) -> None:
    actor = await user_factory()
    db_session.add(
        DataAccessLog(
            actor_user_id=actor.id,
            resource_type="profile",
            resource_id="ignored",
            action="read",
            created_at=datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC),
        )
    )
    await db_session.flush()

    with _recorded_statements(db_session) as statements:
        chunks = [
            chunk
            async for chunk in export_access_logs_stream(
                db_session,
                actor_user_id=actor.id,
                max_rows=max_rows,
            )
        ]

    assert chunks == [_EXPECTED_HEADER]
    assert len(statements) == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("batch_size", "max_rows", "expected_ids", "expected_queries"),
    [
        (2, 2, ["row-4", "row-3"], 1),
        (2, 3, ["row-4", "row-3", "row-2"], 2),
        (2, 4, ["row-4", "row-3", "row-2", "row-1"], 2),
        (3, 5, ["row-4", "row-3", "row-2", "row-1"], 2),
        (2, 5, ["row-4", "row-3", "row-2", "row-1"], 3),
    ],
)
async def test_export_stops_at_row_cap_with_expected_query_count(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    batch_size: int,
    max_rows: int,
    expected_ids: list[str],
    expected_queries: int,
) -> None:
    actor = await user_factory()
    base_time = datetime(2026, 6, 1, 9, 0, 0, tzinfo=UTC)
    db_session.add_all(
        DataAccessLog(
            actor_user_id=actor.id,
            resource_type="document",
            resource_id=f"row-{index}",
            action="read",
            created_at=base_time + timedelta(hours=index),
        )
        for index in (1, 2, 3, 4)
    )
    await db_session.flush()

    with _recorded_statements(db_session) as statements:
        chunks = [
            chunk
            async for chunk in export_access_logs_stream(
                db_session,
                actor_user_id=actor.id,
                batch_size=batch_size,
                max_rows=max_rows,
            )
        ]

    rows = _read_csv_rows(chunks)
    assert chunks[0] == _EXPECTED_HEADER
    assert rows[0] == _EXPECTED_HEADER_FIELDS
    assert [row[4] for row in rows[1:]] == expected_ids
    assert len(statements) == expected_queries


@pytest.mark.asyncio
async def test_export_pages_tied_timestamps_in_descending_id_order(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    actor = await user_factory()
    newest = datetime(2026, 6, 1, 14, 0, 0, tzinfo=UTC)
    tied = datetime(2026, 6, 1, 13, 0, 0, tzinfo=UTC)
    oldest = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
    seeded = [
        ("tie-low", 101, tied),
        ("oldest", 109, oldest),
        ("tie-high", 105, tied),
        ("newest", 100, newest),
        ("tie-mid", 103, tied),
    ]
    db_session.add_all(
        DataAccessLog(
            id=uuid.UUID(int=numeric_id),
            actor_user_id=actor.id,
            resource_type="grade",
            resource_id=resource_id,
            action="view",
            created_at=created_at,
        )
        for resource_id, numeric_id, created_at in seeded
    )
    await db_session.flush()

    with _recorded_statements(db_session) as statements:
        chunks = [
            chunk
            async for chunk in export_access_logs_stream(
                db_session,
                actor_user_id=actor.id,
                batch_size=2,
                max_rows=10,
            )
        ]

    rows = _read_csv_rows(chunks)
    assert rows[0] == _EXPECTED_HEADER_FIELDS
    assert [row[4] for row in rows[1:]] == [
        "newest",
        "tie-high",
        "tie-mid",
        "tie-low",
        "oldest",
    ]
    assert len(statements) == 3


@pytest.mark.asyncio
async def test_export_applies_inclusive_utc_window_and_user_filters(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
) -> None:
    actor = await user_factory()
    other_actor = await user_factory()
    subject = await user_factory()
    other_subject = await user_factory()
    start_utc = datetime(2026, 6, 1, 10, 0, 0, tzinfo=UTC)
    end_utc = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
    db_session.add_all(
        [
            DataAccessLog(
                actor_user_id=actor.id,
                subject_user_id=subject.id,
                resource_type="profile",
                resource_id="before-window",
                action="read",
                created_at=start_utc - timedelta(seconds=1),
            ),
            DataAccessLog(
                actor_user_id=actor.id,
                subject_user_id=subject.id,
                resource_type="profile",
                resource_id="at-start",
                action="read",
                created_at=start_utc,
            ),
            DataAccessLog(
                actor_user_id=actor.id,
                subject_user_id=None,
                resource_type="profile",
                resource_id="actor-only",
                action="read",
                created_at=start_utc + timedelta(hours=1),
            ),
            DataAccessLog(
                actor_user_id=other_actor.id,
                subject_user_id=subject.id,
                resource_type="profile",
                resource_id="subject-only",
                action="read",
                created_at=start_utc + timedelta(minutes=30),
            ),
            DataAccessLog(
                actor_user_id=actor.id,
                subject_user_id=other_subject.id,
                resource_type="profile",
                resource_id="other-subject",
                action="read",
                created_at=start_utc + timedelta(minutes=45),
            ),
            DataAccessLog(
                actor_user_id=actor.id,
                subject_user_id=subject.id,
                resource_type="profile",
                resource_id="at-end",
                action="read",
                created_at=end_utc,
            ),
            DataAccessLog(
                actor_user_id=actor.id,
                subject_user_id=subject.id,
                resource_type="profile",
                resource_id="after-window",
                action="read",
                created_at=end_utc + timedelta(seconds=1),
            ),
        ]
    )
    await db_session.flush()

    window_chunks = [
        chunk
        async for chunk in export_access_logs_stream(
            db_session,
            start_at=datetime(2026, 6, 1, 10, 0, 0),
            end_at=datetime.fromisoformat("2026-06-01T14:00:00+02:00"),
            actor_user_id=actor.id,
            subject_user_id=subject.id,
        )
    ]
    actor_chunks = [
        chunk
        async for chunk in export_access_logs_stream(
            db_session,
            start_at=start_utc,
            end_at=end_utc,
            actor_user_id=actor.id,
        )
    ]
    subject_chunks = [
        chunk
        async for chunk in export_access_logs_stream(
            db_session,
            start_at=start_utc,
            end_at=end_utc,
            subject_user_id=subject.id,
        )
    ]
    with _recorded_statements(db_session) as empty_statements:
        empty_chunks = [
            chunk
            async for chunk in export_access_logs_stream(
                db_session,
                start_at=end_utc + timedelta(days=1),
            )
        ]

    assert [row[4] for row in _read_csv_rows(window_chunks)[1:]] == [
        "at-end",
        "at-start",
    ]
    assert [row[4] for row in _read_csv_rows(actor_chunks)[1:]] == [
        "at-end",
        "actor-only",
        "other-subject",
        "at-start",
    ]
    assert [row[4] for row in _read_csv_rows(subject_chunks)[1:]] == [
        "at-end",
        "subject-only",
        "at-start",
    ]
    assert empty_chunks == [_EXPECTED_HEADER]
    assert len(empty_statements) == 1


@pytest.mark.asyncio
async def test_export_formats_nullable_fields_and_quoting(
    db_session: AsyncSession,
) -> None:
    moment = datetime(2026, 6, 1, 12, 30, 0, tzinfo=UTC)
    db_session.add_all(
        [
            DataAccessLog(
                actor_user_id=None,
                subject_user_id=None,
                resource_type="audit",
                resource_id=None,
                action="list",
                ip_address=None,
                user_agent=None,
                context=None,
                created_at=moment,
            ),
            DataAccessLog(
                actor_user_id=None,
                subject_user_id=None,
                resource_type="note,entry",
                resource_id='a="quoted"',
                action="read",
                ip_address="192.0.2.10",
                user_agent="browser-agent",
                context={"field": "email"},
                created_at=moment - timedelta(minutes=1),
            ),
            DataAccessLog(
                actor_user_id=None,
                subject_user_id=None,
                resource_type="summary",
                resource_id="empty-context",
                action="export",
                ip_address="198.51.100.4",
                user_agent="cli-agent",
                context={},
                created_at=moment - timedelta(minutes=2),
            ),
        ]
    )
    await db_session.flush()

    rows = _read_csv_rows(
        [chunk async for chunk in export_access_logs_stream(db_session)]
    )

    assert len(rows) == 4
    assert rows[0] == _EXPECTED_HEADER_FIELDS
    assert rows[1][0].startswith("2026-06-01T12:30:00")
    assert rows[1][1:] == ["", "", "audit", "", "list", "", "", ""]
    assert rows[2][0].startswith("2026-06-01T12:29:00")
    assert rows[2][1:8] == [
        "",
        "",
        "note,entry",
        'a="quoted"',
        "read",
        "192.0.2.10",
        "browser-agent",
    ]
    assert json.loads(rows[2][8]) == {"field": "email"}
    assert rows[3][0].startswith("2026-06-01T12:28:00")
    assert rows[3][4] == "empty-context"
    assert rows[3][8] == ""


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw_value", "expected_cell"),
    [
        ("=SUM(1,2)", "'=SUM(1,2)"),
        ("+1+2", "'+1+2"),
        ("-cmd", "'-cmd"),
        ("@handle", "'@handle"),
        ("\uff1dcalc", "'\uff1dcalc"),
        ("\uff0badd", "'\uff0badd"),
        ("\uff0dsub", "'\uff0dsub"),
        ("\uff20at", "'\uff20at"),
        ("\tleading-tab", "leading-tab"),
        ("\rleading-cr", "leading-cr"),
        ("\nleading-lf", "leading-lf"),
        ("plain=value", "plain=value"),
    ],
)
async def test_export_neutralizes_formula_prefixes_in_csv_cells(
    db_session: AsyncSession,
    raw_value: str,
    expected_cell: str,
) -> None:
    db_session.add(
        DataAccessLog(
            actor_user_id=None,
            subject_user_id=None,
            resource_type="cell",
            resource_id=raw_value,
            action="read",
            created_at=datetime(2026, 6, 1, 15, 0, 0, tzinfo=UTC),
        )
    )
    await db_session.flush()

    rows = _read_csv_rows(
        [chunk async for chunk in export_access_logs_stream(db_session)]
    )

    assert len(rows) == 2
    assert rows[1][4] == expected_cell
