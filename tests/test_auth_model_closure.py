"""Closure tests for executable helpers in the authentication models."""

from __future__ import annotations

from unittest.mock import patch

from app.models.auth import (
    ActiveSession,
    EmailChangeToken,
    FailedLoginAttempt,
    MfaChallenge,
    MfaTotpEnrollment,
    PasswordResetToken,
    RecoveryCode,
    TrustedDevice,
    _generate_session_signing_key,
)


def test_session_signing_key_is_urlsafe_and_random():
    with patch(
        "app.models.auth.secrets.token_urlsafe", return_value="generated-key"
    ) as token:
        assert _generate_session_signing_key() == "generated-key"
    token.assert_called_once_with(32)


def test_system_managed_assignment_flag_is_removed_by_model_constructors():
    failed = FailedLoginAttempt(
        _allow_system_managed_assignment=True,
        email="user@example.com",
        ip_address="127.0.0.1",
    )

    assert failed.email == "user@example.com"


def test_auth_timestamps_declare_orm_and_server_defaults():
    timestamp_columns = (
        (ActiveSession, "created_at"),
        (MfaTotpEnrollment, "created_at"),
        (MfaChallenge, "created_at"),
        (FailedLoginAttempt, "attempted_at"),
        (PasswordResetToken, "created_at"),
        (EmailChangeToken, "created_at"),
        (TrustedDevice, "created_at"),
        (RecoveryCode, "created_at"),
    )

    for model, field_name in timestamp_columns:
        column = model.__table__.c[field_name]
        assert column.default is not None, (
            f"{model.__name__}.{field_name} lacks ORM default"
        )
        assert column.server_default is not None, (
            f"{model.__name__}.{field_name} lacks server default"
        )


def test_session_signing_key_keeps_application_only_secret_generation():
    column = ActiveSession.__table__.c.signing_key

    assert column.default is not None
    assert column.server_default is None
