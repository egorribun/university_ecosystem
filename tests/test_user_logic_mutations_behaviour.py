"""Behavioral tests for notification language handling in user logic."""

from __future__ import annotations

from uuid import uuid4

import pytest

from app import models
from app.services.user.logic import update_user_attributes


@pytest.mark.parametrize("language", ["ru", "en", None])
def test_update_user_attributes_writes_notification_language(
    language: str | None,
) -> None:
    initial = "ru" if language != "ru" else "en"
    user = models.User(
        id=uuid4(),
        email="someone@example.com",
        notification_language=initial,
    )

    update_user_attributes(user, {"notification_language": language})

    assert user.notification_language == language
