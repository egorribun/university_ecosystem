import base64
import hashlib
import hmac
import secrets
from collections.abc import Iterator

import pytest
from cryptography.fernet import Fernet

from app.core.config import settings
from app.utils import encryption
from app.utils.encryption import (
    TotpEncryptionError,
    _ensure_totp_active_key_independent,
    decrypt_totp_string,
    encrypt_totp_string,
    reset_cached_cipher,
    rotate_totp_encrypted_string,
)
from tests.helpers.log_events import captured_log_events


@pytest.fixture(autouse=True)
def _reset_cipher_cache() -> Iterator[None]:
    reset_cached_cipher()
    yield
    reset_cached_cipher()


def _configure_totp(
    monkeypatch: pytest.MonkeyPatch,
    *,
    keyring: str,
    active_key_id: str,
    environment: str = "production",
    secret_key: str | None = None,
) -> None:
    if secret_key is None:
        secret_key = secrets.token_urlsafe(32)
    monkeypatch.setattr(settings.app, "environment", environment)
    monkeypatch.setattr(settings.security, "secret_key", secret_key)
    monkeypatch.setattr(settings.security, "mfa_totp_encryption_keys", keyring)
    monkeypatch.setattr(
        settings.security, "mfa_totp_active_encryption_key_id", active_key_id
    )
    reset_cached_cipher()


def test_development_fallback_fails_closed_without_primary_secret(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_totp(
        monkeypatch,
        keyring="",
        active_key_id="",
        environment="development",
        secret_key="",
    )

    with pytest.raises(
        TotpEncryptionError, match=r"^MFA_TOTP_ENCRYPTION_KEYS is not configured$"
    ):
        encrypt_totp_string("synthetic-enrollment")


def test_missing_active_key_guard_rejects_ring_without_disclosing_material(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    legacy_key = Fernet.generate_key().decode("ascii")
    _configure_totp(
        monkeypatch,
        keyring=f"legacy:{legacy_key}",
        active_key_id="active",
    )

    with pytest.raises(
        TotpEncryptionError, match="Invalid MFA TOTP encryption"
    ) as error:
        _ensure_totp_active_key_independent(f"legacy:{legacy_key}", "active")

    assert legacy_key not in str(error.value)


def test_runtime_keyring_errors_are_domain_errors_without_key_echo(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    invalid_key = "κey-material"
    cases = (
        ("active", "active", "unique key-id"),
        (f"active:{invalid_key}", "active", "invalid Fernet key"),
        (
            f"legacy:{Fernet.generate_key().decode('ascii')}",
            "active",
            "does not identify",
        ),
    )

    for keyring, active_key_id, expected_message in cases:
        _configure_totp(monkeypatch, keyring=keyring, active_key_id=active_key_id)

        with pytest.raises(TotpEncryptionError, match=expected_message) as error:
            encrypt_totp_string("synthetic-enrollment")

        assert invalid_key not in str(error.value)


def test_independence_recheck_failure_is_sanitized_after_cipher_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    active_key = Fernet.generate_key().decode("ascii")
    hidden_detail = "synthetic-backend-detail"
    _configure_totp(monkeypatch, keyring=f"active:{active_key}", active_key_id="active")
    assert encrypt_totp_string("synthetic-enrollment") is not None

    def _fail(_secret_key: str) -> str:
        raise RuntimeError(hidden_detail)

    # The Fernet cipher is cached by keyring, but the composed settings are
    # rechecked on every operation before that cached cipher can be used.
    monkeypatch.setattr("app.utils.encryption._derive_spotify_fallback_key", _fail)
    with pytest.raises(
        TotpEncryptionError, match="Invalid MFA TOTP encryption configuration"
    ) as error:
        encrypt_totp_string("synthetic-next-enrollment")

    assert hidden_detail not in str(error.value)
    assert error.value.__cause__ is None


def test_explicit_keyring_works_without_a_secret_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    active_key = Fernet.generate_key().decode("ascii")
    _configure_totp(
        monkeypatch,
        keyring=f"active:{active_key}",
        active_key_id="active",
        secret_key="",
    )

    token = encrypt_totp_string("synthetic-enrollment")

    assert token is not None
    assert Fernet(active_key.encode("ascii")).decrypt(token.encode("ascii")) == (
        b"synthetic-enrollment"
    )
    assert decrypt_totp_string(token) == "synthetic-enrollment"


def test_legacy_key_before_active_key_remains_readable_and_rotates(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    legacy_key = Fernet.generate_key()
    active_key = Fernet.generate_key()
    legacy_token = Fernet(legacy_key).encrypt(b"synthetic-legacy-seed").decode("ascii")
    _configure_totp(
        monkeypatch,
        keyring=(
            f"legacy:{legacy_key.decode('ascii')},active:{active_key.decode('ascii')}"
        ),
        active_key_id="active",
    )

    assert decrypt_totp_string(legacy_token) == "synthetic-legacy-seed"
    rotated = rotate_totp_encrypted_string(legacy_token)

    assert rotated is not None and rotated != legacy_token
    assert Fernet(active_key).decrypt(rotated.encode("ascii")) == (
        b"synthetic-legacy-seed"
    )
    assert rotate_totp_encrypted_string(rotated) == rotated


def test_totp_empty_inputs_normalize_to_none(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    active_key = Fernet.generate_key().decode("ascii")
    _configure_totp(
        monkeypatch,
        keyring=f"active:{active_key}",
        active_key_id="active",
    )

    for value in (None, "", b""):
        assert encrypt_totp_string(value) is None
        assert decrypt_totp_string(value) is None
        assert rotate_totp_encrypted_string(value) is None


_UNKNOWN_TOKEN = "Stored TOTP secret cannot be decrypted with the configured key ring"


@pytest.mark.parametrize(
    "environment",
    ["dev", "development", "local", "test", "testing", "DEVELOPMENT", "", None],
)
def test_local_environments_derive_their_own_key(
    monkeypatch: pytest.MonkeyPatch, environment: str | None
) -> None:
    _configure_totp(monkeypatch, keyring="", active_key_id="")
    monkeypatch.setattr(settings.app, "environment", environment)

    assert decrypt_totp_string(encrypt_totp_string("enrollment")) == "enrollment"


def test_other_environments_require_a_configured_ring(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_totp(monkeypatch, keyring="", active_key_id="")

    with pytest.raises(TotpEncryptionError) as error:
        encrypt_totp_string("enrollment")

    assert str(error.value) == (
        "MFA_TOTP_ENCRYPTION_KEYS and "
        "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID are required outside development"
    )


def test_refusals_state_exactly_what_is_wrong(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = Fernet.generate_key().decode()
    _configure_totp(monkeypatch, keyring=f"active:{key}", active_key_id="active")
    stranger = Fernet(Fernet.generate_key()).encrypt(b"other").decode()

    with pytest.raises(ValueError, match=r"^Invalid Fernet key$"):
        encryption._validated_totp_fernet_key("short")
    with pytest.raises(
        TotpEncryptionError, match=r"^Invalid MFA TOTP encryption configuration$"
    ):
        _ensure_totp_active_key_independent(f"active:{key}", "missing")
    with pytest.raises(
        TotpEncryptionError, match=r"^TOTP secret is not valid UTF-8 plaintext$"
    ):
        encrypt_totp_string(b"\xff")
    with pytest.raises(TotpEncryptionError, match=f"^{_UNKNOWN_TOKEN}$"):
        rotate_totp_encrypted_string(stranger)
    with (
        captured_log_events(encryption) as events,
        pytest.raises(TotpEncryptionError, match=f"^{_UNKNOWN_TOKEN}$"),
    ):
        decrypt_totp_string(stranger)
    assert [(e["event"], e["log_level"]) for e in events] == [
        (
            "Failed to decrypt stored TOTP secret with configured key ring.",
            "warning",
        )
    ]


def test_active_key_derived_from_the_secret_key_is_named(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_key = secrets.token_urlsafe(32)
    derived = base64.urlsafe_b64encode(
        hashlib.sha256(secret_key.encode()).digest()
    ).decode()
    _configure_totp(
        monkeypatch,
        keyring=f"active:{derived}",
        active_key_id="active",
        secret_key=secret_key,
    )

    with pytest.raises(TotpEncryptionError) as error:
        encrypt_totp_string("enrollment")

    assert str(error.value) == (
        "The active MFA_TOTP key must be independent of the legacy "
        "SECRET_KEY-derived key"
    )


def test_unexpected_cipher_failure_hides_the_backend_detail(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = Fernet.generate_key().decode()
    _configure_totp(monkeypatch, keyring=f"active:{key}", active_key_id="active")

    def broken(_key: bytes) -> Fernet:
        raise RuntimeError("backend detail")

    monkeypatch.setattr(encryption, "Fernet", broken)

    with pytest.raises(
        TotpEncryptionError, match=r"^Invalid MFA TOTP encryption configuration$"
    ) as error:
        encrypt_totp_string("enrollment")
    assert error.value.__suppress_context__ is True


def test_development_key_stays_readable_by_its_documented_derivation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret_key = secrets.token_urlsafe(32)
    _configure_totp(
        monkeypatch,
        keyring="",
        active_key_id="",
        environment="development",
        secret_key=secret_key,
    )

    stored = encrypt_totp_string("totp-seed")

    assert stored is not None
    derived = hmac.digest(
        secret_key.encode(),
        b"university-ecosystem:mfa-totp-encryption:v1",
        "sha256",
    )
    token = stored.rsplit(":", 1)[-1].encode()
    assert Fernet(base64.urlsafe_b64encode(derived)).decrypt(token) == b"totp-seed"


def test_rotation_refuses_a_stored_token_with_non_ascii_characters(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Fernet skips characters outside its alphabet, so such a value still decrypts.
    key = Fernet.generate_key()
    _configure_totp(
        monkeypatch, keyring=f"active:{key.decode()}", active_key_id="active"
    )
    damaged = Fernet(key).encrypt(b"totp-seed").decode() + "\u00e9"

    with pytest.raises(UnicodeDecodeError):
        rotate_totp_encrypted_string(damaged)


def test_the_key_id_ends_at_the_first_colon(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Fernet skips characters outside its alphabet, so such a key is accepted.
    key = Fernet.generate_key().decode()
    _configure_totp(
        monkeypatch,
        keyring=f"primary:{key[:20]}:{key[20:]}",
        active_key_id="primary",
    )

    assert decrypt_totp_string(encrypt_totp_string("enrollment")) == "enrollment"
