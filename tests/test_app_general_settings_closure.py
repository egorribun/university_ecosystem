"""Focused tests for AppGeneralSettings validators and derived properties."""

import pytest
from pydantic import ValidationError

from app.core.config.app_gen import AppGeneralSettings


def test_environment_is_normalized_and_development_is_cached():
    settings = AppGeneralSettings(_allow_missing=True, environment="  TEST ")

    assert settings.environment == "test"
    assert settings.is_development is True
    assert settings.is_development is True


def test_production_is_not_a_development_environment():
    settings = AppGeneralSettings(_allow_missing=True, environment="production")

    assert settings.is_development is False


def test_unknown_environment_is_rejected():
    with pytest.raises(ValidationError, match="Unknown ENVIRONMENT value"):
        AppGeneralSettings(_allow_missing=True, environment="prod")


def test_environment_is_required_even_when_development_fallbacks_are_allowed(
    monkeypatch,
):
    monkeypatch.delenv("ENVIRONMENT", raising=False)

    with pytest.raises(RuntimeError, match="ENVIRONMENT"):
        AppGeneralSettings(_allow_missing=True, _env_file=None)


def test_campus_timezone_defaults_to_utc_and_normalizes_iana_key():
    assert (
        AppGeneralSettings(
            _allow_missing=True, environment="development"
        ).campus_timezone
        == "UTC"
    )
    settings = AppGeneralSettings(
        _allow_missing=True,
        environment="development",
        campus_timezone=" Europe/Istanbul ",
    )

    assert settings.campus_timezone == "Europe/Istanbul"


@pytest.mark.parametrize("value", ("", "Not/A_Real_Zone"))
def test_invalid_campus_timezone_is_rejected(value: str):
    with pytest.raises(ValidationError, match="CAMPUS_TIMEZONE"):
        AppGeneralSettings(
            _allow_missing=True, environment="development", campus_timezone=value
        )


@pytest.mark.parametrize(
    ("raw", "expected"),
    (
        (" api ", "api"),
        ("OUTBOX-WORKER", "outbox-worker"),
        ("notifications-worker", "notifications-worker"),
    ),
)
def test_app_process_role_is_normalized_against_the_closed_allowlist(
    raw: str, expected: str
) -> None:
    settings = AppGeneralSettings(
        _allow_missing=True, environment="development", app_process_role=raw
    )

    assert settings.app_process_role == expected


def test_unknown_app_process_role_is_rejected() -> None:
    with pytest.raises(ValidationError, match="APP_PROCESS_ROLE"):
        AppGeneralSettings(
            _allow_missing=True,
            environment="development",
            app_process_role="api-worker-typo",
        )


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("false", False),
        ("0", False),
        ("no", False),
        ("off", False),
        ("", False),
        ("yes", True),
    ],
)
def test_auto_create_schema_accepts_string_switches(raw: str, expected: bool):
    settings = AppGeneralSettings(
        _allow_missing=True,
        environment="development",
        auto_create_schema=raw,
    )

    assert settings.auto_create_schema is expected


def test_auto_create_schema_accepts_boolean_and_uses_environment_default():
    assert (
        AppGeneralSettings(
            _allow_missing=True, environment="development", auto_create_schema=True
        ).auto_create_schema
        is True
    )
    assert (
        AppGeneralSettings(
            _allow_missing=True, environment="production", auto_create_schema=False
        ).auto_create_schema
        is False
    )
    assert (
        AppGeneralSettings(
            _allow_missing=True, environment="development"
        ).auto_create_schema
        is True
    )
    assert (
        AppGeneralSettings(
            _allow_missing=True, environment="production"
        ).auto_create_schema
        is False
    )


def test_metrics_allowlist_entries_coerces_strings_and_iterables():
    assert AppGeneralSettings(
        _allow_missing=True,
        environment="development",
        metrics_allowlist=" 10, /health, , /ready ",
    ).metrics_allowlist_entries == ["10", "/health", "/ready"]
    assert AppGeneralSettings(
        _allow_missing=True,
        environment="development",
        metrics_allowlist=[" /metrics ", " 42 ", ""],
    ).metrics_allowlist_entries == ["/metrics", "42"]
    assert (
        AppGeneralSettings(
            _allow_missing=True, environment="development", metrics_allowlist=""
        ).metrics_allowlist_entries
        == []
    )
