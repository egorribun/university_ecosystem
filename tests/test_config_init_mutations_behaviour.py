"""Behavioral tests for startup VAPID warnings and TOTP key ring messages."""

from __future__ import annotations

from unittest.mock import patch

import pytest
from cryptography.fernet import Fernet
from pydantic import ValidationError

from app.core.config import Settings


@pytest.mark.parametrize(
    ("public", "private", "present_name"),
    [
        ("half-a-pair", "", "VAPID_PUBLIC_KEY"),
        ("", "half-a-pair", "VAPID_PRIVATE_KEY"),
    ],
    ids=("public-only", "private-only"),
)
def test_half_vapid_pair_logs_full_startup_warning_message(
    public: str, private: str, present_name: str
) -> None:
    with patch("app.core.config._logger") as mock_logger:
        Settings(
            _allow_missing=True,
            vapid_public_key=public,
            vapid_private_key=private,
        )

    messages = [
        call.args[0] % call.args[1:] if call.args[1:] else str(call.args[0])
        for call in mock_logger.warning.call_args_list
    ]
    assert (
        f"Web Push is off: only {present_name} is set. "
        "Set both VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY, or neither."
    ) in messages


@pytest.mark.parametrize(
    ("entry_number", "include_first_valid"),
    [(1, False), (2, True)],
    ids=("single-entry", "second-entry"),
)
def test_totp_key_rejects_stray_character_with_full_guidance_message(
    entry_number: int, include_first_valid: bool
) -> None:
    valid_key = Fernet.generate_key().decode("ascii")
    second_key = Fernet.generate_key().decode("ascii")
    stray = f"{second_key[:10]}!{second_key[10:]}"
    ring = f"k1:{valid_key},k2:{stray}" if include_first_valid else f"k1:{stray}"

    with pytest.raises(ValidationError) as exc_info:
        Settings(
            mfa_totp_encryption_keys=ring,
            mfa_totp_active_encryption_key_id="k1",
        )

    assert (
        f"MFA_TOTP_ENCRYPTION_KEYS entry {entry_number} has characters that "
        "are not part of its Fernet key: remove the stray characters "
        "(for example a ':' or a space), or add the missing ',' between "
        "two entries"
    ) in str(exc_info.value)
