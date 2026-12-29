"""In-process contract tests for ``ScheduleOptimizerService``.

No external ``optimizer-service`` gRPC server exists in this repository;
conflict detection runs natively in-process through ``rust_ext`` wrapped by
``app.services.schedule_optimizer.ScheduleOptimizerService``.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, time, timedelta, timezone

import pytest

from app.services.schedule_optimizer import (
    ScheduleItemInternal,
    ScheduleOptimizerService,
)


def test_schedule_item_internal_exposes_expected_fields() -> None:
    assert set(ScheduleItemInternal.model_fields) == {
        "id",
        "weekday",
        "start_time",
        "end_time",
        "parity",
        "room",
        "teacher",
    }


def test_schedule_optimizer_detects_overlap_and_preserves_metadata() -> None:
    service = ScheduleOptimizerService()
    conflict_id = uuid.uuid4()
    other_id = uuid.uuid4()
    target = ScheduleItemInternal(
        weekday="monday",
        start_time=datetime(2026, 9, 7, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 7, 10, 30, tzinfo=UTC),
        parity="both",
        room="404",
        teacher="Dr. Smith",
    )
    overlapping = ScheduleItemInternal(
        id=conflict_id,
        weekday="monday",
        start_time=datetime(2026, 9, 7, 9, 30, tzinfo=UTC),
        end_time=datetime(2026, 9, 7, 11, 0, tzinfo=UTC),
        parity="odd",
        room="404",
        teacher="Dr. Smith",
    )
    other_day = ScheduleItemInternal(
        id=other_id,
        weekday="tuesday",
        start_time=datetime(2026, 9, 8, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 8, 10, 30, tzinfo=UTC),
        parity="both",
        room="405",
        teacher="Dr. Jones",
    )

    conflicts = asyncio.run(service.detect_conflicts(target, [overlapping, other_day]))
    assert len(conflicts) == 1
    assert conflicts[0].id == conflict_id
    assert conflicts[0].weekday == "monday"
    assert conflicts[0].parity == "odd"
    assert conflicts[0].room == "404"
    assert conflicts[0].teacher == "Dr. Smith"
    assert conflicts[0].start_time == overlapping.start_time
    assert conflicts[0].end_time == overlapping.end_time


def test_schedule_optimizer_separates_odd_and_even_parity() -> None:
    service = ScheduleOptimizerService()
    target = ScheduleItemInternal(
        weekday="monday",
        start_time=datetime(2026, 9, 7, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 7, 10, 30, tzinfo=UTC),
        parity="odd",
    )
    opposite_parity = ScheduleItemInternal(
        id=uuid.uuid4(),
        weekday="monday",
        start_time=datetime(2026, 9, 7, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 7, 10, 30, tzinfo=UTC),
        parity="even",
    )

    conflicts = asyncio.run(service.detect_conflicts(target, [opposite_parity]))
    assert conflicts == []


def test_schedule_optimizer_rejects_dateless_time_crossing_utc_day() -> None:
    service = ScheduleOptimizerService()
    target = ScheduleItemInternal(
        weekday="monday",
        start_time=time(0, 30, tzinfo=timezone(timedelta(hours=2))),
        end_time=time(2, 0, tzinfo=timezone(timedelta(hours=2))),
        parity="both",
    )

    with pytest.raises(ValueError, match="UTC day"):
        asyncio.run(service.detect_conflicts(target, []))
