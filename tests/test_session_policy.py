"""The MFA-epoch rule for a stored session and the unknown-account login."""

from __future__ import annotations

from unittest.mock import patch

import pytest

from app.services.auth.session_policy import session_epoch_is_current
from tests.helpers.synthetic_credentials import make_test_password


@pytest.mark.parametrize(
    ("session_epoch", "user_epoch", "expected"),
    [
        (3, 3, True),
        (3, 4, False),
        (4, 3, False),
        (0, 0, True),
        (None, None, True),
        (None, 0, True),
        (0, None, True),
        (None, 1, False),
        (1, None, False),
        (0, 1, False),
    ],
)
def test_epoch_compares_scalar_values_with_none_treated_as_zero(
    session_epoch, user_epoch, expected
):
    assert session_epoch_is_current(session_epoch, user_epoch) is expected


# --- Unknown-account login pays the same Argon2 cost -------------------------


@pytest.mark.asyncio
async def test_verify_dummy_password_runs_one_argon2_verification():
    from app.auth import security

    security._dummy_password_hash = None
    await security.verify_dummy_password("whatever")
    first_hash = security._dummy_password_hash
    assert first_hash is not None and first_hash.startswith("$argon2")

    # The throw-away hash is reused, never regenerated per request.
    await security.verify_dummy_password("another")
    assert security._dummy_password_hash == first_hash


@pytest.mark.asyncio
async def test_dummy_password_verification_uses_auth_executor(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.auth import security

    # Synthetic input passed only to the stub verifier, never an account credential.
    submitted_password = make_test_password(length=23)
    observed_passwords: list[str] = []

    def record_verification(password: str) -> None:
        observed_passwords.append(password)

    executor = security._auth_executor
    monkeypatch.setattr(security, "_verify_against_dummy_sync", record_verification)
    with patch.object(executor, "submit", wraps=executor.submit) as submit:
        await security.verify_dummy_password(submitted_password)

    submit.assert_called_once_with(record_verification, submitted_password)
    assert observed_passwords == [submitted_password]
