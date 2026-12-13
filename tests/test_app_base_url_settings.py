"""``APP_BASE_URL`` follows the public frontend origin outside development."""

from __future__ import annotations

import secrets

import pytest
from pydantic import ValidationError

from app.core.config import Settings
from tests.test_aud467_settings_integration_environment import (
    _valid_production_settings,
)


def _production_values(**updates: object) -> dict[str, object]:
    values = _valid_production_settings()
    values["environment"] = "production"
    values["elasticsearch_password"] = secrets.token_urlsafe(32)
    values["_env_file"] = None
    values.update(updates)
    return values


def test_unset_base_url_defaults_to_the_frontend_origin() -> None:
    settings = Settings(
        **_production_values(
            frontend_origin="https://campus.example.org",
            frontend_origins="https://campus.example.org",
        )
    )

    assert settings.app_base_url == ""
    assert settings.app_base_url_clean == "https://campus.example.org"
    # The development default must not leak into the production CORS allow-list.
    assert settings.cors_allow_origins_list == ["https://campus.example.org"]


def test_explicit_base_url_still_wins_over_the_frontend_origin() -> None:
    settings = Settings(
        **_production_values(
            app_base_url="https://app.example.org/",
            frontend_origin="https://campus.example.org",
            frontend_origins="https://campus.example.org",
        )
    )

    assert settings.app_base_url_clean == "https://app.example.org"
    assert settings.cors_allow_origins_list == [
        "https://campus.example.org",
        "https://app.example.org",
    ]


def test_development_keeps_the_local_frontend_default() -> None:
    settings = Settings(_allow_missing=True)
    settings.environment = "development"

    assert settings.app_base_url_clean == "http://localhost:5173"


@pytest.mark.parametrize("environment", ["staging", "production"])
@pytest.mark.parametrize(
    "base_url",
    [
        "http://campus.example.org",
        "https://localhost:5173",
        "https://127.0.0.1",
        "https://[::1]",
        "https://ue.localhost",
        "campus.example.org",
        "https://",
    ],
)
def test_explicit_non_public_base_url_is_rejected(
    environment: str, base_url: str
) -> None:
    settings = Settings(_allow_missing=True)
    settings.environment = environment
    settings.app_process_role = "api"
    settings.app_base_url = base_url

    with pytest.raises(ValueError, match="APP_BASE_URL must be a public https://"):
        settings._require_public_app_base_url()


@pytest.mark.parametrize("environment", ["staging", "production"])
def test_public_https_base_url_and_unset_value_are_accepted(environment: str) -> None:
    settings = Settings(_allow_missing=True)
    settings.environment = environment
    settings.app_process_role = "api"
    for value in ("https://campus.example.org", "  ", ""):
        settings.app_base_url = value
        assert settings._require_public_app_base_url() is settings


@pytest.mark.parametrize(
    ("environment", "role"),
    [
        ("development", "api"),
        ("testing", "api"),
        ("production", "outbox-worker"),
        ("production", "notifications-worker"),
    ],
)
def test_guard_only_applies_to_the_staging_and_production_api(
    environment: str, role: str
) -> None:
    settings = Settings(_allow_missing=True)
    settings.environment = environment
    settings.app_process_role = role
    settings.app_base_url = "http://localhost:5173"

    assert settings._require_public_app_base_url() is settings


def test_construction_rejects_a_copied_development_base_url() -> None:
    with pytest.raises(ValidationError, match="APP_BASE_URL must be a public https://"):
        Settings(**_production_values(app_base_url="http://localhost:5173"))
