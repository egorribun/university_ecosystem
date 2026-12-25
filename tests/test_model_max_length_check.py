"""Unit tests for the shared max_length_check SQLAlchemy constraint helper."""

from __future__ import annotations

import pytest
from sqlalchemy import (
    CheckConstraint,
    Column,
    Integer,
    MetaData,
    String,
    Table,
    create_engine,
    select,
)
from sqlalchemy.exc import IntegrityError

from app.models.constraints import max_length_check


@pytest.mark.parametrize(
    ("table", "column", "limit", "expected_name"),
    [
        ("items", "label", 5, "ck_items_label_max_length"),
        ("events", "title", 120, "ck_events_title_max_length"),
    ],
)
def test_max_length_check_returns_named_check_constraint(
    table: str, column: str, limit: int, expected_name: str
) -> None:
    constraint = max_length_check(table, column, limit)

    assert isinstance(constraint, CheckConstraint)
    assert constraint.name == expected_name


def test_max_length_check_enforces_limit_and_allows_null_in_sqlite() -> None:
    metadata = MetaData()
    items = Table(
        "items",
        metadata,
        Column("id", Integer, primary_key=True),
        Column("label", String(), nullable=True),
        max_length_check("items", "label", 5),
    )
    engine = create_engine("sqlite:///:memory:")
    try:
        metadata.create_all(engine)
        with engine.begin() as conn:
            conn.execute(
                items.insert(), [{"label": None}, {"label": ""}, {"label": "12345"}]
            )
            rows = (
                conn.execute(select(items.c.label).order_by(items.c.id)).scalars().all()
            )
        assert rows == [None, "", "12345"]

        with pytest.raises(IntegrityError):
            with engine.begin() as conn:
                conn.execute(items.insert(), {"label": "123456"})
    finally:
        engine.dispose()
