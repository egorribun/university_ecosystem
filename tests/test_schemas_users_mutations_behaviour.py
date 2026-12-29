"""Behaviour checks for user schema length errors and nullable profile updates."""

from __future__ import annotations

import secrets

import pytest
from pydantic import ValidationError

from app.schemas.users import UserAdminUpdate, UserCreate, UserProfileUpdate


@pytest.mark.parametrize(
    ("schema_name", "field", "limit"),
    [
        ("user_create", "full_name", 256),
        ("user_create", "about", 4096),
        ("user_create", "course", 64),
        ("user_admin_update", "full_name", 256),
    ],
)
def test_new_account_length_error_includes_exact_message_and_max_length_context(
    schema_name: str,
    field: str,
    limit: int,
) -> None:
    value = "a" * (limit + 1)

    with pytest.raises(ValidationError) as exc:
        if schema_name == "user_create":
            UserCreate.model_validate(
                {
                    "email": "length-check@example.net",
                    "password": secrets.token_urlsafe(16),
                    field: value,
                }
            )
        else:
            UserAdminUpdate(full_name=value)

    [error] = exc.value.errors()
    assert error["type"] == "string_too_long"
    assert error["msg"] == f"String should have at most {limit} characters"
    assert error["ctx"] == {"max_length": limit}


def test_user_profile_update_accepts_explicit_null_notification_language() -> None:
    update = UserProfileUpdate.model_validate({"notification_language": None})

    assert update.notification_language is None
