"""Focused closure tests for the base settings helpers."""

from __future__ import annotations

import logging
import os
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from pydantic import ValidationError
from pydantic_settings import BaseSettings, SettingsConfigDict

import app.core.config.base as base
from app.core.logging import _redact_free_text
from app.core.settings_sources import (
    resolve_env_file,
    should_allow_development_defaults,
)


def _missing_error(*locations: tuple[object, ...]) -> ValidationError:
    return ValidationError.from_exception_data(
        "BaseSettings",
        [{"type": "missing", "loc": location, "input": None} for location in locations],
    )


def test_resolve_env_file_handles_missing_example_and_empty_override(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("ENV_EXAMPLE_PATH", raising=False)
    monkeypatch.delenv("ENV_FILE_PATH", raising=False)
    assert base._resolve_env_file(tmp_path) is None

    monkeypatch.setenv("ENV_FILE_PATH", "")
    assert base._resolve_env_file(tmp_path) is None

    monkeypatch.setenv("ENV_FILE_PATH", str(tmp_path / "missing.env"))
    assert base._resolve_env_file(tmp_path) is None

    # An empty optional override behaves like an unset override and must not
    # turn Path("") into the process working directory.
    monkeypatch.setenv("ENV_EXAMPLE_PATH", "")
    monkeypatch.delenv("ENV_FILE_PATH", raising=False)
    candidate = tmp_path / ".env"
    candidate.write_text("DATABASE_URL=sqlite\n", encoding="utf-8")
    assert base._resolve_env_file(tmp_path) == candidate


def test_resolve_env_file_warns_for_explicit_example_copy(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    example = tmp_path / "example.env"
    candidate = tmp_path / "candidate.env"
    example.write_bytes(b"DATABASE_URL=example\n")
    candidate.write_bytes(example.read_bytes())
    monkeypatch.setenv("ENV_EXAMPLE_PATH", str(example))
    monkeypatch.setenv("ENV_FILE_PATH", str(candidate))

    with caplog.at_level(logging.WARNING):
        assert base._resolve_env_file(tmp_path) == candidate

    assert "identical" in caplog.text
    messages = [
        str(getattr(record, "msg", ""))
        + " "
        + str(getattr(record, "msg", {}).get("message", ""))
        if isinstance(getattr(record, "msg", None), dict)
        else record.getMessage()
        for record in caplog.records
    ]
    # Log records pass through the PII redactor, which can mask digit runs in the
    # random pytest temp directory; compare with the paths as the logger renders them.
    assert any(_redact_free_text(str(candidate)) in message for message in messages)
    assert any(_redact_free_text(str(example)) in message for message in messages)


def test_resolve_env_file_accepts_explicit_candidate_with_real_values(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    example = tmp_path / "example.env"
    candidate = tmp_path / "candidate.env"
    example.write_bytes(b"example")
    candidate.write_bytes(b"real-value")
    monkeypatch.setenv("ENV_EXAMPLE_PATH", str(example))
    monkeypatch.setenv("ENV_FILE_PATH", str(candidate))

    assert base._resolve_env_file(tmp_path) == candidate


def test_resolve_env_file_accepts_explicit_candidate_without_example(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    candidate = tmp_path / "candidate.env"
    candidate.write_bytes(b"real-value")
    monkeypatch.setenv("ENV_EXAMPLE_PATH", str(tmp_path / "missing.example"))
    monkeypatch.setenv("ENV_FILE_PATH", str(candidate))

    assert base._resolve_env_file(tmp_path) == candidate


def test_resolve_env_file_handles_unreadable_explicit_candidate(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    example = tmp_path / "example.env"
    candidate = tmp_path / "candidate.env"
    example.write_bytes(b"example")
    candidate.write_bytes(b"candidate")
    original_read_bytes = Path.read_bytes

    def read_bytes(path: Path) -> bytes:
        if path == candidate:
            raise OSError("permission denied")
        return original_read_bytes(path)

    monkeypatch.setattr(Path, "read_bytes", read_bytes)
    monkeypatch.setenv("ENV_EXAMPLE_PATH", str(example))
    monkeypatch.setenv("ENV_FILE_PATH", str(candidate))

    assert base._resolve_env_file(tmp_path) == candidate


@pytest.mark.parametrize("candidate_name", [".env", ".env.local"])
def test_resolve_env_file_finds_default_candidates(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, candidate_name: str
) -> None:
    monkeypatch.delenv("ENV_FILE_PATH", raising=False)
    monkeypatch.delenv("ENV_EXAMPLE_PATH", raising=False)
    candidate = tmp_path / candidate_name
    candidate.write_text("DATABASE_URL=sqlite\n", encoding="utf-8")

    assert base._resolve_env_file(tmp_path) == candidate


def test_resolve_env_file_warns_for_default_env_copy(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    example = tmp_path / ".env.example"
    candidate = tmp_path / ".env"
    content = b"SECRET_KEY=example\n"
    example.write_bytes(content)
    candidate.write_bytes(content)
    monkeypatch.delenv("ENV_FILE_PATH", raising=False)
    monkeypatch.delenv("ENV_EXAMPLE_PATH", raising=False)

    with caplog.at_level(logging.WARNING):
        assert base._resolve_env_file(tmp_path) == candidate

    assert "identical" in caplog.text
    messages = [
        str(getattr(record, "msg", ""))
        + " "
        + str(getattr(record, "msg", {}).get("message", ""))
        if isinstance(getattr(record, "msg", None), dict)
        else record.getMessage()
        for record in caplog.records
    ]
    # Log records pass through the PII redactor, which can mask digit runs in the
    # random pytest temp directory; compare with the paths as the logger renders them.
    assert any(_redact_free_text(str(candidate)) in message for message in messages)
    assert any(_redact_free_text(str(example)) in message for message in messages)


@pytest.mark.parametrize("explicit", [False, True], ids=["default", "explicit"])
def test_resolve_env_file_warning_keeps_both_path_arguments(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, explicit: bool
) -> None:
    """Pass native text to logging while retaining the concrete Path result."""
    example = tmp_path / ("example.env" if explicit else ".env.example")
    candidate = tmp_path / ("candidate.env" if explicit else ".env")
    content = b"SECRET_KEY=example\n"
    example.write_bytes(content)
    candidate.write_bytes(content)
    if explicit:
        monkeypatch.setenv("ENV_FILE_PATH", str(candidate))
        monkeypatch.setenv("ENV_EXAMPLE_PATH", str(example))
    else:
        monkeypatch.delenv("ENV_FILE_PATH", raising=False)
        monkeypatch.delenv("ENV_EXAMPLE_PATH", raising=False)

    with patch.object(base._logger, "warning") as warning:
        resolved = base._resolve_env_file(tmp_path)

    assert resolved == candidate
    assert isinstance(resolved, Path)
    warning.assert_called_once()
    assert warning.call_args is not None
    args = warning.call_args.args
    assert args[0] == (
        "%s is identical to %s; update it with real secrets before deploying."
    )
    assert type(args[1]) is str
    assert type(args[2]) is str
    assert args[1] == str(candidate)
    assert args[2] == str(example)


def test_resolve_env_file_accepts_default_env_with_real_values(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    example = tmp_path / ".env.example"
    candidate = tmp_path / ".env"
    example.write_bytes(b"example")
    candidate.write_bytes(b"real-value")
    monkeypatch.delenv("ENV_FILE_PATH", raising=False)
    monkeypatch.delenv("ENV_EXAMPLE_PATH", raising=False)

    assert base._resolve_env_file(tmp_path) == candidate


def test_resolve_env_file_handles_unreadable_default_env(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    example = tmp_path / ".env.example"
    candidate = tmp_path / ".env"
    example.write_bytes(b"example")
    candidate.write_bytes(b"candidate")
    original_read_bytes = Path.read_bytes

    def read_bytes(path: Path) -> bytes:
        if path == candidate:
            raise OSError("permission denied")
        return original_read_bytes(path)

    monkeypatch.setattr(Path, "read_bytes", read_bytes)
    monkeypatch.delenv("ENV_FILE_PATH", raising=False)
    monkeypatch.delenv("ENV_EXAMPLE_PATH", raising=False)

    assert base._resolve_env_file(tmp_path) == candidate


def test_base_settings_formats_unusual_missing_locations() -> None:
    error = _missing_error((), (1,), ("SECRET_KEY",))
    with patch.object(BaseSettings, "__init__", side_effect=error):
        with pytest.raises(
            RuntimeError, match="Missing required environment variables"
        ):
            base.BaseAppSettings()


def test_base_settings_reraises_non_missing_validation_errors() -> None:
    class TypedSettings(base.BaseAppSettings):
        count: int
        model_config = SettingsConfigDict(env_file=None)

    with pytest.raises(ValidationError):
        TypedSettings(count="not-an-integer")


def test_development_fallback_fields_normalize_non_tuple_storage() -> None:
    settings = base.BaseAppSettings.model_construct()
    object.__setattr__(settings, "_development_fallback_fields", ["DATABASE_URL"])

    assert settings.development_fallback_fields == ("DATABASE_URL",)
    assert settings.has_development_fallbacks is True

    object.__setattr__(settings, "_development_fallback_fields", ("SECRET_KEY",))
    assert settings.development_fallback_fields == ("SECRET_KEY",)


def test_validation_helpers_reject_invalid_values() -> None:
    assert base._coerce_int_list(["1", "not-an-int"]) == [1]

    with pytest.raises(ValueError, match="must not be empty"):
        base._validate_non_empty("  ", label="value")
    with pytest.raises(ValueError, match="greater than zero"):
        base._validate_positive_int(0, label="count")
    with pytest.raises(ValueError, match="zero or positive"):
        base._validate_non_negative_int(-1, label="offset")
    with pytest.raises(ValueError, match="greater than zero"):
        base._validate_positive_float(0.0, label="timeout")


def test_load_file_secret_raises_for_unreadable_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    path = tmp_path / "missing-secret"
    monkeypatch.setenv("SECRET_KEY_FILE", str(path))

    with pytest.raises(
        ValueError,
        match="unable to read configured secret file for SECRET_KEY_FILE",
    ) as exc_info:
        base._load_file_secret("SECRET_KEY_FILE", "fallback")

    message = str(exc_info.value)
    assert str(path) not in message
    assert "No such file or directory" not in message


def test_development_defaults_are_blocked_when_env_file_exists(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    with patch.object(base, "_ENV_FILE", tmp_path / ".env"):
        assert base._should_allow_development_defaults() is False


def test_development_defaults_cover_production_ci_and_missing_field_policies(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.setenv("ENVIRONMENT", "production")
    with patch.object(base, "_ENV_FILE", None):
        assert base._should_allow_development_defaults() is False

    monkeypatch.setenv("ENVIRONMENT", "unknown")
    with patch.object(base, "_ENV_FILE", None):
        assert base._should_allow_development_defaults() is False

    monkeypatch.setenv("ENVIRONMENT", "development")
    with patch.object(base, "_ENV_FILE", None):
        assert base._should_allow_development_defaults(["DATABASE_URL"]) is True
        assert base._should_allow_development_defaults(["UNSUPPORTED"]) is False


def test_development_fallbacks_fill_database_and_secret(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class FallbackSettings(base.BaseAppSettings):
        database_url: str
        secret_key: str
        model_config = SettingsConfigDict(env_file=None)

    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("SECRET_KEY", raising=False)
    monkeypatch.setenv("ENVIRONMENT", "development")
    with patch.object(base, "_ENV_FILE", None):
        settings = FallbackSettings(_allow_missing=True)

    assert settings.database_url == "sqlite+aiosqlite:///./dev.db"
    assert settings.secret_key
    assert settings.has_development_fallbacks is True


def test_development_fallbacks_reject_unknown_required_field(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class UnsupportedSettings(base.BaseAppSettings):
        unsupported: str
        model_config = SettingsConfigDict(env_file=None)

    monkeypatch.delenv("UNSUPPORTED", raising=False)
    monkeypatch.setenv("ENVIRONMENT", "development")
    with patch.object(base, "_ENV_FILE", None):
        with pytest.raises(RuntimeError, match="UNSUPPORTED"):
            UnsupportedSettings(_allow_missing=True)


def test_development_defaults_generic_secret_check(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("SECRET_KEY", raising=False)
    with patch.object(base, "_ENV_FILE", None):
        assert base._should_allow_development_defaults() is True

    monkeypatch.setenv("SECRET_KEY", "configured")
    with patch.object(base, "_ENV_FILE", None):
        assert base._should_allow_development_defaults() is False


class _WarningRecorder:
    def __init__(self) -> None:
        self.warnings: list[tuple[tuple[object, ...], dict[str, object]]] = []

    def warning(self, *args: object, **kwargs: object) -> None:
        self.warnings.append((args, kwargs))


def test_resolve_env_file_does_not_warn_when_env_local_matches_example(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from app.core.settings_sources import resolve_env_file

    monkeypatch.delenv("ENV_FILE_PATH", raising=False)
    monkeypatch.delenv("ENV_EXAMPLE_PATH", raising=False)
    content = b"SECRET_KEY=example\n"
    (tmp_path / ".env.example").write_bytes(content)
    env_local = tmp_path / ".env.local"
    env_local.write_bytes(content)
    recorder = _WarningRecorder()

    resolved = resolve_env_file(tmp_path, logger=recorder)

    assert resolved == env_local
    assert recorder.warnings == []


def test_resolve_env_file_precedence_and_non_file_override(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from app.core.settings_sources import resolve_env_file

    monkeypatch.delenv("ENV_EXAMPLE_PATH", raising=False)
    monkeypatch.setenv("ENV_FILE_PATH", str(tmp_path))
    recorder = _WarningRecorder()
    assert resolve_env_file(tmp_path, logger=recorder) is None

    monkeypatch.delenv("ENV_FILE_PATH", raising=False)
    env_file = tmp_path / ".env"
    env_local = tmp_path / ".env.local"
    env_file.write_text("DATABASE_URL=sqlite\n", encoding="utf-8")
    env_local.write_text("DATABASE_URL=other\n", encoding="utf-8")

    assert resolve_env_file(tmp_path, logger=recorder) == env_file
    assert recorder.warnings == []


_PRESENT_ENV_VALUE = "configured"


@pytest.mark.parametrize(
    ("env_vars", "env_file_present", "missing", "expected"),
    [
        ({}, False, None, False),
        ({"ENVIRONMENT": ""}, False, None, False),
        ({"ENVIRONMENT": "staging"}, False, None, False),
        ({"ENVIRONMENT": "PRODUCTION"}, False, None, False),
        (
            {"ENVIRONMENT": "PRODUCTION", "CI": "true", "GITHUB_ACTIONS": "true"},
            False,
            None,
            False,
        ),
        ({"ENVIRONMENT": "staging", "GITHUB_ACTIONS": "true"}, False, None, True),
        ({"GITHUB_ACTIONS": "true"}, False, None, True),
        ({"ENVIRONMENT": "staging", "GITHUB_ACTIONS": "TRUE"}, False, None, False),
        ({"ENVIRONMENT": "staging", "GITHUB_ACTIONS": "false"}, False, None, False),
        ({"ENVIRONMENT": "staging", "CI": "true"}, False, None, True),
        ({"ENVIRONMENT": "staging", "CI": "TRUE"}, False, None, False),
        ({"ENVIRONMENT": "development"}, True, None, False),
        ({"ENVIRONMENT": "development", "CI": "true"}, True, None, True),
        ({"ENVIRONMENT": "development", "GITHUB_ACTIONS": "true"}, True, None, True),
        (
            {"ENVIRONMENT": "development", "DATABASE_URL": "sqlite:///a.db"},
            False,
            None,
            False,
        ),
        (
            {"ENVIRONMENT": "development", "SECRET_KEY": _PRESENT_ENV_VALUE},
            False,
            None,
            False,
        ),
        ({"ENVIRONMENT": "development"}, False, ["DATABASE_URL"], True),
        ({"ENVIRONMENT": "development"}, False, ["SECRET_KEY"], True),
        (
            {"ENVIRONMENT": "development"},
            False,
            ["DATABASE_URL", "SECRET_KEY"],
            True,
        ),
        ({"ENVIRONMENT": "development"}, False, ["DATABASE_URL", "OTHER"], False),
        ({"ENVIRONMENT": "development"}, False, [], True),
    ],
)
def test_should_allow_development_defaults_matrix(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    env_vars: dict[str, str],
    env_file_present: bool,
    missing: list[str] | None,
    expected: bool,
) -> None:
    from app.core.settings_sources import should_allow_development_defaults

    for name in ("ENVIRONMENT", "CI", "GITHUB_ACTIONS", "DATABASE_URL", "SECRET_KEY"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env_vars.items():
        monkeypatch.setenv(name, value)
    env_file = tmp_path / ".env" if env_file_present else None

    assert should_allow_development_defaults(missing, env_file=env_file) is expected


@pytest.mark.parametrize(
    ("env_map", "expected"),
    [
        ({"ENVIRONMENT": "development"}, True),
        ({"CI": "true"}, True),
        ({"GITHUB_ACTIONS": "true"}, True),
        ({"ENVIRONMENT": "development", "DATABASE_URL": "sqlite:///a.db"}, False),
        (
            {"ENVIRONMENT": "development", "SECRET_KEY": _PRESENT_ENV_VALUE},
            False,
        ),
    ],
)
def test_should_allow_development_defaults_uses_exact_uppercase_env_names(
    monkeypatch: pytest.MonkeyPatch,
    env_map: dict[str, str],
    expected: bool,
) -> None:
    import os

    from app.core.settings_sources import should_allow_development_defaults

    monkeypatch.setattr(os, "environ", dict(env_map))

    assert should_allow_development_defaults(None, env_file=None) is expected


def test_resolve_env_file_leaves_the_secrets_file_closed_without_an_example(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    candidate = tmp_path / "candidate.env"
    candidate.write_bytes(b"real-value")
    monkeypatch.setenv("ENV_EXAMPLE_PATH", str(tmp_path / "missing.example"))
    monkeypatch.setenv("ENV_FILE_PATH", str(candidate))
    original_read_bytes = Path.read_bytes
    read: list[Path] = []

    def read_bytes(path: Path) -> bytes:
        read.append(path)
        return original_read_bytes(path)

    monkeypatch.setattr(Path, "read_bytes", read_bytes)

    assert resolve_env_file(tmp_path, logger=MagicMock()) == candidate
    assert candidate not in read


@pytest.mark.parametrize("flag", ["CI", "GITHUB_ACTIONS"])
def test_either_ci_flag_allows_development_defaults_beside_an_env_file(
    monkeypatch: pytest.MonkeyPatch, flag: str
) -> None:
    # A plain mapping keeps the names case-sensitive on every platform.
    monkeypatch.setattr(os, "environ", {flag: "true"})

    assert should_allow_development_defaults(env_file=Path(".env")) is True


def test_a_placeholder_is_recognized_in_any_letter_case():
    varied = "".join(map(chr, range(ord("A"), ord("Z") + 1)))

    assert base._is_placeholder_or_repeated_secret(f"Change-Me-{varied}")
    assert not base._is_placeholder_or_repeated_secret(varied)
