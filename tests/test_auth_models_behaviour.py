"""Behavioural tests for authentication model initialization."""

from __future__ import annotations

import uuid

import pytest

from app.models.auth import FailedLoginAttempt, LoginHistory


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


@pytest.mark.parametrize(
    "flag_kwargs",
    [
        {},
        {"_allow_system_managed_assignment": False},
        {"_allow_system_managed_assignment": True},
    ],
)
def test_login_history_accepts_and_drops_assignment_flag(
    flag_kwargs: dict[str, bool],
) -> None:
    user_id = uuid.uuid4()
    record = LoginHistory(
        user_id=user_id,
        ip_address="192.0.2.20",
        status="success",
        **flag_kwargs,
    )

    assert record.user_id == user_id
    assert record.ip_address == "192.0.2.20"
    assert record.status == "success"
    assert not hasattr(record, "_allow_system_managed_assignment")


def test_login_history_rejects_unknown_argument() -> None:
    with pytest.raises(TypeError):
        LoginHistory(
            user_id=uuid.uuid4(),
            ip_address="192.0.2.20",
            status="success",
            unknown_field="bad",
        )
