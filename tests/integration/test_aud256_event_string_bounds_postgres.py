"""Check that PostgreSQL bounds Event text columns with named length CHECK constraints."""

from __future__ import annotations

import os
from datetime import UTC, datetime

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Event

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        os.getenv("RUN_INTEGRATION_TESTS") != "1",
        reason="Set RUN_INTEGRATION_TESTS=1 for PostgreSQL event string coverage",
    ),
]

_EVENT_VARCHAR_FIELDS = (
    ("title", 512),
    ("title_en", 512),
    ("location", 512),
    ("location_en", 512),
    ("event_type", 128),
    ("event_type_en", 128),
    ("speaker", 512),
    ("image_url", 2048),
)


def _assert_postgresql(db_session: AsyncSession) -> None:
    assert db_session.get_bind().dialect.name == "postgresql"


def _event(field: str, value: str) -> Event:
    record = Event(
        title="AUD-256 migrated-column probe",
        starts_at=datetime(2035, 1, 1, 10, tzinfo=UTC),
        ends_at=datetime(2035, 1, 1, 11, tzinfo=UTC),
    )
    setattr(record, field, value)
    return record


@pytest.mark.asyncio
async def test_migrated_event_columns_are_unbounded_varchar(
    db_session: AsyncSession,
) -> None:
    """The bound is a CHECK constraint; the column type keeps no length."""
    _assert_postgresql(db_session)
    result = await db_session.execute(
        text(
            """
            SELECT column_name, data_type, character_maximum_length
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'events'
              AND column_name IN (
                  'title', 'title_en', 'location', 'location_en',
                  'event_type', 'event_type_en', 'speaker', 'image_url'
              )
            """
        )
    )
    actual = {
        row["column_name"]: (row["data_type"], row["character_maximum_length"])
        for row in result.mappings()
    }
    expected = {
        field: ("character varying", None) for field, _ in _EVENT_VARCHAR_FIELDS
    }
    assert actual == expected


@pytest.mark.asyncio
async def test_event_columns_carry_one_length_check_each(
    db_session: AsyncSession,
) -> None:
    _assert_postgresql(db_session)
    result = await db_session.execute(
        text(
            """
            SELECT conname, pg_get_constraintdef(oid) AS definition, convalidated
            FROM pg_constraint
            WHERE conrelid = 'events'::regclass
              AND conname LIKE 'ck\\_events\\_%\\_max\\_length'
            """
        )
    )
    actual = {
        row["conname"]: (row["definition"], row["convalidated"])
        for row in result.mappings()
    }
    assert actual == {
        f"ck_events_{field}_max_length": (
            f"CHECK ((length(({field})::text) <= {limit}))",
            True,
        )
        for field, limit in _EVENT_VARCHAR_FIELDS
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(("field", "limit"), _EVENT_VARCHAR_FIELDS)
async def test_event_column_accepts_values_up_to_its_bound(
    db_session: AsyncSession, field: str, limit: int
) -> None:
    _assert_postgresql(db_session)
    for value in ("x" * limit, "Я" * limit):
        record = _event(field, value)
        async with db_session.begin_nested():
            db_session.add(record)
            await db_session.flush()
            await db_session.refresh(record)
            assert getattr(record, field) == value


@pytest.mark.asyncio
@pytest.mark.parametrize(("field", "limit"), _EVENT_VARCHAR_FIELDS)
@pytest.mark.parametrize(
    "excess",
    [" ", "\t", "\n", " ", "x", "Я"],
    ids=["space", "tab", "line-feed", "nbsp", "nonspace", "cyrillic"],
)
async def test_event_column_rejects_any_character_over_its_bound(
    db_session: AsyncSession, field: str, limit: int, excess: str
) -> None:
    """A CHECK counts every character; unlike varchar(n) it never trims spaces."""
    _assert_postgresql(db_session)
    with pytest.raises(IntegrityError) as exc_info:
        async with db_session.begin_nested():
            db_session.add(_event(field, "x" * limit + excess))
            await db_session.flush()
    original = exc_info.value.orig
    assert getattr(original, "sqlstate", getattr(original, "pgcode", None)) == "23514"
    assert f"ck_events_{field}_max_length" in str(exc_info.value)
