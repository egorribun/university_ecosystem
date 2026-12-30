"""Behavioral coverage closure for notification settings validation."""

from __future__ import annotations

import secrets
from types import SimpleNamespace

import pytest
from pydantic import ValidationError


def _settings(**overrides):
    from app.core.config.notifications import NotificationSettings

    values = {
        "_allow_missing": True,
        "environment": "testing",
        "database_url": "sqlite+aiosqlite:///./test.db",
        "secret_key": "local-targeted-test-secret-32-chars",
        **overrides,
    }
    return NotificationSettings(**values)


@pytest.mark.parametrize("seconds", [0, -1, 90.01, 120])
def test_smtp_mfa_deadline_must_leave_room_inside_delivery_lease(
    seconds: float,
) -> None:
    with pytest.raises(ValidationError):
        _settings(smtp_mfa_total_timeout_seconds=seconds)


def test_smtp_mfa_deadline_is_configurable_within_lease() -> None:
    assert (
        _settings(smtp_mfa_total_timeout_seconds=90).smtp_mfa_total_timeout_seconds
        == 90
    )


def test_webpush_subject_accepts_mailto_https_and_local_http() -> None:
    assert _settings(vapid_subject="mailto:User@Example.COM").WEBPUSH_SUBJECT == (
        "mailto:user@example.com"
    )
    assert _settings(
        vapid_subject=" https://push.example.test/app "
    ).WEBPUSH_SUBJECT == ("https://push.example.test/app")
    assert _settings(vapid_subject="http://localhost:8000").WEBPUSH_SUBJECT == (
        "http://localhost:8000"
    )
    assert _settings(vapid_subject=" ").WEBPUSH_SUBJECT == (
        "mailto:no-reply@example.com"
    )


@pytest.mark.parametrize(
    "subject, message",
    [
        ("", "must not be empty"),
        ("mailto:not-an-email", "valid email"),
        ("ftp://example.test", "https or http"),
        ("https://", "include a host"),
        ("http://example.test", "localhost"),
    ],
)
def test_webpush_subject_rejects_invalid_values(subject: str, message: str) -> None:
    from app.core.config.notifications import _validate_webpush_subject

    with pytest.raises(ValueError, match=message):
        _validate_webpush_subject(subject)


def test_notification_topics_are_normalized_deduplicated_and_cached() -> None:
    settings = _settings(notifications_allowed_push_topics=" News, events,news, ")
    assert settings.notifications_allowed_push_topics == [
        "news.published",
        "events.published",
    ]
    assert settings.notifications_allowed_push_topics_set == frozenset(
        {"news.published", "events.published"}
    )
    assert settings.notifications_allowed_push_topics_list == [
        "news.published",
        "events.published",
    ]


def test_notification_topics_must_not_be_empty() -> None:
    with pytest.raises(ValidationError, match="at least one topic"):
        _settings(notifications_allowed_push_topics=" , ")


def test_smtp_security_normalization_and_validation() -> None:
    assert _settings(smtp_security=" SSL ").smtp_security == "ssl"
    assert _settings(smtp_security=None).smtp_security == "none"
    with pytest.raises(ValidationError, match="one of: none, ssl, starttls"):
        _settings(smtp_security="tls")


def test_smtp_user_security_validator_covers_dev_and_production_paths() -> None:
    from app.core.config.notifications import NotificationSettings

    assert (
        NotificationSettings._validate_smtp_user_security(
            "user",
            SimpleNamespace(
                data={"smtp_security": "starttls", "environment": "production"}
            ),
        )
        == "user"
    )
    assert (
        NotificationSettings._validate_smtp_user_security(
            "",
            SimpleNamespace(
                data={"smtp_security": "none", "environment": "production"}
            ),
        )
        == ""
    )
    with pytest.raises(ValueError, match="cannot be used"):
        NotificationSettings._validate_smtp_user_security(
            "user",
            SimpleNamespace(
                data={"smtp_security": "none", "environment": "production"}
            ),
        )
    assert (
        NotificationSettings._validate_smtp_user_security(
            "user",
            SimpleNamespace(data={"smtp_security": "none", "environment": "testing"}),
        )
        == "user"
    )


@pytest.mark.parametrize("security", ["STARTTLS", "SSL"])
def test_authenticated_production_smtp_accepts_encrypted_transport(
    monkeypatch: pytest.MonkeyPatch, security: str
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    configured = _settings(
        smtp_host="relay.internal.example",
        smtp_port=587,
        smtp_user="mailer",
        smtp_security=security,
    )
    assert configured.smtp_user == "mailer"
    assert configured.smtp_security == security.lower()


def test_production_smtp_starttls_compatibility_enables_authenticated_tls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("SMTP_STARTTLS", "true")
    configured = _settings(
        smtp_host="relay.internal.example",
        smtp_port=587,
        smtp_user="mailer",
    )
    assert configured.smtp_starttls is True
    assert configured.smtp_security == "starttls"


def test_authenticated_plaintext_smtp_is_rejected_in_production(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    with pytest.raises(ValidationError, match="SMTP_USER cannot be used"):
        _settings(smtp_host="relay.internal.example", smtp_user="mailer")


def test_authenticated_plaintext_smtp_is_allowed_for_local_testing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "testing")
    configured = _settings(smtp_host="localhost", smtp_port=1025, smtp_user="mailer")
    assert configured.smtp_user == "mailer"


def test_production_smtp_host_requires_transport_encryption_without_auth(
    monkeypatch,
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "production")
    with pytest.raises(
        ValidationError,
        match="SMTP_SECURITY must be starttls or ssl when SMTP_HOST is configured",
    ):
        _settings(
            smtp_host="relay.internal.example",
            smtp_security="none",
            smtp_user="",
        )


@pytest.mark.parametrize("environment", ["development", "testing", "local"])
def test_plaintext_smtp_remains_available_only_in_development_environments(
    environment: str, monkeypatch
) -> None:
    monkeypatch.setenv("ENVIRONMENT", environment)
    configured = _settings(
        smtp_host="localhost",
        smtp_security="none",
        smtp_user="",
    )

    assert configured.smtp_security == "none"


def test_notification_secret_file_validators_and_cached_keys(
    tmp_path, monkeypatch
) -> None:
    from app.core.config.notifications import NotificationSettings

    vapid_file = tmp_path / "vapid.key"
    smtp_file = tmp_path / "smtp.password"
    vapid_file.write_text("vapid-from-file\n", encoding="utf-8")
    smtp_file.write_text("smtp-from-file\n", encoding="utf-8")
    monkeypatch.setenv("VAPID_PRIVATE_KEY_FILE", str(vapid_file))
    monkeypatch.setenv("SMTP_PASSWORD_FILE", str(smtp_file))
    assert NotificationSettings._load_vapid_key("plain") == "vapid-from-file"
    assert NotificationSettings._load_smtp_password("plain") == "smtp-from-file"

    settings = _settings(vapid_public_key="public", vapid_private_key="private")
    assert settings.VAPID_PUBLIC_KEY == "public"
    assert settings.VAPID_PRIVATE_KEY == "vapid-from-file"


def test_empty_vapid_private_key_file_keeps_push_delivery_disabled(
    tmp_path, monkeypatch
) -> None:
    empty_file = tmp_path / "vapid-disabled"
    empty_file.write_bytes(b"")
    monkeypatch.setenv("VAPID_PRIVATE_KEY_FILE", str(empty_file))

    configured = _settings(
        vapid_public_key="synthetic-public-key",
        vapid_private_key=secrets.token_urlsafe(32),
    )
    assert configured.VAPID_PRIVATE_KEY == ""

    from app.services.notifications import delivery

    monkeypatch.setattr(delivery, "settings", configured)
    assert delivery._is_push_configured() is False


def test_notification_retention_batch_size_validator() -> None:
    from app.core.config.notifications import NotificationSettings

    assert NotificationSettings._validate_notifications_retention_batch_size(2) == 2
    with pytest.raises(ValueError, match="greater than zero"):
        NotificationSettings._validate_notifications_retention_batch_size(0)


@pytest.mark.parametrize(
    "subject, message",
    [
        ("", "WEBPUSH_SUBJECT must not be empty"),
        ("   ", "WEBPUSH_SUBJECT must not be empty"),
        ("mailto:", "WEBPUSH_SUBJECT mailto: value must contain a valid email"),
        (
            "mailto:not-an-email",
            "WEBPUSH_SUBJECT mailto: value must contain a valid email",
        ),
        ("ftp://example.test", "WEBPUSH_SUBJECT URL must use https or http scheme"),
        ("https://", "WEBPUSH_SUBJECT URL must include a host"),
        ("http://", "WEBPUSH_SUBJECT URL must include a host"),
        (
            "http://example.test",
            "Insecure http scheme is only allowed for localhost testing",
        ),
    ],
)
def test_webpush_subject_error_messages_are_exact(subject: str, message: str) -> None:
    from app.core.config.notifications import _validate_webpush_subject

    with pytest.raises(ValueError) as exc:
        _validate_webpush_subject(subject)
    assert str(exc.value) == message


@pytest.mark.parametrize(
    "subject, expected",
    [
        ("  MAILTO:Display <User@Example.COM>  ", "mailto:user@example.com"),
        ("  HTTPS://push.example.test/app  ", "HTTPS://push.example.test/app"),
        ("http://127.0.0.1:8000", "http://127.0.0.1:8000"),
        ("HTTP://LOCALHOST:8000", "HTTP://LOCALHOST:8000"),
    ],
)
def test_webpush_subject_normalizes_valid_values(subject: str, expected: str) -> None:
    from app.core.config.notifications import _validate_webpush_subject

    assert _validate_webpush_subject(subject) == expected


@pytest.mark.parametrize(
    "environment",
    [" Development ", "TESTING", "local", "dev", "test"],
)
def test_validate_api_smtp_configuration_skips_development_environments(
    environment: str,
) -> None:
    from app.core.config.notifications import validate_api_smtp_configuration

    assert (
        validate_api_smtp_configuration(
            environment=environment, smtp_host="", smtp_port=0
        )
        is None
    )


@pytest.mark.parametrize("environment", ["production", "staging"])
@pytest.mark.parametrize("smtp_host", ["", "   "])
def test_validate_api_smtp_configuration_requires_host_outside_development(
    environment: str, smtp_host: str
) -> None:
    from app.core.config.notifications import validate_api_smtp_configuration

    with pytest.raises(ValueError) as exc:
        validate_api_smtp_configuration(
            environment=environment, smtp_host=smtp_host, smtp_port=587
        )
    assert (
        str(exc.value)
        == "SMTP_HOST is required for non-development API password-reset delivery"
    )


@pytest.mark.parametrize("smtp_port", [0, -1, 65536])
def test_validate_api_smtp_configuration_rejects_out_of_range_port(
    smtp_port: int,
) -> None:
    from app.core.config.notifications import validate_api_smtp_configuration

    with pytest.raises(ValueError) as exc:
        validate_api_smtp_configuration(
            environment="production", smtp_host="relay.invalid", smtp_port=smtp_port
        )
    assert (
        str(exc.value)
        == "SMTP_PORT must be between 1 and 65535 for non-development API delivery"
    )


@pytest.mark.parametrize("smtp_port", [1, 587, 65535])
def test_validate_api_smtp_configuration_accepts_valid_ports(smtp_port: int) -> None:
    from app.core.config.notifications import validate_api_smtp_configuration

    assert (
        validate_api_smtp_configuration(
            environment="production", smtp_host="relay.invalid", smtp_port=smtp_port
        )
        is None
    )


@pytest.mark.parametrize("minutes", [0, -1, 241])
def test_notifications_scheduler_window_minutes_rejects_out_of_range(
    minutes: int,
) -> None:
    with pytest.raises(ValidationError):
        _settings(notifications_scheduler_window_minutes=minutes)


@pytest.mark.parametrize("minutes", [1, 6, 240])
def test_notifications_scheduler_window_minutes_accepts_valid_values(
    minutes: int,
) -> None:
    configured = _settings(notifications_scheduler_window_minutes=minutes)
    assert configured.notifications_scheduler_window_minutes == minutes
