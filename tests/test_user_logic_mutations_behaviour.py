"""Behavioral tests for notification language handling in user logic."""

from __future__ import annotations

from uuid import uuid4

import pytest

from app import models
from app.services.user.logic import anonymize_user_data, update_user_attributes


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


@pytest.mark.asyncio
async def test_anonymize_user_data_clears_notification_language() -> None:
    user = models.User(
        id=uuid4(),
        email="someone@example.com",
        mfa_epoch=0,
        notification_language="ru",
    )

    anonymized_email = await anonymize_user_data(user)

    assert anonymized_email == f"deleted+{user.id}@deleted.example.com"
    assert user.notification_language is None
