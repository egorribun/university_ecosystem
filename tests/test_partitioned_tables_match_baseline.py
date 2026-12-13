"""Every range-partitioned baseline table is maintained by the partition manager."""

from __future__ import annotations

import importlib.util
import re
from pathlib import Path

from app.services.partition_manager import PARTITIONED_TABLES

_BASELINE = (
    Path(__file__).resolve().parents[1]
    / "alembic"
    / "versions"
    / "202611020000_mvp_baseline.py"
)
_PARTITIONED = re.compile(
    r"CREATE TABLE public\.(\w+) \(.*PARTITION BY RANGE \((\w+)\)\Z", re.DOTALL
)


def _baseline_partitioned_tables() -> set[tuple[str, str]]:
    spec = importlib.util.spec_from_file_location("baseline_for_partitions", _BASELINE)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return {
        (match.group(1), match.group(2))
        for statement in module._TABLES
        if (match := _PARTITIONED.match(statement))
    }


def test_baseline_declares_range_partitioned_tables() -> None:
    assert ("failed_login_attempts", "attempted_at") in _baseline_partitioned_tables()


def test_partition_manager_maintains_every_baseline_partitioned_table() -> None:
    assert set(PARTITIONED_TABLES) == _baseline_partitioned_tables()
