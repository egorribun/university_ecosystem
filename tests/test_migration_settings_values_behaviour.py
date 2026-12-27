"""Behavioural tests for migration database settings resolution."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from app.core import migration_settings


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    controlled = {
        "database_url",
        "database_url_file",
        "environment",
        "ci",
        "github_actions",
        "env_file_path",
        "env_example_path",
    }
    for key in tuple(os.environ):
        if key.casefold() in controlled:
            monkeypatch.delenv(key)
    monkeypatch.setenv("ENVIRONMENT", "production")


def test_load_migration_settings_warns_through_logger_when_env_matches_example(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    sample_content = "DATABASE_URL=sqlite:///identical.db\n"
    example_file = tmp_path / ".env.example"
    env_file = tmp_path / ".env"
    example_file.write_text(sample_content, encoding="utf-8")
    env_file.write_text(sample_content, encoding="utf-8")
    monkeypatch.setenv("ENV_EXAMPLE_PATH", str(example_file))
    monkeypatch.setenv("ENV_FILE_PATH", str(env_file))

    source = migration_settings.load_migration_settings()

    assert source == migration_settings.MigrationSettings(
        "sqlite:///identical.db", "configured"
    )
    assert not source.has_development_fallbacks


def test_load_migration_settings_tracks_default_and_missing_provenance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ENV_FILE_PATH", "")
    missing = migration_settings.load_migration_settings()
    assert missing == migration_settings.MigrationSettings(None, "missing")
    assert migration_settings.database_dialect_for_models() == "postgresql"
    assert (
        migration_settings.resolve_migration_url(missing, ini_url="sqlite:///ini.db")
        == "sqlite:///ini.db"
    )

    monkeypatch.setenv("ENVIRONMENT", "development")
    dev = migration_settings.load_migration_settings()
    assert dev.source == "development-default"
    assert dev.has_development_fallbacks
    assert migration_settings.database_dialect_for_models() == "sqlite"
    assert (
        migration_settings.resolve_migration_url(dev, ini_url="sqlite:///ini.db")
        == "sqlite:///ini.db"
    )
