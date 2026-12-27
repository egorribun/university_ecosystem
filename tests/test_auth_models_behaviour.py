"""Behavioural tests for authentication model initialization."""

from __future__ import annotations

import pytest

from app.models.auth import FailedLoginAttempt


@pytest.mark.parametrize(
    "flag_kwargs",
    [
        {},
        {"_allow_system_managed_assignment": False},
        {"_allow_system_managed_assignment": True},
    ],
)
def test_failed_login_attempt_accepts_and_drops_assignment_flag(
    flag_kwargs: dict[str, bool],
) -> None:
    record = FailedLoginAttempt(
        email="student@example.edu",
        ip_address="192.0.2.10",
        user_agent="Browser/1.0",
        **flag_kwargs,
    )

    assert record.email == "student@example.edu"
    assert record.ip_address == "192.0.2.10"
    assert record.user_agent == "Browser/1.0"
    assert not hasattr(record, "_allow_system_managed_assignment")


def test_failed_login_attempt_rejects_unknown_argument() -> None:
    with pytest.raises(TypeError):
        FailedLoginAttempt(email="student@example.edu", unknown_field="bad")
