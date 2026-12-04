"""Login, MFA and the own-profile responses report the unused recovery codes.

``User.recovery_codes`` is ``lazy="noload"``, so a ``UserOut`` built from the
user alone reported a fixed ``recovery_codes_left`` of 0. These tests run the
real routes on the test database: each response must carry the count of the
account's unused codes, which one COUNT query reads.
"""

from __future__ import annotations

import secrets
from datetime import UTC, datetime

import pyotp
import pytest
from fastapi import status

import app.models as models
from app.auth import mfa
from app.auth.security import get_password_hash
from tests.fixtures.auth.auth_fixtures import create_access_token

pytestmark = pytest.mark.asyncio

# (unused codes, used codes, expected count); no codes models an account that
# never enrolled MFA recovery codes.
CODE_STATES = pytest.mark.parametrize(
    ("unused", "used", "expected"),
    [(3, 2, 3), (0, 2, 0), (0, 0, 0)],
    ids=["codes-left", "all-used", "not-enrolled"],
)


def _account_credential() -> str:
    """A fresh value that satisfies the length, class and zxcvbn policy."""
    return f"{secrets.token_urlsafe(18)}Aa1!"


async def _store_recovery_codes(
    db_session, user: models.User, *, unused: int, used: int
) -> list[str]:
    """Store ``unused`` verifiable codes and ``used`` consumed ones."""
    plain_codes: list[str] = []
    for _ in range(unused):
        code = secrets.token_hex(8).upper()
        plain_codes.append(code)
        db_session.add(
            models.RecoveryCode(
                user_id=user.id,
                code_hash=await get_password_hash(code, validate_policy=False),
                is_used=False,
            )
        )
    for _ in range(used):
        # Consumed codes are never verified again; their hash is opaque.
        db_session.add(
            models.RecoveryCode(
                user_id=user.id,
                code_hash=f"synthetic-{secrets.token_hex(8)}",
                is_used=True,
                used_at=datetime.now(UTC),
            )
        )
    await db_session.commit()
    return plain_codes


async def _mfa_account(user_factory, mfa_totp_enrollment_factory, credential: str):
    user = await user_factory(
        email=f"recovery-{secrets.token_hex(4)}@example.com",
        hashed_password=await get_password_hash(credential),
        mfa_required=True,
        mfa_default_method=mfa.MFA_METHOD_TOTP,
    )
    _enrollment, secret = await mfa_totp_enrollment_factory(user)
    return user, secret


async def _pending_totp_challenge(async_client, email: str, credential: str) -> str:
    pending = await async_client.post(
        "/auth/login/json", json={"email": email, "password": credential}
    )
    assert pending.status_code == status.HTTP_202_ACCEPTED, pending.text
    return next(
        entry["challenge_token"]
        for entry in pending.json()["methods"]
        if entry["method"] == mfa.MFA_METHOD_TOTP
    )


@CODE_STATES
async def test_me_reports_unused_recovery_codes(
    async_client,
    user_factory,
    db_session,
    mfa_totp_enrollment_factory,
    unused,
    used,
    expected,
) -> None:
    user = await user_factory(full_name="Recovery Owner")
    if unused or used:
        await mfa_totp_enrollment_factory(user)
        await _store_recovery_codes(db_session, user, unused=unused, used=used)
    token, _session = await create_access_token(str(user.id), db_session)

    # No X-Query-Budget override: the COUNT fits the default read budget.
    response = await async_client.get(
        "/users/me", headers={"Authorization": f"Bearer {token}"}
    )

    assert response.status_code == status.HTTP_200_OK
    assert response.json()["recovery_codes_left"] == expected


@CODE_STATES
async def test_own_profile_update_reports_unused_recovery_codes(
    async_client,
    user_factory,
    db_session,
    mfa_totp_enrollment_factory,
    unused,
    used,
    expected,
) -> None:
    """Every own-profile write returns the profile through the same COUNT."""
    user = await user_factory(full_name="Recovery Editor")
    if unused or used:
        await mfa_totp_enrollment_factory(user)
        await _store_recovery_codes(db_session, user, unused=unused, used=used)
    token, _session = await create_access_token(str(user.id), db_session)

    response = await async_client.put(
        "/users/me", json={}, headers={"Authorization": f"Bearer {token}"}
    )

    assert response.status_code == status.HTTP_200_OK, response.text
    assert response.json()["recovery_codes_left"] == expected


async def test_password_login_without_mfa_reports_no_recovery_codes(
    async_client, user_factory
) -> None:
    credential = _account_credential()
    user = await user_factory(
        email=f"plain-{secrets.token_hex(4)}@example.com",
        hashed_password=await get_password_hash(credential),
    )

    response = await async_client.post(
        "/auth/login/json", json={"email": user.email, "password": credential}
    )

    assert response.status_code == status.HTTP_200_OK, response.text
    body = response.json()
    assert body["user"]["id"] == str(user.id)
    assert body["user"]["recovery_codes_left"] == 0


@CODE_STATES
async def test_totp_login_reports_unused_recovery_codes(
    async_client,
    user_factory,
    db_session,
    mfa_totp_enrollment_factory,
    unused,
    used,
    expected,
) -> None:
    credential = _account_credential()
    user, secret = await _mfa_account(
        user_factory, mfa_totp_enrollment_factory, credential
    )
    await _store_recovery_codes(db_session, user, unused=unused, used=used)
    challenge_token = await _pending_totp_challenge(
        async_client, user.email, credential
    )

    response = await async_client.post(
        "/auth/mfa/verify",
        json={
            "method": mfa.MFA_METHOD_TOTP,
            "challenge_token": challenge_token,
            "code": pyotp.TOTP(secret).now(),
        },
    )

    assert response.status_code == status.HTTP_200_OK, response.text
    assert response.json()["user"]["recovery_codes_left"] == expected


@pytest.mark.parametrize(
    ("unused", "expected"), [(2, 1), (1, 0)], ids=["one-left", "last-code"]
)
async def test_recovery_code_login_reports_the_codes_left_after_it(
    async_client,
    user_factory,
    db_session,
    mfa_totp_enrollment_factory,
    unused,
    expected,
) -> None:
    credential = _account_credential()
    user, _secret = await _mfa_account(
        user_factory, mfa_totp_enrollment_factory, credential
    )
    plain_codes = await _store_recovery_codes(db_session, user, unused=unused, used=1)
    challenge_token = await _pending_totp_challenge(
        async_client, user.email, credential
    )

    response = await async_client.post(
        "/auth/mfa/verify",
        json={
            "method": mfa.MFA_METHOD_RECOVERY_CODE,
            "challenge_token": challenge_token,
            "code": plain_codes[0],
        },
    )

    assert response.status_code == status.HTTP_200_OK, response.text
    # The code that authenticated this login no longer counts.
    assert response.json()["user"]["recovery_codes_left"] == expected
    assert await mfa.count_remaining_recovery_codes(db_session, user=user) == expected
