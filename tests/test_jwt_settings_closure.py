from __future__ import annotations

import builtins
import io
import secrets
import warnings
from pathlib import Path
from unittest.mock import MagicMock

import pytest
from cryptography.fernet import Fernet

import app.core.config.mixins.jwt_settings as jwt_settings_module
from app.core.config.mixins.jwt_settings import JwtSettingsMixin
from app.core.config.security import SecuritySettings


def _development_env(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setenv("SECRET_KEY", "s" * 48)  # pragma: allowlist secret
    monkeypatch.setenv("ALGORITHM", "RS256")
    monkeypatch.setenv("JWT_SIGNING_KEYS", "")
    monkeypatch.setenv("JWT_PRIVATE_KEY_PATH", "")


def _production_env(monkeypatch):
    monkeypatch.setenv(
        "MFA_TOTP_ENCRYPTION_KEYS", f"test-key:{Fernet.generate_key().decode('ascii')}"
    )
    monkeypatch.setenv("MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID", "test-key")
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("SECRET_KEY", secrets.token_urlsafe(48))
    monkeypatch.setenv("INTERNAL_AUTH_TOKEN", "internal-route-token-for-test")
    monkeypatch.setenv("AUDIT_LOG_SECRET", "a" * 48)  # pragma: allowlist secret
    monkeypatch.setenv(
        "INTERNAL_HMAC_SECRET",
        "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!",  # pragma: allowlist secret
    )
    monkeypatch.setenv(
        "TOKEN_HMAC_SECRET", "token-hmac-closure-random-material-0123456789"
    )  # pragma: allowlist secret
    monkeypatch.setenv("ALGORITHM", "RS256")
    monkeypatch.setenv("JWT_PRIVATE_KEY_PATH", "")


def test_signing_key_entropy_accepts_non_key_entry_without_colon(monkeypatch):
    _production_env(monkeypatch)
    monkeypatch.setenv("JWT_SIGNING_KEYS", "plain-entry-without-colon")
    settings = SecuritySettings()
    assert settings.jwt_signing_keys == "plain-entry-without-colon"


def test_algorithm_validator_normalizes_unrecognized_algorithm(monkeypatch):
    _development_env(monkeypatch)
    monkeypatch.setenv("ALGORITHM", "eddsa")
    settings = SecuritySettings()
    assert settings.algorithm == "EDDSA"


def test_algorithm_validator_warns_for_hs256(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "development")
    with warnings.catch_warnings(record=True) as captured:
        warnings.simplefilter("always")
        assert JwtSettingsMixin.validate_jwt_algorithm("HS256") == "HS256"

    assert any("not recommended" in str(item.message) for item in captured)


def test_algorithm_validator_suppresses_expected_test_hs256_warning(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "testing")
    with warnings.catch_warnings(record=True) as captured:
        warnings.simplefilter("always")
        assert JwtSettingsMixin.validate_jwt_algorithm("HS256") == "HS256"

    assert captured == []


def test_production_placeholder_audience_logs_warning(monkeypatch, caplog):
    _production_env(monkeypatch)
    monkeypatch.setenv("JWT_AUDIENCE", "api")
    settings = SecuritySettings()
    assert settings.jwt_audience == "api"
    assert "generic placeholder" in caplog.text


def test_jwt_issuer_is_required_and_normalized(monkeypatch):
    _development_env(monkeypatch)
    assert SecuritySettings(jwt_issuer="  https://issuer.example  ").jwt_issuer == (
        "https://issuer.example"
    )

    with pytest.raises(ValueError, match="JWT_ISSUER must not be empty"):
        SecuritySettings(jwt_issuer="   ")

    with pytest.raises(ValueError, match="JWT_ISSUER contains invalid characters"):
        SecuritySettings(jwt_issuer="issuer\nwith-control")


def test_rs256_private_key_missing_falls_back_only_in_development(monkeypatch):
    _development_env(monkeypatch)
    monkeypatch.setenv("JWT_PRIVATE_KEY_PATH", "app/core/config/mixins/jwt_settings.py")
    loaded = SecuritySettings()
    assert loaded.jwt_signing_key_registry["primary"]

    _development_env(monkeypatch)
    monkeypatch.setenv(
        "JWT_PRIVATE_KEY_PATH", "C:\\missing\\jwt-private-key.pem"
    )  # pragma: allowlist secret
    settings = SecuritySettings()
    assert settings.jwt_signing_key_registry == {"primary": settings.secret_key}

    dummy = type(
        "JwtConfig",
        (JwtSettingsMixin,),
        {
            "jwt_signing_keys": "",
            "jwt_active_kid": None,
            "algorithm": "RS256",
            "jwt_private_key_path": "C:\\missing\\jwt-private-key.pem",  # pragma: allowlist secret
            "secret_key": "s" * 48,  # pragma: allowlist secret
            "environment": "production",
        },
    )()
    with pytest.raises(RuntimeError, match="Failed to load JWT_PRIVATE_KEY_PATH"):
        dummy._build_jwt_signing_key_entries()


def test_active_secret_fails_closed_when_registry_has_no_secret(monkeypatch):
    _development_env(monkeypatch)
    settings = SecuritySettings()

    class _Registry(dict):
        def get(self, key, default=None):
            return None

    monkeypatch.setattr(
        type(settings),
        "jwt_signing_key_registry",
        property(lambda _self: _Registry({"primary": "secret"})),
    )
    settings.jwt_active_kid = "primary"
    with pytest.raises(RuntimeError, match="does not contain the active kid"):
        _ = settings.jwt_signing_active_secret


def _mixin(**values: object) -> JwtSettingsMixin:
    instance = object.__new__(JwtSettingsMixin)
    instance.__dict__.update(values)
    return instance


def test_jwt_validators_reject_empty_and_short_production_values(monkeypatch):
    _development_env(monkeypatch)
    with pytest.raises(ValueError, match="must not be empty"):
        SecuritySettings(secret_key="")

    _production_env(monkeypatch)
    with pytest.raises(ValueError, match="at least 32 characters"):
        SecuritySettings(secret_key="s" * 31)

    with pytest.raises(ValueError, match="JWT_SIGNING_KEYS entries"):
        SecuritySettings(jwt_signing_keys="kid:short")

    accepted = SecuritySettings(jwt_signing_keys="kid:" + "s" * 32)
    assert accepted.jwt_signing_keys == "kid:" + "s" * 32
    pem = SecuritySettings(  # pragma: allowlist secret
        jwt_signing_keys="kid:-----BEGIN PRIVATE KEY-----"  # pragma: allowlist secret
    )
    assert (
        pem.jwt_signing_keys
        == "kid:-----BEGIN PRIVATE KEY-----"  # pragma: allowlist secret
    )

    _development_env(monkeypatch)
    local_short = SecuritySettings(jwt_signing_keys="kid:short")
    assert local_short.jwt_signing_keys == "kid:short"

    _production_env(monkeypatch)
    monkeypatch.setenv("ALGORITHM", "HS256")
    with pytest.raises(ValueError, match="HS256 is prohibited"):
        SecuritySettings()

    with pytest.raises(ValueError, match="JWT_AUDIENCE must not be empty"):
        SecuritySettings(jwt_audience="")

    with pytest.raises(ValueError, match="JWT_ISSUER must not be empty"):
        SecuritySettings(jwt_issuer="")


def test_jwt_signing_registry_parses_entries_caches_and_exposes_aliases():
    settings = _mixin(
        jwt_signing_keys=[  # pragma: allowlist secret
            " first : first-secret ",  # pragma: allowlist secret
            "second:second-secret",  # pragma: allowlist secret
        ],
        jwt_active_kid=" first ",
        algorithm="RS256",
        jwt_private_key_path="",
        secret_key="fallback",  # pragma: allowlist secret
        environment="development",
    )

    registry = settings.jwt_signing_key_registry
    assert registry == {  # pragma: allowlist secret
        "first": "first-secret",  # pragma: allowlist secret
        "second": "second-secret",  # pragma: allowlist secret
    }
    assert settings.jwt_signing_key_registry is registry
    assert settings.jwt_signing_active_kid == "first"
    expected_active_secret = "first-secret"  # pragma: allowlist secret
    assert settings.jwt_signing_active_secret == expected_active_secret
    assert settings.SECRET_KEY == "first-secret"  # pragma: allowlist secret
    assert settings.ALGORITHM == "RS256"


@pytest.mark.parametrize(
    "entries, message",
    [
        ("missing-separator", "format"),
        (":secret", "non-empty kid"),
        ("kid:", "non-empty secret"),
        (["kid:secret", "kid:other"], "unique kid"),
    ],
)
def test_jwt_signing_registry_rejects_malformed_entries(entries, message):
    settings = _mixin(
        jwt_signing_keys=entries,
        jwt_active_kid=None,
        algorithm="HS256",
        jwt_private_key_path="",
        secret_key="fallback",  # pragma: allowlist secret
        environment="development",
    )

    with pytest.raises(RuntimeError, match=message):
        _ = settings.jwt_signing_key_registry


def test_jwt_registry_falls_back_to_secret_and_validates_active_kid():
    fallback = _mixin(
        jwt_signing_keys="",
        jwt_active_kid="",
        algorithm="HS256",
        jwt_private_key_path="",
        secret_key="fallback",  # pragma: allowlist secret
        environment="development",
    )
    assert fallback.jwt_signing_key_registry == {  # pragma: allowlist secret
        "primary": "fallback"  # pragma: allowlist secret
    }
    assert fallback.jwt_signing_active_kid == "primary"

    invalid = _mixin(
        jwt_signing_keys="kid:secret",
        jwt_active_kid="other",
        algorithm="HS256",
        jwt_private_key_path="",
        secret_key="fallback",  # pragma: allowlist secret
        environment="development",
    )
    with pytest.raises(RuntimeError, match="must match"):
        _ = invalid.jwt_signing_active_kid


def test_jwt_active_secret_fails_closed_when_active_key_is_absent():
    class _BrokenRegistry(JwtSettingsMixin):
        @property
        def jwt_signing_key_registry(self) -> dict[str, str]:
            return {}

        @property
        def jwt_signing_active_kid(self) -> str:
            return "primary"

    settings = _BrokenRegistry()
    with pytest.raises(RuntimeError, match="does not contain the active kid"):
        _ = settings.jwt_signing_active_secret


# Committed ``.env.example`` / ``.env.docker.example`` placeholders.  These
# names deliberately avoid credential keywords: the values are public sentinels.
_ENV_EXAMPLE_JWT_PLACEHOLDER = "CHANGE_ME_GENERATE_64_BYTE_SECRET_KEY"
_ENV_EXAMPLE_CSRF_PLACEHOLDER = "CHANGE_ME_GENERATE_32_BYTE_CSRF_HMAC_SECRET"
_DOCKER_EXAMPLE_JWT_PLACEHOLDER = "CHANGE_ME_use_python_secrets_token_urlsafe_64"
_DOCKER_EXAMPLE_CSRF_PLACEHOLDER = "CHANGE_ME_python_secrets_token_urlsafe_32"
_REPEATED_MATERIAL = "ab" * 24


def _release_env(monkeypatch, environment: str) -> None:
    _production_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", environment)


@pytest.mark.parametrize("environment", ["production", "staging"])
@pytest.mark.parametrize("algorithm", ["HS256", "HS384", "HS512", "ES256", "PS256"])
def test_non_rs256_algorithm_is_rejected_outside_development(
    monkeypatch, environment, algorithm
):
    _release_env(monkeypatch, environment)
    monkeypatch.setenv("ALGORITHM", algorithm.lower())
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        with pytest.raises(
            ValueError,
            match=(
                rf"{algorithm} is prohibited in non-local environments "
                rf"\(env='{environment}'\); only RS256 is allowed"
            ),
        ):
            SecuritySettings()


@pytest.mark.parametrize("environment", ["production", "staging"])
def test_rs256_is_accepted_outside_development(monkeypatch, environment):
    _release_env(monkeypatch, environment)
    monkeypatch.setenv("ALGORITHM", "rs256")
    assert SecuritySettings().algorithm == "RS256"


@pytest.mark.parametrize("environment", ["development", "testing"])
def test_hs256_remains_allowed_in_development_environments(monkeypatch, environment):
    _development_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("ALGORITHM", "HS256")
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        settings = SecuritySettings()
    assert settings.algorithm == "HS256"


@pytest.mark.parametrize("environment", ["production", "staging"])
@pytest.mark.parametrize(
    "value",
    [_ENV_EXAMPLE_JWT_PLACEHOLDER, _DOCKER_EXAMPLE_JWT_PLACEHOLDER, _REPEATED_MATERIAL],
)
def test_placeholder_or_repeated_jwt_signing_material_is_rejected_outside_development(
    monkeypatch, environment, value
):
    _release_env(monkeypatch, environment)
    monkeypatch.setenv("SECRET_KEY", value)
    with pytest.raises(
        ValueError, match="SECRET_KEY must not be a placeholder or repeated value"
    ):
        SecuritySettings()


@pytest.mark.parametrize("environment", ["development", "testing"])
@pytest.mark.parametrize(
    "value",
    [_ENV_EXAMPLE_JWT_PLACEHOLDER, _DOCKER_EXAMPLE_JWT_PLACEHOLDER, _REPEATED_MATERIAL],
)
def test_placeholder_jwt_signing_material_is_accepted_in_development(
    monkeypatch, environment, value
):
    _development_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("SECRET_KEY", value)
    assert SecuritySettings().secret_key == value


@pytest.mark.parametrize("environment", ["production", "staging"])
@pytest.mark.parametrize(
    "value",
    [
        _ENV_EXAMPLE_CSRF_PLACEHOLDER,
        _DOCKER_EXAMPLE_CSRF_PLACEHOLDER,
        _REPEATED_MATERIAL,
    ],
)
def test_placeholder_or_repeated_csrf_signing_material_is_rejected_outside_development(
    monkeypatch, environment, value
):
    _release_env(monkeypatch, environment)
    monkeypatch.setenv("CSRF_HMAC_SECRET", value)
    with pytest.raises(
        ValueError,
        match="CSRF_HMAC_SECRET must not be a placeholder or repeated value",
    ):
        SecuritySettings()


@pytest.mark.parametrize("environment", ["production", "staging"])
def test_random_or_unset_csrf_signing_material_is_accepted_outside_development(
    monkeypatch, environment
):
    _release_env(monkeypatch, environment)
    generated = secrets.token_urlsafe(32)
    monkeypatch.setenv("CSRF_HMAC_SECRET", generated)
    assert SecuritySettings().csrf_hmac_secret == generated

    # Presence is enforced by CSRFMiddleware at startup, not by settings.
    monkeypatch.setenv("CSRF_HMAC_SECRET", "")
    assert SecuritySettings().csrf_hmac_secret == ""


@pytest.mark.parametrize("environment", ["development", "testing"])
@pytest.mark.parametrize(
    "value", [_ENV_EXAMPLE_CSRF_PLACEHOLDER, _DOCKER_EXAMPLE_CSRF_PLACEHOLDER]
)
def test_placeholder_csrf_signing_material_is_accepted_in_development(
    monkeypatch, environment, value
):
    _development_env(monkeypatch)
    monkeypatch.setenv("ENVIRONMENT", environment)
    monkeypatch.setenv("CSRF_HMAC_SECRET", value)
    assert SecuritySettings().csrf_hmac_secret == value


@pytest.mark.parametrize(
    ("entries", "expected_message"),
    [
        (
            "missing-separator",
            "JWT_SIGNING_KEYS entries must be in '<kid>:<secret>' format",
        ),
        (
            ":value-only",
            "JWT_SIGNING_KEYS entries must specify a non-empty kid value",
        ),
        (
            "kid-only:",
            "JWT_SIGNING_KEYS entries must specify a non-empty secret value",
        ),
        (
            ["dup:first-value", "dup:second-value"],
            "JWT_SIGNING_KEYS entries must use unique kid values",
        ),
    ],
)
def test_signing_registry_reports_exact_malformed_entry_messages(
    entries: str | list[str],
    expected_message: str,
) -> None:
    settings = _mixin(
        jwt_signing_keys=entries,
        jwt_active_kid=None,
        algorithm="HS256",
        jwt_private_key_path="",
        secret_key=secrets.token_urlsafe(32),
        environment="development",
    )

    with pytest.raises(RuntimeError) as exc_info:
        _ = settings.jwt_signing_key_registry

    assert str(exc_info.value) == expected_message


def test_signing_registry_preserves_colons_inside_value() -> None:
    value = f"part-a:{secrets.token_hex(4)}:part-b"
    settings = _mixin(
        jwt_signing_keys=[f" first : {value} "],
        jwt_active_kid=None,
        algorithm="HS256",
        jwt_private_key_path="",
        secret_key=secrets.token_urlsafe(32),
        environment="development",
    )

    assert settings.jwt_signing_key_registry == {"first": value}


@pytest.mark.parametrize(
    ("configured_kid", "expected_kid"),
    [
        (" custom-kid ", "custom-kid"),
        ("   ", "primary"),
    ],
)
def test_signing_registry_fallback_normalizes_active_kid(
    configured_kid: str,
    expected_kid: str,
) -> None:
    fallback_value = secrets.token_urlsafe(32)
    settings = _mixin(
        jwt_signing_keys="",
        jwt_active_kid=configured_kid,
        algorithm="HS256",
        jwt_private_key_path="",
        secret_key=fallback_value,
        environment="development",
    )

    assert settings.jwt_signing_key_registry == {expected_kid: fallback_value}


def test_signing_registry_ignores_key_file_when_algorithm_is_not_rs256(
    tmp_path: Path,
) -> None:
    key_file = tmp_path / "unused-key.pem"
    key_file.write_text("file-content-ignored", encoding="utf-8")
    fallback_value = secrets.token_urlsafe(32)
    settings = _mixin(
        jwt_signing_keys="",
        jwt_active_kid=None,
        algorithm="HS256",
        jwt_private_key_path=str(key_file),
        secret_key=fallback_value,
        environment="development",
    )

    assert settings.jwt_signing_key_registry == {"primary": fallback_value}


def test_signing_registry_loads_rs256_key_file_as_utf8(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    key_file = tmp_path / "utf8-key.pem"
    content = f"label-\u00e9-\u2603-{secrets.token_hex(4)}"
    key_file.write_text(content, encoding="utf-8")
    real_open = io.open

    def _open_with_ascii_locale(
        file, mode="r", buffering=-1, encoding=None, *args, **kwargs
    ):
        if str(file) == str(key_file) and "b" not in mode:
            encoding = "ascii" if encoding in (None, "locale") else encoding
        return real_open(file, mode, buffering, encoding, *args, **kwargs)

    # Stands in for a host whose locale cannot decode the key file.
    monkeypatch.setattr(builtins, "open", _open_with_ascii_locale)
    monkeypatch.setattr(io, "open", _open_with_ascii_locale)
    settings = _mixin(
        jwt_signing_keys="",
        jwt_active_kid=None,
        algorithm="RS256",
        jwt_private_key_path=str(key_file),
        secret_key=secrets.token_urlsafe(32),
        environment="production",
    )

    assert settings.jwt_signing_key_registry == {"primary": content}


def test_signing_registry_development_fallback_logs_warning_message(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    missing_path = str(tmp_path / "missing-signing-key.pem")
    fallback_value = secrets.token_urlsafe(32)
    recorder = MagicMock()
    monkeypatch.setattr(jwt_settings_module, "_logger", recorder)
    settings = _mixin(
        jwt_signing_keys="",
        jwt_active_kid=None,
        algorithm="RS256",
        jwt_private_key_path=missing_path,
        secret_key=fallback_value,
        environment="development",
    )

    registry = settings.jwt_signing_key_registry

    assert registry == {"primary": fallback_value}
    recorder.warning.assert_called_once()
    assert missing_path in recorder.warning.call_args.args[1:]


_PREFIX = "JWT_SIGNING_KEYS entries must "


@pytest.mark.parametrize(
    ("keys", "message"),
    [
        ("kid-only", "be in '<kid>:<secret>' format"),
        (" :value", "specify a non-empty kid value"),
        ("kid: ", "specify a non-empty secret value"),
        ("kid:one,kid:two", "use unique kid values"),
    ],
    ids=["no-separator", "blank-kid", "blank-secret", "repeated-kid"],
)
def test_a_malformed_signing_key_entry_is_refused_with_its_reason(keys, message):
    configured = SecuritySettings.model_construct(jwt_signing_keys=keys)

    with pytest.raises(RuntimeError) as refused:
        configured._build_jwt_signing_key_entries()

    assert str(refused.value) == _PREFIX + message


def test_a_secret_keeps_every_separator_after_the_first():
    configured = SecuritySettings.model_construct(jwt_signing_keys=" a : b:c:d ")

    assert configured._build_jwt_signing_key_entries() == [("a", "b:c:d")]


@pytest.mark.parametrize(
    ("active", "kid"),
    [(None, "primary"), ("", "primary"), ("  ", "primary"), (" current ", "current")],
)
def test_the_single_key_is_named_after_the_active_kid(active, kid):
    configured = SecuritySettings.model_construct(
        jwt_signing_keys="",
        jwt_active_kid=active,
        algorithm="HS256",
        secret_key="s" * 48,  # pragma: allowlist secret
    )

    assert configured._build_jwt_signing_key_entries() == [(kid, "s" * 48)]


@pytest.mark.parametrize(
    ("algorithm", "has_path", "from_file"),
    [("RS256", True, True), ("HS256", True, False), ("RS256", False, False)],
)
def test_the_key_file_is_used_only_for_rs256_with_a_path(
    tmp_path, algorithm, has_path, from_file
):
    stored = tmp_path / "key.pem"
    stored.write_text("contents of the key file", encoding="utf-8")
    configured = SecuritySettings.model_construct(
        jwt_signing_keys="",
        jwt_active_kid="current",
        algorithm=algorithm,
        jwt_private_key_path=str(stored) if has_path else "",
        secret_key="s" * 48,  # pragma: allowlist secret
    )

    expected = "contents of the key file" if from_file else "s" * 48
    assert configured._build_jwt_signing_key_entries() == [("current", expected)]
