"""Behaviour tests for ScheduleOptimizerService ID selection rules."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

import pytest

from app.services.schedule_optimizer import (
    ScheduleItemInternal,
    ScheduleOptimizerService,
)


def _lesson(item_id: int | uuid.UUID | None) -> ScheduleItemInternal:
    return ScheduleItemInternal(
        id=item_id,
        weekday="Monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
        parity="both",
    )


def test_to_rust_item_returns_none_for_uuid_without_override() -> None:
    service = ScheduleOptimizerService()
    lesson = _lesson(uuid.UUID("12345678-1234-5678-90ab-cdef12345678"))

    native = service._to_rust_item(lesson)

    assert native.id is None


@pytest.mark.parametrize("item_id", [0, 7])
def test_to_rust_item_keeps_integer_id_over_override(item_id: int) -> None:
    service = ScheduleOptimizerService()
    lesson = _lesson(item_id)

    native = service._to_rust_item(lesson, rust_id_override=99)

    assert native.id == item_id


def test_to_rust_item_preserves_zero_integer_id_without_override() -> None:
    service = ScheduleOptimizerService()
    lesson = _lesson(0)

    native = service._to_rust_item(lesson)

    assert native.id == 0


def test_to_rust_item_preserves_zero_override_for_uuid() -> None:
    service = ScheduleOptimizerService()
    lesson = _lesson(uuid.UUID("12345678-1234-5678-90ab-cdef12345678"))

    native = service._to_rust_item(lesson, rust_id_override=0)

    assert native.id == 0
