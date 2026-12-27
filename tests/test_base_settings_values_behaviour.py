"""Behavioural tests for base settings coercion, key generation, and validation."""

from __future__ import annotations

import base64
import secrets
from pathlib import Path
from unittest.mock import patch

import pytest
from pydantic import ValidationError, model_validator
from pydantic_settings import SettingsConfigDict

from app.core.config import base as base_module
from app.core.config.base import (
    BaseAppSettings,
    _coerce_str_list,
    _generate_development_secret_key,
    _should_allow_development_defaults,
)


def test_coerce_str_list_handles_comma_strings_iterables_and_empty_inputs() -> None:
    assert _coerce_str_list("alpha beta, gamma, , delta ") == [
        "alpha beta",
        "gamma",
        "delta",
    ]
    assert _coerce_str_list([" x ", 42, "  "]) == ["x", "42"]
    assert _coerce_str_list(None) == []
    assert _coerce_str_list("") == []


def test_generate_development_secret_key_returns_distinct_32_byte_tokens(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    first = _generate_development_secret_key()
    second = _generate_development_secret_key()

    assert first != second
    assert len(first) == 43
    assert len(second) == 43
    assert len(base64.urlsafe_b64decode(first + "=")) == 32
    assert len(base64.urlsafe_b64decode(second + "=")) == 32

    monkeypatch.setattr(secrets, "DEFAULT_ENTROPY", 16)
    explicit_length = _generate_development_secret_key()
    assert len(explicit_length) == 43
    assert len(base64.urlsafe_b64decode(explicit_length + "=")) == 32


def test_should_allow_development_defaults_respects_module_env_file(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("SECRET_KEY", raising=False)

    with patch.object(base_module, "_ENV_FILE", tmp_path / ".env"):
        assert _should_allow_development_defaults() is False
    with patch.object(base_module, "_ENV_FILE", None):
        assert _should_allow_development_defaults() is True


def test_base_app_settings_formats_missing_string_and_non_string_locations() -> None:
    class _MissingLocationsSettings(BaseAppSettings):
        model_config = SettingsConfigDict(env_file=None)

        @model_validator(mode="before")
        @classmethod
        def _raise_missing(cls, _values: object) -> object:
            raise ValidationError.from_exception_data(
                "Sample",
                [
                    {"type": "missing", "loc": (1,), "input": None},
                    {"type": "missing", "loc": ("secret_key",), "input": None},
                ],
            )

    with pytest.raises(RuntimeError) as caught:
        _MissingLocationsSettings()

    assert str(caught.value).startswith(
        "Missing required environment variables: 1, SECRET_KEY."
    )
    assert caught.value.missing_required == ("1", "SECRET_KEY")


def test_base_app_settings_fallback_and_non_missing_error_handling(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _FallbackSettings(BaseAppSettings):
        database_url: str
        secret_key: str
        model_config = SettingsConfigDict(env_file=None)

    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("SECRET_KEY", raising=False)
    loaded = _FallbackSettings(_allow_missing=True)
    assert loaded.database_url == "sqlite+aiosqlite:///./dev.db"
    assert len(loaded.secret_key) == 43
    assert loaded.has_development_fallbacks is True
    assert loaded.development_fallback_fields == ("database_url", "secret_key")

    class _TypedSettings(BaseAppSettings):
        retries: int
        model_config = SettingsConfigDict(env_file=None)

    with pytest.raises(ValidationError):
        _TypedSettings(retries="invalid")
