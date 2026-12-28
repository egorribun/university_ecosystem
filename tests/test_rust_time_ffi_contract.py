"""Native time behavior at the Python ABI boundary."""

from datetime import UTC, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

ROOT = Path(__file__).resolve().parents[1]

rust_ext = pytest.importorskip("rust_ext", reason="rust_ext not built")


def test_native_source_uses_time_without_chrono() -> None:
    """The ABI checks below exercise the time-based implementation."""
    source = (ROOT / "native/rust_ext/src/lib.rs").read_text(encoding="utf-8")
    assert "chrono" not in source.lower()
    assert "use time::{" in source


def test_partition_dates_and_errors_remain_python_compatible() -> None:
    info = rust_ext.get_partition_info("events", 0)
    start = datetime.fromisoformat(info.start_date)
    end = datetime.fromisoformat(info.end_date)
    assert start.tzinfo is UTC
    assert end.tzinfo is UTC
    assert start.day == end.day == 1
    assert start.hour == end.hour == 0
    assert info.start_date.endswith("T00:00:00+00:00")
    assert info.end_date.endswith("T00:00:00+00:00")
    assert rust_ext.is_partition_expired("events_y-10000m01", "events", 0)
    assert not rust_ext.is_partition_expired("events_y-262144m01", "events", 0)
    assert not rust_ext.is_partition_expired("events_y2020m01", "events", 2**100)
    with pytest.raises(TypeError):
        rust_ext.is_partition_expired("events_y2020m01", "events", "30")
    with pytest.raises(ValueError, match="month_offset"):
        rust_ext.get_partition_info("events", 121)


def test_dst_fold_instants_remain_distinct_through_native_items() -> None:
    zone = ZoneInfo("America/New_York")
    first = datetime(2026, 11, 1, 1, 30, tzinfo=zone, fold=0)
    second = first.replace(fold=1)
    first_start, second_start = int(first.timestamp()), int(second.timestamp())
    assert second_start - first_start == 3_600
    item1 = rust_ext.ScheduleItem("sunday", first_start, first_start + 1_800, "both")
    item2 = rust_ext.ScheduleItem("sunday", second_start, second_start + 1_800, "both")
    assert item1.start_time == first_start
    assert item2.start_time == second_start
    assert rust_ext.detect_conflicts(item1, [item2]) == []
