import base64
import hashlib
import os
import secrets

import pytest
from cryptography.fernet import Fernet, InvalidToken
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from pydantic import BaseModel, ValidationError

from app.core.config import Settings, settings
from app.core.config.mixins.mfa_settings import MfaSettingsMixin
from app.utils.encryption import (
    TotpEncryptedString,
    TotpEncryptionError,
    _derive_spotify_fallback_key,
    decrypt_totp_string,
    encrypt_totp_string,
    reset_cached_cipher,
    rotate_totp_encrypted_string,
)


class _MfaEncryptionSettings(MfaSettingsMixin, BaseModel):
    environment: str = "production"
    app_process_role: str = "api"
    secret_key: str = ""
    spotify_token_secret: str = ""


def _configure_totp_keys(
    monkeypatch: pytest.MonkeyPatch,
    *,
    keyring: str,
    active_key_id: str,
) -> None:
    monkeypatch.setattr(settings.security, "mfa_totp_encryption_keys", keyring)
    monkeypatch.setattr(
        settings.security,
        "mfa_totp_active_encryption_key_id",
        active_key_id,
    )
    reset_cached_cipher()


def _fernet_key_alias(alias_kind: str) -> tuple[str, str]:
    if alias_kind == "extra-padding":
        canonical = Fernet.generate_key().decode("ascii")
        alias = f"{canonical}="
    elif alias_kind == "standard-base64":
        material = b"\xfb\xff" + bytes(range(30))
        canonical = base64.urlsafe_b64encode(material).decode("ascii")
        alias = canonical.translate(str.maketrans("-_", "+/"))
        assert "-" in canonical and "_" in canonical
    else:
        raise AssertionError(f"unsupported test alias: {alias_kind}")

    token = Fernet(alias.encode("ascii")).encrypt(b"synthetic alias fixture")
    assert (
        Fernet(canonical.encode("ascii")).decrypt(token) == b"synthetic alias fixture"
    )
    return canonical, alias


def test_totp_encrypts_with_independent_active_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    other_key = Fernet.generate_key().decode("ascii")
    totp_key = Fernet.generate_key().decode("ascii")
    _configure_totp_keys(
        monkeypatch,
        keyring=f"active:{totp_key}",
        active_key_id="active",
    )

    token = encrypt_totp_string("totp-seed")

    assert token is not None
    assert (
        Fernet(totp_key.encode("ascii")).decrypt(token.encode("ascii")) == b"totp-seed"
    )
    with pytest.raises(InvalidToken):
        Fernet(other_key.encode("ascii")).decrypt(token.encode("ascii"))
    assert decrypt_totp_string(token) == "totp-seed"


def test_totp_reads_legacy_spotify_ciphertext_and_rotates_idempotently(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # An enrollment written under the key Spotify derived from SECRET_KEY stays
    # readable once that key is listed as a non-active ring entry.
    secret_key = secrets.token_urlsafe(32)
    legacy_spotify_key = _derive_spotify_fallback_key(secret_key).encode("ascii")
    active_totp_key = Fernet.generate_key()
    legacy_token = (
        Fernet(legacy_spotify_key).encrypt(b"legacy-enrollment").decode("ascii")
    )
    monkeypatch.setattr(settings.security, "secret_key", secret_key)
    _configure_totp_keys(
        monkeypatch,
        keyring=(
            f"active:{active_totp_key.decode('ascii')},"
            f"legacy-spotify-derived:{legacy_spotify_key.decode('ascii')}"
        ),
        active_key_id="active",
    )

    assert decrypt_totp_string(legacy_token) == "legacy-enrollment"
    rotated = rotate_totp_encrypted_string(legacy_token)
    assert rotated is not None and rotated != legacy_token
    assert (
        Fernet(active_totp_key).decrypt(rotated.encode("ascii")) == b"legacy-enrollment"
    )
    assert rotate_totp_encrypted_string(rotated) == rotated


def test_totp_unknown_ciphertext_fails_closed_without_echoing_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    configured_key = Fernet.generate_key()
    unknown_key = Fernet.generate_key()
    unknown_token = Fernet(unknown_key).encrypt(b"private-enrollment").decode("ascii")
    _configure_totp_keys(
        monkeypatch,
        keyring=f"active:{configured_key.decode('ascii')}",
        active_key_id="active",
    )

    with pytest.raises(TotpEncryptionError) as error:
        decrypt_totp_string(unknown_token)

    assert unknown_token not in str(error.value)
    assert "cannot be decrypted" in str(error.value)


def test_totp_encrypted_string_type_decorator_roundtrip(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = Fernet.generate_key().decode("ascii")
    _configure_totp_keys(monkeypatch, keyring=f"active:{key}", active_key_id="active")
    encrypted = TotpEncryptedString().process_bind_param("secret", None)

    assert encrypted is not None and encrypted != "secret"
    assert TotpEncryptedString().process_result_value(encrypted, None) == "secret"


def test_totp_encryption_rejects_non_utf8_bytes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = Fernet.generate_key().decode("ascii")
    _configure_totp_keys(monkeypatch, keyring=f"active:{key}", active_key_id="active")

    with pytest.raises(TotpEncryptionError, match="valid UTF-8"):
        encrypt_totp_string(b"\xff")


def _generated_rs256_signing_values() -> dict[str, object]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    return {
        "algorithm": "RS256",
        "jwt_private_key_path": None,
        "jwt_signing_keys": [f"synthetic-rs256:{private_pem}"],
        "jwt_active_kid": "synthetic-rs256",
    }


def _production_auth_settings_values(
    *, consumer: str, keyring: str, active_key_id: str
) -> dict[str, object]:
    # Migrations use the existing API process role and therefore the same
    # fail-closed TOTP requirement; workers use their explicit non-auth roles.
    role = "api" if consumer in {"api", "migrations"} else consumer
    database_password = secrets.token_urlsafe(24)
    values: dict[str, object] = {
        "_env_file": None,
        "environment": "production",
        "app_process_role": role,
        "revocation_redis_access_enabled": role
        not in {"outbox-worker", "notifications-worker"},
        "cache_redis_url": "redis://cache.test:6379/0",
        "revocation_redis_url": "redis://revocation.test:6379/0",
        "rate_limit_storage_backend": "redis",
        "rate_limit_storage_uri": "redis://rate-limit.test:6379/1",
        "event_file_scanner_enabled": True,
        "database_url": (
            "postgresql+asyncpg://university:"
            f"{database_password}@postgres.test:5432/totp_settings_contract"
        ),
        "secret_key": secrets.token_urlsafe(48),
        "nats_auth_token": secrets.token_urlsafe(32),
        "internal_auth_token": secrets.token_urlsafe(32),
        "internal_hmac_secret": secrets.token_urlsafe(48),
        "token_hmac_secret": secrets.token_urlsafe(48),
        "audit_log_secret": secrets.token_urlsafe(48),
        "spicedb_preshared_key": secrets.token_urlsafe(32),
        "ws_hub_internal_secret": secrets.token_urlsafe(32),
        # Explicit API peers and idempotency HMAC key.
        "trusted_proxies": "10.0.0.0/8",
        "idempotency_hmac_secret": secrets.token_urlsafe(48),
        "elasticsearch_url": "https://search.test.invalid",
        "elasticsearch_password": secrets.token_urlsafe(32),
        "minio_secure": True,
        "mfa_totp_encryption_keys": keyring,
        "mfa_totp_active_encryption_key_id": active_key_id,
    }
    values.update(_generated_rs256_signing_values())
    return values


def _clear_totp_settings_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    # Do not let a local .env or operator-mounted *_FILE inputs satisfy or
    # override a supposedly self-contained production contract fixture.
    for name in tuple(os.environ):
        if name.endswith("_FILE"):
            monkeypatch.delenv(name, raising=False)
    for name in (
        "APP_PROCESS_ROLE",
        "ALGORITHM",
        "DATABASE_URL",
        "ELASTICSEARCH_PASSWORD",
        "ENVIRONMENT",
        "INTERNAL_AUTH_TOKEN",
        "INTERNAL_HMAC_SECRET",
        "JWT_ACTIVE_KID",
        "JWT_PRIVATE_KEY_PATH",
        "JWT_SIGNING_KEYS",
        "MFA_TOTP_ENCRYPTION_KEYS",
        "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID",
        "NATS_AUTH_TOKEN",
        "SECRET_KEY",
        "TOKEN_HMAC_SECRET",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("CI", "false")
    monkeypatch.setenv("GITHUB_ACTIONS", "false")


@pytest.mark.parametrize("consumer", ("api", "migrations"))
def test_full_production_settings_require_totp_ring_for_auth_consumers(
    consumer: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_totp_settings_environment(monkeypatch)

    active_key = Fernet.generate_key().decode("ascii")
    configured = Settings(
        **_production_auth_settings_values(
            consumer=consumer,
            keyring=f"active:{active_key}",
            active_key_id="active",
        )
    )
    assert configured.environment == "production"
    assert configured.rate_limit_storage_backend == "redis"
    assert configured.app_process_role == "api"
    assert configured.mfa_totp_active_encryption_key_id == "active"
    assert active_key not in repr(configured)

    with pytest.raises(ValidationError, match="MFA_TOTP_ENCRYPTION_KEYS"):
        Settings(
            **_production_auth_settings_values(
                consumer=consumer, keyring="", active_key_id=""
            )
        )


def test_full_production_settings_hide_invalid_totp_key_material(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_totp_settings_environment(monkeypatch)

    sentinel = "synthetic-invalid-totp-key-material"
    with pytest.raises(ValidationError) as error:
        Settings(
            **_production_auth_settings_values(
                consumer="api",
                keyring=f"active:{sentinel}",
                active_key_id="active",
            )
        )

    assert sentinel not in str(error.value)
    assert sentinel not in repr(error.value)


def test_production_mfa_settings_require_explicit_totp_ring() -> None:
    with pytest.raises(ValidationError, match="MFA_TOTP_ENCRYPTION_KEYS"):
        _MfaEncryptionSettings(environment="production", app_process_role="api")


@pytest.mark.parametrize("role", ("outbox-worker", "notifications-worker"))
def test_non_auth_worker_settings_start_without_totp_keys(
    role: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clear_totp_settings_environment(monkeypatch)

    configured = Settings(
        **_production_auth_settings_values(consumer=role, keyring="", active_key_id="")
    )

    assert configured.app_process_role == role
    assert configured.rate_limit_storage_backend == "redis"
    assert configured.revocation_redis_access_enabled is False
    assert configured.mfa_totp_encryption_keys == ""
    assert configured.mfa_totp_active_encryption_key_id == ""


@pytest.mark.parametrize("role", ("outbox-worker", "notifications-worker"))
def test_keyless_production_worker_totp_crypto_fails_closed(
    role: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "environment", "production")
    monkeypatch.setattr(settings, "app_process_role", role)
    monkeypatch.setattr(settings, "secret_key", secrets.token_urlsafe(32))
    _configure_totp_keys(monkeypatch, keyring="", active_key_id="")

    with pytest.raises(TotpEncryptionError, match="required outside development"):
        encrypt_totp_string("private-enrollment")


def test_active_totp_key_must_not_be_a_spotify_key() -> None:
    key = Fernet.generate_key().decode("ascii")

    with pytest.raises(ValidationError, match="independent of SPOTIFY_TOKEN_SECRET"):
        _MfaEncryptionSettings(
            environment="production",
            spotify_token_secret=key,
            mfa_totp_encryption_keys=f"active:{key}",
            mfa_totp_active_encryption_key_id="active",
        )


@pytest.mark.parametrize("alias_kind", ("extra-padding", "standard-base64"))
def test_full_production_settings_reject_duplicate_totp_ring_alias(
    alias_kind: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_totp_settings_environment(monkeypatch)
    key, key_alias = _fernet_key_alias(alias_kind)
    values = _production_auth_settings_values(
        consumer="api",
        keyring=f"active:{key},legacy:{key_alias}",
        active_key_id="active",
    )

    with pytest.raises(ValidationError, match="unique keys"):
        Settings(**values)


def test_full_production_settings_reject_totp_alias_of_spotify_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_totp_settings_environment(monkeypatch)
    secret_key = secrets.token_urlsafe(32)
    fallback_key = base64.urlsafe_b64encode(
        hashlib.sha256(secret_key.encode("utf-8")).digest()
    ).decode("ascii")
    active_alias = f"{fallback_key}="
    values = _production_auth_settings_values(
        consumer="api",
        keyring=f"active:{active_alias}",
        active_key_id="active",
    )
    values["secret_key"] = secret_key

    with pytest.raises(ValidationError, match="independent of SPOTIFY_TOKEN_SECRET"):
        Settings(**values)


@pytest.mark.parametrize("alias_kind", ("extra-padding", "standard-base64"))
def test_totp_runtime_rejects_duplicate_ring_alias_after_settings_mutation(
    alias_kind: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key, key_alias = _fernet_key_alias(alias_kind)
    monkeypatch.setattr(settings.app, "environment", "production")
    monkeypatch.setattr(settings.security, "secret_key", secrets.token_urlsafe(32))
    _configure_totp_keys(monkeypatch, keyring=f"active:{key}", active_key_id="active")

    stored = encrypt_totp_string("private-enrollment")
    assert stored is not None
    monkeypatch.setattr(
        settings.security,
        "mfa_totp_encryption_keys",
        f"active:{key},legacy:{key_alias}",
    )

    with pytest.raises(TotpEncryptionError, match="duplicate keys"):
        decrypt_totp_string(stored)


def test_totp_runtime_rechecks_secret_key_fallback_after_secret_reload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    replacement_secret = secrets.token_urlsafe(32)
    active_key = (
        base64.urlsafe_b64encode(
            hashlib.sha256(replacement_secret.encode("utf-8")).digest()
        ).decode("ascii")
        + "="
    )
    monkeypatch.setattr(settings.app, "environment", "production")
    monkeypatch.setattr(settings.security, "secret_key", secrets.token_urlsafe(32))
    _configure_totp_keys(
        monkeypatch, keyring=f"active:{active_key}", active_key_id="active"
    )

    stored = encrypt_totp_string("private-enrollment")
    assert stored is not None
    monkeypatch.setattr(settings.security, "secret_key", replacement_secret)

    with pytest.raises(TotpEncryptionError, match="independent") as error:
        encrypt_totp_string("new-enrollment")
    assert active_key not in str(error.value)
    assert replacement_secret not in str(error.value)


def test_totp_runtime_accepts_a_ring_without_a_secret_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Without SECRET_KEY there is no derived legacy key to stay independent of.
    key = Fernet.generate_key().decode("ascii")
    monkeypatch.setattr(settings.security, "secret_key", "")
    _configure_totp_keys(monkeypatch, keyring=f"active:{key}", active_key_id="active")

    stored = encrypt_totp_string("private-enrollment")

    assert decrypt_totp_string(stored) == "private-enrollment"


def test_active_totp_key_must_not_match_spotify_secret_key_fallback() -> None:
    secret_key = secrets.token_urlsafe(32)
    spotify_fallback_key = base64.urlsafe_b64encode(
        hashlib.sha256(secret_key.encode("utf-8")).digest()
    ).decode("ascii")

    with pytest.raises(ValidationError, match="independent of SPOTIFY_TOKEN_SECRET"):
        _MfaEncryptionSettings(
            environment="staging",
            secret_key=secret_key,
            spotify_token_secret="",
            mfa_totp_encryption_keys=f"active:{spotify_fallback_key}",
            mfa_totp_active_encryption_key_id="active",
        )


def test_active_totp_key_must_not_match_fallback_when_explicit_spotify_key_is_set() -> (
    None
):
    secret_key = secrets.token_urlsafe(32)
    explicit_spotify_key = Fernet.generate_key().decode("ascii")
    spotify_fallback_key = base64.urlsafe_b64encode(
        hashlib.sha256(secret_key.encode("utf-8")).digest()
    ).decode("ascii")

    with pytest.raises(ValidationError, match="independent of SPOTIFY_TOKEN_SECRET"):
        _MfaEncryptionSettings(
            environment="production",
            secret_key=secret_key,
            spotify_token_secret=explicit_spotify_key,
            mfa_totp_encryption_keys=f"active:{spotify_fallback_key}",
            mfa_totp_active_encryption_key_id="active",
        )


def test_spotify_key_is_allowed_only_as_an_explicit_legacy_totp_key() -> None:
    legacy_key = Fernet.generate_key().decode("ascii")
    active_key = Fernet.generate_key().decode("ascii")

    configured = _MfaEncryptionSettings(
        environment="production",
        spotify_token_secret=legacy_key,
        mfa_totp_encryption_keys=f"active:{active_key},legacy:{legacy_key}",
        mfa_totp_active_encryption_key_id="active",
    )

    assert configured.mfa_totp_active_encryption_key_id == "active"
    assert configured.mfa_totp_encryption_keys.endswith(f"legacy:{legacy_key}")
