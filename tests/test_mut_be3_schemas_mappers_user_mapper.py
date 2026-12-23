"""Account fields the user mapper passes on, and its answers without relations."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace

from app.schemas.mappers.user_mapper import map_user_orm_to_dict


def _account(**extra: object) -> SimpleNamespace:
    return SimpleNamespace(
        id="user-1",
        email="ada@example.com",
        role="student",
        group_id="group-7",
        is_active=True,
        mfa_required=True,
        mfa_default_method="totp",
        mfa_last_verified_at=datetime(2026, 1, 5, 6, 7, 8, tzinfo=UTC),
        **extra,
    )


def test_account_fields_dates_and_preferences_are_passed_on() -> None:
    preferences = SimpleNamespace(
        dnd_enabled=True, dnd_start="22:00", dnd_end="07:30", timezone="UTC"
    )
    user = _account(
        created_at=datetime(2026, 1, 2, tzinfo=UTC),
        email_verified_at=datetime(2026, 1, 3, tzinfo=UTC),
        email_mfa_enabled_at=datetime(2026, 1, 4, tzinfo=UTC),
        preferences=preferences,
        totp_enrollments=["enrollment"],
        pending_email="next@example.com",
    )

    result = map_user_orm_to_dict(user)

    for name in (
        "group_id",
        "mfa_required",
        "mfa_default_method",
        "mfa_last_verified_at",
        "created_at",
        "email_verified_at",
        "email_mfa_enabled_at",
        "totp_enrollments",
        "pending_email",
    ):
        assert result[name] == getattr(user, name)
    assert result["preferences"] is preferences
    assert (result["dnd_start"], result["dnd_end"], result["timezone"]) == (
        "22:00",
        "07:30",
        "UTC",
    )


def test_account_without_relations_or_optional_attributes_gets_empty_answers() -> None:
    result = map_user_orm_to_dict(_account())

    assert result["created_at"] is None
    assert result["email_verified_at"] is None
    assert result["email_mfa_enabled_at"] is None
    assert result["preferences"] is None
    assert result["timezone"] is None
    assert result["totp_enrollments"] == []
    assert result["pending_email"] is None
    assert result["recovery_codes_left"] == 0
    assert result["dnd_enabled"] is False
