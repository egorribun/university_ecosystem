"""Behavioural tests for TOTP encryption keyring parsing."""

from __future__ import annotations

import pytest
from cryptography.fernet import Fernet

from app.core.config.mixins.mfa_settings import _parse_totp_encryption_keyring


def _new_fernet_key() -> str:
    return Fernet.generate_key().decode("ascii")


def test_parse_totp_encryption_keyring_accepts_multiple_unique_entries() -> None:
    key_one = _new_fernet_key()
    key_two = _new_fernet_key()

    parsed = _parse_totp_encryption_keyring(f"k1:{key_one}, k2:{key_two}")

    assert parsed == {"k1": key_one, "k2": key_two}


def test_parse_totp_encryption_keyring_splits_on_first_colon() -> None:
    key = _new_fernet_key()

    with pytest.raises(ValueError) as caught:
        _parse_totp_encryption_keyring(f"k1:extra:{key}")

    assert (
        str(caught.value)
        == "MFA_TOTP_ENCRYPTION_KEYS entries must contain valid Fernet keys"
    )


@pytest.mark.parametrize(
    "bad_ring",
    [
        "missing-separator",
        "bad id:placeholder",
        "k1:",
        "k1: {k1}",
        "k1:{k1},k1:{k2}",
    ],
)
def test_parse_totp_encryption_keyring_rejects_malformed_or_duplicate_ids(
    bad_ring: str,
) -> None:
    ring = bad_ring.format(k1=_new_fernet_key(), k2=_new_fernet_key())

    with pytest.raises(ValueError) as caught:
        _parse_totp_encryption_keyring(ring)

    assert (
        str(caught.value)
        == "MFA_TOTP_ENCRYPTION_KEYS entries must use unique key-id:Fernet-key pairs"
    )


def test_parse_totp_encryption_keyring_rejects_duplicate_key_material() -> None:
    key = _new_fernet_key()

    with pytest.raises(ValueError) as caught:
        _parse_totp_encryption_keyring(f"k1:{key},k2:{key}")

    assert str(caught.value) == "MFA_TOTP_ENCRYPTION_KEYS must contain unique keys"


def test_parse_totp_encryption_keyring_rejects_non_ascii_key() -> None:
    with pytest.raises(ValueError) as caught:
        _parse_totp_encryption_keyring("k1:ключ")

    assert (
        str(caught.value)
        == "MFA_TOTP_ENCRYPTION_KEYS entries must contain valid Fernet keys"
    )
