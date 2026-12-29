"""Model-based stateful differential tests for the Rust conflict check.

Tests rust_ext.detect_conflicts against a pure Python reference model using
hypothesis.stateful.RuleBasedStateMachine.
"""

from __future__ import annotations

import hypothesis.strategies as st
import rust_ext
from hypothesis.stateful import Bundle, RuleBasedStateMachine, invariant, rule


def py_check_conflict(a: dict, b: dict) -> bool:
    """Python reference conflict detection logic."""
    if a["weekday"] != b["weekday"]:
        return False
    if a["parity"] != "both" and b["parity"] != "both" and a["parity"] != b["parity"]:
        return False
    return (
        a["start_time"] < a["end_time"]
        and b["start_time"] < b["end_time"]
        and a["start_time"] < b["end_time"]
        and b["start_time"] < a["end_time"]
    )


class ScheduleModelBasedTest(RuleBasedStateMachine):
    def __init__(self) -> None:
        super().__init__()
        # State variables
        self.items: list[dict] = []
        self.next_id = 1

    items_bundle = Bundle("items")

    @rule(
        target=items_bundle,
        weekday=st.sampled_from(
            ["monday", "tuesday", "wednesday", "thursday", "friday"]
        ),
        start_time=st.integers(min_value=0, max_value=86400),
        end_time=st.integers(min_value=0, max_value=86400),
        parity=st.sampled_from(["both", "even", "odd"]),
    )
    def add_item(
        self, weekday: str, start_time: int, end_time: int, parity: str
    ) -> dict:
        item = {
            "id": self.next_id,
            "weekday": weekday,
            "start_time": start_time,
            "end_time": end_time,
            "parity": parity,
        }
        self.next_id += 1
        self.items.append(item)
        return item

    @rule(item=items_bundle)
    def remove_item(self, item: dict) -> None:
        if item in self.items:
            self.items.remove(item)

    @rule(
        item=items_bundle,
        weekday=st.sampled_from(
            ["monday", "tuesday", "wednesday", "thursday", "friday"]
        ),
        start_time=st.integers(min_value=0, max_value=86400),
        end_time=st.integers(min_value=0, max_value=86400),
        parity=st.sampled_from(["both", "even", "odd"]),
    )
    def update_item(
        self, item: dict, weekday: str, start_time: int, end_time: int, parity: str
    ) -> None:
        if item in self.items:
            item["weekday"] = weekday
            item["start_time"] = start_time
            item["end_time"] = end_time
            item["parity"] = parity

    @invariant()
    def verify_detect_conflicts(self) -> None:
        """Compare detect_conflicts results between Python and Rust implementations."""
        # For each item, check conflicts with all other items
        for target in self.items:
            # Python reference conflicts list
            py_conflicts = {
                other["id"]
                for other in self.items
                if other["id"] != target["id"] and py_check_conflict(target, other)
            }

            # Rust implementation
            target_rust = rust_ext.ScheduleItem(
                weekday=target["weekday"],
                start_time=target["start_time"],
                end_time=target["end_time"],
                parity=target["parity"],
                id=target["id"],
            )
            existing_rust = [
                rust_ext.ScheduleItem(
                    weekday=item["weekday"],
                    start_time=item["start_time"],
                    end_time=item["end_time"],
                    parity=item["parity"],
                    id=item["id"],
                )
                for item in self.items
                if item["id"] != target["id"]
            ]

            rust_conflicts_raw = rust_ext.detect_conflicts(target_rust, existing_rust)
            rust_conflicts = {item.id for item in rust_conflicts_raw}

            assert py_conflicts == rust_conflicts, (
                f"Conflict mismatch for target {target}.\n"
                f"Python conflicts: {py_conflicts}\n"
                f"Rust conflicts: {rust_conflicts}"
            )


TestScheduleModelBased = ScheduleModelBasedTest.TestCase
