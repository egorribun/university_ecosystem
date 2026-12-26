"""Branch closure tests for composed Settings behavior."""

from functools import cached_property
from types import SimpleNamespace
from typing import ClassVar
from uuid import uuid4

import pytest

from app.core import config
from app.core.config import Settings
from app.core.config.__init__ import DatabaseSettings, SecuritySettings, _NamespaceView
from tests.helpers.log_events import captured_log_events


def test_dependent_settings_skips_cache_warning_for_non_redis_backend():
    settings = Settings(_allow_missing=True)
    settings.environment = "production"
    settings.event_file_scanner_enabled = True
    settings.cache_backend = "memory"
    settings.revocation_redis_url = "redis://revocation.internal:6379/0"
    settings.database_pool_size = 5
    settings.database_max_overflow = 10
    settings.database_read_replica_url = ""

    assert settings._validate_dependent_settings() is settings


def test_dependent_settings_accepts_custom_redis_url_without_warning_path():
    settings = Settings(_allow_missing=True)
    settings.environment = "production"
    settings.event_file_scanner_enabled = True
    settings.cache_backend = "redis"
    settings.cache_redis_url = "redis://cache.internal:6379/0"
    settings.revocation_redis_url = "redis://revocation.internal:6379/0"
    settings.database_pool_size = 5
    settings.database_max_overflow = 10
    settings.database_read_replica_url = ""

    assert settings._validate_dependent_settings() is settings


def test_dependent_settings_requires_revocation_url_outside_development():
    settings = Settings(_allow_missing=True)
    settings.environment = "production"
    settings.event_file_scanner_enabled = True
    settings.revocation_redis_url = ""

    with pytest.raises(ValueError, match="REVOCATION_REDIS_URL is required"):
        settings._validate_dependent_settings()


def test_dependent_settings_requires_distinct_revocation_process():
    settings = Settings(_allow_missing=True)
    settings.environment = "production"
    settings.event_file_scanner_enabled = True
    settings.cache_redis_url = "redis://cache.internal:6379/0"
    settings.revocation_redis_url = "redis://cache.internal:6379/9"

    with pytest.raises(ValueError, match="must use a distinct Redis process"):
        settings._validate_dependent_settings()


def test_dependent_settings_rejects_reused_cache_and_revocation_credentials():
    settings = Settings(_allow_missing=True)
    settings.environment = "production"
    settings.event_file_scanner_enabled = True
    settings.cache_redis_url = "redis://:shared-password@cache.internal:6379/0"
    settings.revocation_redis_url = (
        "redis://:shared-password@revocation.internal:6379/0"
    )

    with pytest.raises(ValueError, match="must not reuse CACHE_REDIS_URL credentials"):
        settings._validate_dependent_settings()


@pytest.mark.parametrize("role", ("outbox-worker", "notifications-worker"))
def test_only_explicit_worker_roles_may_disable_revocation_redis_access(
    role: str,
) -> None:
    """Background workers do not receive security-store credentials or access."""

    settings = Settings(_allow_missing=True)
    settings.environment = "production"
    settings.event_file_scanner_enabled = True
    settings.app_process_role = role
    settings.revocation_redis_access_enabled = False
    settings.revocation_redis_url = "redis://127.0.0.1:6380/0"

    assert settings._validate_dependent_settings() is settings


@pytest.mark.parametrize(
    ("role", "access_enabled", "message"),
    (
        ("api", False, "restricted to non-auth worker roles"),
        ("outbox-worker", True, "must disable REVOCATION_REDIS_ACCESS_ENABLED"),
        (
            "notifications-worker",
            True,
            "must disable REVOCATION_REDIS_ACCESS_ENABLED",
        ),
    ),
)
def test_revocation_access_mode_cannot_silently_disable_auth_capable_roles(
    role: str, access_enabled: bool, message: str
) -> None:
    settings = Settings(_allow_missing=True)
    settings.environment = "production"
    settings.event_file_scanner_enabled = True
    settings.app_process_role = role
    settings.revocation_redis_access_enabled = access_enabled
    settings.revocation_redis_url = "redis://revocation.internal:6379/0"

    with pytest.raises(ValueError, match=message):
        settings._validate_dependent_settings()


def test_auth_capable_roles_reject_the_default_local_revocation_url() -> None:
    settings = Settings(_allow_missing=True)
    settings.environment = "production"
    settings.event_file_scanner_enabled = True
    settings.app_process_role = "api"
    settings.revocation_redis_access_enabled = True
    settings.revocation_redis_url = "redis://127.0.0.1:6380/0"

    with pytest.raises(ValueError, match="must be explicitly configured"):
        settings._validate_dependent_settings()


def test_app_base_url_clean_prefers_configured_base_url():
    settings = Settings(_allow_missing=True)
    settings.app_base_url = "https://api.example.com/"
    settings.frontend_origin = "https://frontend.example.com/"

    assert settings.app_base_url_clean == "https://api.example.com"


def test_namespace_view_updates_and_deletes_its_own_slots():
    parent = SimpleNamespace()
    view = _NamespaceView(parent, DatabaseSettings)

    view.delegated_attribute = "delegated"
    assert parent.delegated_attribute == "delegated"

    view._mixin_cls = SecuritySettings
    assert view._mixin_cls is SecuritySettings

    del view._mixin_cls
    # A missing delegated attribute is intentionally ignored by __delattr__.
    del view.missing_attribute


_GENERAL_HINT = (
    "Provide real secrets via environment variables or a .env file before deploying."
)
_CI_HINT = (
    "This is permitted for CI/CD pipelines (CI=true detected). "
    "If this step requires real secrets, ensure they are injected "
    "via environment variables."
)
_LOCAL_HINT = (
    "For local development, copy .env.example to .env and replace "
    "the placeholder values before starting the application."
)


@pytest.mark.parametrize(
    ("env_file", "variables", "fields", "hint"),
    [
        (False, {}, ("database_url", "secret_key"), _LOCAL_HINT),
        (False, {"CI": "true"}, ("database_url",), _CI_HINT),
        (False, {"GITHUB_ACTIONS": "true"}, ("database_url",), _CI_HINT),
        (False, {"CI": "1", "GITHUB_ACTIONS": "TRUE"}, (), _LOCAL_HINT),
        (True, {"CI": "true"}, (), ""),
    ],
)
def test_development_fallback_names_the_missing_values_and_the_remedy(
    env_file, variables, fields, hint, monkeypatch, tmp_path
):
    error = RuntimeError("settings are incomplete")
    error.missing_required = ("database_url",)
    fallback = SimpleNamespace(development_fallback_fields=fields)
    asked = []

    def build(**kwargs):
        if kwargs == {"_allow_missing": True}:
            return fallback
        raise error

    def allow(missing_required):
        asked.append(missing_required)
        return True

    monkeypatch.delenv("CI", raising=False)
    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    for name, value in variables.items():
        monkeypatch.setenv(name, value)
    if env_file:
        (tmp_path / ".env").write_text("", encoding="utf-8")
    monkeypatch.setattr(config, "Settings", build)
    monkeypatch.setattr(config, "_base_should_allow", allow)
    monkeypatch.setattr(config, "_PROJECT_ROOT", tmp_path)
    holder = SimpleNamespace(logger=None)

    with captured_log_events(holder) as entries:
        monkeypatch.setattr(config, "_logger", holder.logger)
        assert config._load_settings() is fallback

    names = ", ".join(field.upper() for field in fields)
    hints = f"{_GENERAL_HINT} {hint}" if hint else _GENERAL_HINT
    assert asked == [("database_url",)]
    assert entries == [
        {
            "event": "Falling back to development defaults because settings "
            "initialization failed: %s",
            "log_level": "debug",
            "positional_args": (error,),
            "exc_info": False,
        },
        {
            "event": "Using development defaults for %s because required "
            "environment variables missing. %s",
            "log_level": "warning",
            "positional_args": (names or "DATABASE_URL, SECRET_KEY", hints),
        },
    ]


def test_a_settings_error_is_raised_when_no_fallback_is_allowed(monkeypatch):
    error = RuntimeError("settings are broken")
    asked = []

    def build():
        raise error

    def refuse(missing_required):
        asked.append(missing_required)
        return False

    monkeypatch.setattr(config, "Settings", build)
    monkeypatch.setattr(config, "_base_should_allow", refuse)

    with pytest.raises(RuntimeError) as raised:
        config._load_settings()

    assert raised.value is error
    assert asked == [None]


class _BaseView:
    @property
    def inherited(self):
        return 1


class _View(_BaseView):
    model_fields: ClassVar = {"field": None}
    model_computed_fields: ClassVar = {"computed": None}

    @cached_property
    def cached(self):
        return 2

    @property
    def _private(self):
        return 3

    def method(self):
        return 4


@pytest.mark.parametrize(
    ("mixin", "names"),
    [
        (_View, ["cached", "computed", "field", "inherited"]),
        (_BaseView, ["inherited"]),
    ],
)
def test_a_namespace_view_lists_only_the_public_settings_of_its_mixin(mixin, names):
    assert dir(_NamespaceView(SimpleNamespace(), mixin)) == names


def test_a_namespace_view_names_its_mixin_in_its_representation() -> None:
    view = _NamespaceView(SimpleNamespace(), SecuritySettings)

    assert repr(view) == "<_NamespaceView(SecuritySettings)>"


def test_warmup_user_ids_keep_the_valid_identifiers_in_order() -> None:
    first, second = uuid4(), uuid4()
    settings = Settings(_allow_missing=True)
    settings.cache_warmup_stats_users = f"{first}, not-an-id ,{second}"

    assert settings.cache_warmup_stats_user_ids == (first, second)
