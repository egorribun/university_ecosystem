"""Behaviour of app.services.schedule_optimizer."""

from __future__ import annotations

import logging
import uuid
from datetime import UTC, datetime, time, timedelta, timezone
from unittest.mock import patch

import pytest
import rust_ext

from app.services import schedule_optimizer
from app.services.schedule_optimizer import (
    ScheduleItemInternal,
    ScheduleOptimizerService,
    _normalize_time_input,
)
from tests.helpers.log_events import captured_log_events


def _logged_messages(caplog: pytest.LogCaptureFixture, level: int) -> list[str]:
    messages: list[str] = []
    for record in caplog.records:
        if record.levelno != level:
            continue
        if isinstance(record.msg, dict) and isinstance(record.msg.get("message"), str):
            messages.append(record.msg["message"])
        else:
            messages.append(record.getMessage())
    return messages


def _sample_item(
    item_id: int | uuid.UUID | None = 1,
    *,
    room: str | None = "101",
    teacher: str | None = "Dr. Ada",
) -> ScheduleItemInternal:
    return ScheduleItemInternal(
        id=item_id,
        weekday="Monday",
        start_time=datetime(2026, 9, 1, 9, 0, tzinfo=UTC),
        end_time=datetime(2026, 9, 1, 10, 30, tzinfo=UTC),
        parity="both",
        room=room,
        teacher=teacher,
    )


def test_normalize_time_input_returns_utc_and_exact_rollover_message() -> None:
    normalized = _normalize_time_input(time(11, 15))
    assert normalized == datetime(1970, 1, 1, 11, 15, tzinfo=UTC)
    assert normalized.tzinfo is UTC

    crossing = time(1, 0, tzinfo=timezone(timedelta(hours=3)))
    with pytest.raises(ValueError) as exc_info:
        _normalize_time_input(crossing)

    assert str(exc_info.value) == (
        "Offset-aware time crosses a UTC day; provide a dated datetime "
        "and an explicit schedule weekday"
    )


def test_to_rust_item_ignores_non_int_override_for_uuid() -> None:
    optimizer = ScheduleOptimizerService()
    item = _sample_item(uuid.UUID("018f0000-0000-7000-8000-000000000010"))

    rust_item = optimizer._to_rust_item(item, rust_id_override=object())

    assert rust_item.id is None


def test_from_rust_item_preserves_native_id() -> None:
    optimizer = ScheduleOptimizerService()
    native = rust_ext.ScheduleItem(
        weekday="Tuesday",
        start_time=0,
        end_time=3600,
        parity="odd",
        id=77,
    )

    restored = optimizer._from_rust_item(native, "202", "Dr. Hopper")

    assert restored.id == 77
    assert restored.room == "202"
    assert restored.teacher == "Dr. Hopper"


@pytest.mark.asyncio
async def test_detect_conflicts_keeps_unknown_native_conflict_without_metadata() -> (
    None
):
    optimizer = ScheduleOptimizerService()
    target = _sample_item(1, room="101", teacher="Dr. Ada")
    unknown = rust_ext.ScheduleItem(
        weekday="Monday",
        start_time=100,
        end_time=200,
        parity="both",
        id=999,
    )

    with patch("rust_ext.detect_conflicts", return_value=[unknown]):
        conflicts = await optimizer.detect_conflicts(target, [])

    assert len(conflicts) == 1
    assert conflicts[0].id == 999
    assert conflicts[0].room is None
    assert conflicts[0].teacher is None


@pytest.mark.asyncio
async def test_detect_conflicts_logs_and_wraps_native_error(
    caplog: pytest.LogCaptureFixture,
) -> None:
    optimizer = ScheduleOptimizerService()
    cause = RuntimeError("boom")

    with (
        patch("rust_ext.detect_conflicts", side_effect=cause),
        caplog.at_level(logging.ERROR, logger="app.services.schedule_optimizer"),
        pytest.raises(RuntimeError) as exc_info,
    ):
        await optimizer.detect_conflicts(_sample_item(1), [])

    assert str(exc_info.value) == "Schedule conflict detection unavailable"
    assert exc_info.value.__cause__ is cause
    assert "Native PyO3 conflict detection failed: [REDACTED]" in _logged_messages(
        caplog, logging.ERROR
    )


@pytest.mark.asyncio
async def test_batch_detect_conflicts_logs_and_wraps_native_error(
    caplog: pytest.LogCaptureFixture,
) -> None:
    optimizer = ScheduleOptimizerService()
    cause = RuntimeError("batch boom")

    with (
        patch("rust_ext.batch_detect_conflicts", side_effect=cause),
        caplog.at_level(logging.ERROR, logger="app.services.schedule_optimizer"),
        pytest.raises(RuntimeError) as exc_info,
    ):
        await optimizer.batch_detect_conflicts([_sample_item(1)])

    assert str(exc_info.value) == "Schedule batch conflict detection unavailable"
    assert exc_info.value.__cause__ is cause
    assert "Native PyO3 batch detection failed: [REDACTED]" in _logged_messages(
        caplog, logging.ERROR
    )


@pytest.mark.asyncio
async def test_find_optimal_slot_passes_default_days_and_hours_and_fallback_args() -> (
    None
):
    optimizer = ScheduleOptimizerService()
    existing = _sample_item(1)
    expected_days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
    expected_blocks = [(day, list(range(8, 21))) for day in expected_days]
    calls: list[tuple[object, object, object]] = []

    def capture_new(
        duration: object,
        items: object,
        blocks: object,
    ) -> None:
        calls.append((duration, items, blocks))
        return None

    with patch("rust_ext.find_optimal_slot", side_effect=capture_new):
        assert await optimizer.find_optimal_slot(45, [existing]) is None

    assert len(calls) == 1
    assert calls[0][0] == 45
    assert isinstance(calls[0][1], list)
    assert len(calls[0][1]) == 1
    assert calls[0][1][0].id == 1
    assert calls[0][2] == expected_blocks

    fallback_calls: list[tuple[object, object, object]] = []

    def capture_fallback(
        duration: object,
        items: object,
        schedule_days: object,
    ) -> None:
        fallback_calls.append((duration, items, schedule_days))
        if len(fallback_calls) == 1:
            raise TypeError("legacy signature")
        return None

    with patch("rust_ext.find_optimal_slot", side_effect=capture_fallback):
        assert await optimizer.find_optimal_slot(45, [existing]) is None

    assert len(fallback_calls) == 2
    assert fallback_calls[1][0] == 45
    assert isinstance(fallback_calls[1][1], list)
    assert len(fallback_calls[1][1]) == 1
    assert fallback_calls[1][1][0].id == 1
    assert fallback_calls[1][2] == expected_days


@pytest.mark.asyncio
async def test_find_optimal_slot_logs_and_reraises_native_error(
    caplog: pytest.LogCaptureFixture,
) -> None:
    optimizer = ScheduleOptimizerService()
    cause = RuntimeError("slot boom")

    with (
        patch("rust_ext.find_optimal_slot", side_effect=cause),
        caplog.at_level(logging.ERROR, logger="app.services.schedule_optimizer"),
        pytest.raises(RuntimeError) as exc_info,
    ):
        await optimizer.find_optimal_slot(45, [_sample_item(1)])

    assert exc_info.value is cause
    assert "Native PyO3 find_optimal_slot failed: [REDACTED]" in _logged_messages(
        caplog, logging.ERROR
    )


class _HostAhead(datetime):
    """A naive value as a host five hours ahead of UTC would read it."""

    def timestamp(self) -> float:
        if self.tzinfo is None:
            return self.replace(tzinfo=timezone(timedelta(hours=5))).timestamp()
        return super().timestamp()


def test_naive_dated_times_are_read_as_utc_whatever_the_host_zone() -> None:
    item = ScheduleItemInternal.model_construct(
        id=1,
        weekday="Monday",
        start_time=_HostAhead(2026, 9, 1, 9, 0),
        end_time=_HostAhead(2026, 9, 1, 10, 30),
        parity="both",
    )

    native = ScheduleOptimizerService()._to_rust_item(item)

    assert native.start_time == int(datetime(2026, 9, 1, 9, 0, tzinfo=UTC).timestamp())
    assert native.end_time == int(datetime(2026, 9, 1, 10, 30, tzinfo=UTC).timestamp())


def test_surrogate_ids_step_over_integer_ids_already_in_the_batch() -> None:
    taken = _sample_item(2_147_483_647)
    other = _sample_item(uuid.UUID("018f0000-0000-7000-8000-000000000011"))

    native, by_id = ScheduleOptimizerService()._to_rust_items_with_unique_ids(
        [taken, other]
    )

    assert [item.id for item in native] == [2_147_483_647, 2_147_483_646]
    assert by_id == {2_147_483_647: taken, 2_147_483_646: other}


@pytest.mark.asyncio
async def test_detected_conflict_is_returned_with_its_own_identity_and_labels() -> None:
    target = _sample_item(uuid.UUID("018f0000-0000-7000-8000-000000000012"))
    busy = _sample_item(
        uuid.UUID("018f0000-0000-7000-8000-000000000013"),
        room="202",
        teacher="Dr. Hopper",
    )

    (conflict,) = await ScheduleOptimizerService().detect_conflicts(target, [busy])

    assert (conflict.id, conflict.room, conflict.teacher) == (
        busy.id,
        "202",
        "Dr. Hopper",
    )


@pytest.mark.parametrize(
    ("preferred", "days"),
    [
        (None, ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]),
        (["Saturday"], ["Saturday"]),
    ],
    ids=["working_week", "preferred"],
)
@pytest.mark.asyncio
async def test_optimal_slot_is_searched_in_daytime_hours_of_the_wanted_days(
    preferred: list[str] | None, days: list[str]
) -> None:
    busy = _sample_item(7)
    found = rust_ext.ScheduleItem(
        weekday=days[0], start_time=0, end_time=3600, parity="both", id=None
    )

    with patch("rust_ext.find_optimal_slot", return_value=found) as native:
        slot = await ScheduleOptimizerService().find_optimal_slot(90, [busy], preferred)

    (duration, existing, blocks), _ = native.call_args
    assert duration == 90
    assert [item.id for item in existing] == [7]
    assert blocks == [(day, list(range(8, 21))) for day in days]
    assert slot is not None
    assert (slot.weekday, slot.room, slot.teacher) == (days[0], "Auto", "Auto")


@pytest.mark.asyncio
async def test_failed_slot_search_is_reported_with_its_cause() -> None:
    failure = RuntimeError("native failure")

    with (
        patch("rust_ext.find_optimal_slot", side_effect=failure),
        captured_log_events(schedule_optimizer) as events,
        pytest.raises(RuntimeError) as raised,
    ):
        await ScheduleOptimizerService().find_optimal_slot(60, [])

    assert raised.value is failure
    assert events == [
        {
            "event": "Native PyO3 find_optimal_slot failed: %s",
            "positional_args": (failure,),
            "exc_info": True,
            "log_level": "error",
        }
    ]
