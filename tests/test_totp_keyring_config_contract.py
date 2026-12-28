"""Focused configuration regressions for the dedicated TOTP key ring."""

from __future__ import annotations

import base64

import pytest
from cryptography.fernet import Fernet
from pydantic import BaseModel, ValidationError

from app.core.config import Settings
from app.core.config.mixins.mfa_settings import MfaSettingsMixin


class _MfaSettingsProbe(MfaSettingsMixin, BaseModel):
    environment: str = "production"
    app_process_role: str = "api"
    secret_key: str = ""


def _fernet_key() -> str:
    return Fernet.generate_key().decode("ascii")


@pytest.mark.parametrize(
    "malformation",
    (
        "missing-separator",
        "invalid-key-id",
        "empty-key",
        "key-whitespace",
        "duplicate-key-id",
    ),
)
def test_totp_keyring_rejects_malformed_key_id_pairs(malformation: str) -> None:
    generated_key = _fernet_key()
    malformed_entries = {
        "missing-separator": "entry-without-separator",
        "invalid-key-id": f"invalid/id:{generated_key}",
        "empty-key": "active:",
        "key-whitespace": f"active: {generated_key}",
        "duplicate-key-id": f"active:{generated_key},active:{_fernet_key()}",
    }

    with pytest.raises(ValidationError) as error:
        _MfaSettingsProbe(
            mfa_totp_encryption_keys=malformed_entries[malformation],
            mfa_totp_active_encryption_key_id="active",
        )

    assert "MFA_TOTP_ENCRYPTION_KEYS entries must use unique" in str(error.value)


def test_totp_active_key_id_rejects_invalid_identifier() -> None:
    with pytest.raises(ValidationError) as error:
        _MfaSettingsProbe(
            mfa_totp_encryption_keys=f"active:{_fernet_key()}",
            mfa_totp_active_encryption_key_id="invalid identifier",
        )

    assert "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID must be a valid key identifier" in str(
        error.value
    )


def test_totp_active_key_id_cannot_be_configured_without_a_keyring() -> None:
    with pytest.raises(ValidationError) as error:
        _MfaSettingsProbe(mfa_totp_active_encryption_key_id="active")

    assert "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID requires" in str(error.value)
    assert "MFA_TOTP_ENCRYPTION_KEYS" in str(error.value)


@pytest.mark.parametrize("active_key_id", ("", "unknown"))
def test_totp_keyring_requires_an_existing_active_key_id(active_key_id: str) -> None:
    with pytest.raises(ValidationError) as error:
        _MfaSettingsProbe(
            mfa_totp_encryption_keys=f"active:{_fernet_key()}",
            mfa_totp_active_encryption_key_id=active_key_id,
        )

    assert "MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID must identify a configured" in str(
        error.value
    )


def _keyring_errors(keyring: str) -> list[str]:
    with pytest.raises(ValidationError) as error:
        _MfaSettingsProbe(
            mfa_totp_encryption_keys=keyring,
            mfa_totp_active_encryption_key_id="active",
        )
    return [item["msg"] for item in error.value.errors()]


@pytest.mark.parametrize(
    "key",
    ("too-short", "\u00e9" + "A" * 43 + "=", "A" * 42 + "==="),
    ids=("short", "non-ascii", "bad-padding"),
)
def test_totp_keyring_reports_a_value_that_is_no_fernet_key(key: str) -> None:
    assert _keyring_errors(f"active:{key}") == [
        "Value error, MFA_TOTP_ENCRYPTION_KEYS entries must contain valid Fernet keys"
    ]


def test_totp_keyring_refuses_the_same_key_under_two_ids() -> None:
    key = _fernet_key()

    assert _keyring_errors(f"active:{key},legacy:{key}") == [
        "Value error, MFA_TOTP_ENCRYPTION_KEYS must contain unique keys"
    ]


def test_totp_keyring_refuses_a_non_ascii_character_inside_a_valid_key() -> None:
    key = _fernet_key()

    assert _keyring_errors(f"active:{key[:5]}\u00e9{key[5:]}") == [
        "Value error, MFA_TOTP_ENCRYPTION_KEYS entries must contain valid Fernet keys"
    ]


@pytest.mark.parametrize(
    ("before", "inside", "after"),
    (
        (":", "", ""),
        ("", "", ":"),
        ("", "!", ""),
        ("", " ", ""),
        ("", "\n", ""),
    ),
    ids=("leading-colon", "trailing-colon", "symbol", "space", "line-break"),
)
def test_settings_refuse_stray_characters_in_a_totp_key(
    before: str, inside: str, after: str
) -> None:
    key = _fernet_key()
    typed = f"{before}{key[:10]}{inside}{key[10:]}{after}"

    with pytest.raises(ValidationError) as error:
        Settings(
            mfa_totp_encryption_keys=f"old:{_fernet_key()},active:{typed}",
            mfa_totp_active_encryption_key_id="active",
        )

    message = str(error.value)
    assert "MFA_TOTP_ENCRYPTION_KEYS entry 2 has characters" in message
    assert key[:10] not in message
    assert key[10:] not in message


def test_settings_keep_accepting_every_working_totp_key_spelling() -> None:
    standard_alphabet = base64.b64encode(b"\xfb\xff" * 16).decode("ascii")
    url_safe = base64.urlsafe_b64encode(b"\xfb\xfe" * 16).decode("ascii")
    ring = f"active:{_fernet_key()}, std:{standard_alphabet},\nurl:{url_safe}="

    configured = Settings(
        mfa_totp_encryption_keys=ring,
        mfa_totp_active_encryption_key_id="active",
    )

    assert configured.mfa_totp_encryption_keys == ring
