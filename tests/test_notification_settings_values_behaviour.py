"""Behavioural tests for notification SMTP and web push subject settings."""

from __future__ import annotations

import pytest

from app.core.config.notifications import (
    NotificationSettings,
    validate_api_smtp_configuration,
)


@pytest.mark.parametrize(
    ("raw_subject", "expected"),
    [
        ("http://127.0.0.1:8000", "http://127.0.0.1:8000"),
        ("http://localhost:8000", "http://localhost:8000"),
        ("https://push.example.test/app", "https://push.example.test/app"),
        ("mailto:Alerts@Example.Test", "mailto:alerts@example.test"),
        ("   ", "mailto:no-reply@example.com"),
    ],
)
def test_webpush_subject_accepts_valid_values(
    monkeypatch: pytest.MonkeyPatch,
    raw_subject: str,
    expected: str,
) -> None:
    monkeypatch.delenv("VAPID_SUBJECT", raising=False)
    settings = NotificationSettings(_allow_missing=True, vapid_subject=raw_subject)
    assert settings.WEBPUSH_SUBJECT == expected


def test_webpush_subject_rejects_invalid_scheme_with_exact_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("VAPID_SUBJECT", raising=False)
    settings = NotificationSettings(
        _allow_missing=True, vapid_subject="ftp://example.test"
    )
    with pytest.raises(ValueError) as exc_info:
        _ = settings.WEBPUSH_SUBJECT
    assert str(exc_info.value) == "WEBPUSH_SUBJECT URL must use https or http scheme"


@pytest.mark.parametrize("raw_subject", ["http://example.test", "http://:8080"])
def test_webpush_subject_rejects_non_local_http_with_exact_message(
    monkeypatch: pytest.MonkeyPatch,
    raw_subject: str,
) -> None:
    monkeypatch.delenv("VAPID_SUBJECT", raising=False)
    settings = NotificationSettings(_allow_missing=True, vapid_subject=raw_subject)
    with pytest.raises(ValueError) as exc_info:
        _ = settings.WEBPUSH_SUBJECT
    assert (
        str(exc_info.value)
        == "Insecure http scheme is only allowed for localhost testing"
    )


@pytest.mark.parametrize("environment", ["development", "testing", "local"])
def test_api_smtp_validation_allows_empty_values_in_dev_environments(
    environment: str,
) -> None:
    assert (
        validate_api_smtp_configuration(
            environment=environment,
            smtp_host="",
            smtp_port=0,
        )
        is None
    )


def test_api_smtp_validation_requires_host_outside_development() -> None:
    with pytest.raises(ValueError) as exc_info:
        validate_api_smtp_configuration(
            environment="production",
            smtp_host="   ",
            smtp_port=587,
        )
    assert (
        str(exc_info.value)
        == "SMTP_HOST is required for non-development API password-reset delivery"
    )


@pytest.mark.parametrize("port", [1, 65535])
def test_api_smtp_validation_accepts_port_boundaries(port: int) -> None:
    assert (
        validate_api_smtp_configuration(
            environment="production",
            smtp_host="mail.example.test",
            smtp_port=port,
        )
        is None
    )


@pytest.mark.parametrize("port", [-1, 0, 65536])
def test_api_smtp_validation_rejects_out_of_range_ports_with_exact_message(
    port: int,
) -> None:
    with pytest.raises(ValueError) as exc_info:
        validate_api_smtp_configuration(
            environment="production",
            smtp_host="mail.example.test",
            smtp_port=port,
        )
    assert (
        str(exc_info.value)
        == "SMTP_PORT must be between 1 and 65535 for non-development API delivery"
    )
