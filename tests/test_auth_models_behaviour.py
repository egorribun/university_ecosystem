"""Behavioural tests for authentication model initialization."""

from __future__ import annotations

import pytest

from app.models.auth import FailedLoginAttempt


def test_failed_login_attempt_rejects_unknown_argument() -> None:
    with pytest.raises(TypeError):
        FailedLoginAttempt(email="student@example.edu", unknown_field="bad")
