"""Control the clock of the attendance tokens in tests."""

from collections.abc import Callable
from datetime import datetime
from types import SimpleNamespace

import pytest

from app.services import attendance_tokens


def set_token_clock(
    monkeypatch: pytest.MonkeyPatch, moment: Callable[[], datetime]
) -> None:
    """Make ``moment()`` the time at which tokens are issued and verified."""
    clock = SimpleNamespace(time=lambda: moment().timestamp())
    monkeypatch.setattr(attendance_tokens, "time", clock)
