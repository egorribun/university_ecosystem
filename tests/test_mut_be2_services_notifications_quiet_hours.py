"""Behavioral tests for quiet-hours edge guards."""

from __future__ import annotations

from datetime import time
from types import SimpleNamespace

import pytest

from app.services.notifications.quiet_hours import is_user_in_quiet_hours


class _FalsyUserWithDnd:
    def __init__(self) -> None:
        self.preferences = SimpleNamespace(
            dnd_enabled=True,
            dnd_start=None,
            dnd_end=None,
        )

    def __bool__(self) -> bool:
        return False


def test_quiet_hours_returns_false_for_falsy_user_even_with_dnd_preferences() -> None:
    user = _FalsyUserWithDnd()

    assert is_user_in_quiet_hours(user, now_time=time(23, 0)) is False


def test_quiet_hours_returns_false_when_dnd_enabled_attribute_is_missing() -> None:
    user = SimpleNamespace(preferences=SimpleNamespace())

    assert is_user_in_quiet_hours(user, now_time=time(23, 0)) is False


@pytest.mark.parametrize(
    "preferences",
    [
        pytest.param(
            SimpleNamespace(dnd_enabled=True, dnd_end=time(7, 0)),
            id="missing_dnd_start_attribute",
        ),
        pytest.param(
            SimpleNamespace(dnd_enabled=True, dnd_start=time(22, 0)),
            id="missing_dnd_end_attribute",
        ),
        pytest.param(
            SimpleNamespace(dnd_enabled=True, dnd_start=None, dnd_end=time(7, 0)),
            id="none_dnd_start_value",
        ),
        pytest.param(
            SimpleNamespace(dnd_enabled=True, dnd_start=time(22, 0), dnd_end=None),
            id="none_dnd_end_value",
        ),
    ],
)
def test_quiet_hours_stays_active_when_either_window_bound_is_absent(
    preferences: SimpleNamespace,
) -> None:
    user = SimpleNamespace(preferences=preferences)

    assert is_user_in_quiet_hours(user, now_time=time(12, 0)) is True
