"""Created users and /users/me echo the rows the database really holds.

Every ``User`` relationship is ``lazy="noload"``. ``Session.refresh`` reloads a
named relationship with that mapped strategy, so a refresh after create reset the
profile, preferences and education path to ``None`` and a refresh in the MFA
loader returned no factors. These tests run the real ORM on the test database;
the loader's own cases live in ``tests/test_user_loaders_closure.py``.
"""

from __future__ import annotations

import secrets
import uuid

import pytest
from sqlalchemy import select

import app.models as models
from app.repositories.user_repository import UserRepository
from tests.fixtures.auth.auth_fixtures import create_access_token

pytestmark = pytest.mark.asyncio

# The live XSS acceptance creates an account with this display name; the stored
# value and every echo of it must keep the markup verbatim.
HTML_LIKE_NAME = (
    "Live XSS xss0123456789ab <img src=x onerror=alert('xss0123456789ab-name')> "
    "<script>alert('xss0123456789ab-name-script')</script>"
)
DISPLAY_NAMES = pytest.mark.parametrize(
    "full_name", ["Plain Created Name", HTML_LIKE_NAME], ids=["plain", "html-like"]
)


def _account_credential() -> str:
    """A fresh value that satisfies the length, class and zxcvbn policy."""
    return f"{secrets.token_urlsafe(18)}Aa1!"


def _synthetic_hash() -> str:
    """An opaque stored-hash stand-in; these tests never verify a password."""
    return f"synthetic-{secrets.token_hex(8)}"


async def _stored_full_name(db_session, user_id) -> str | None:
    return await db_session.scalar(
        select(models.UserProfile.full_name).where(
            models.UserProfile.user_id == user_id
        )
    )


@DISPLAY_NAMES
async def test_admin_create_response_echoes_the_stored_profile(
    async_client, user_factory, db_session, full_name
) -> None:
    admin = await user_factory(
        email=f"admin-{secrets.token_hex(4)}@example.com", role="admin"
    )
    token, _session = await create_access_token(str(admin.id), db_session)

    response = await async_client.post(
        "/users",
        json={
            "email": f"created-{secrets.token_hex(4)}@example.com",
            "password": _account_credential(),
            "full_name": full_name,
            "role": "student",
            "timezone": "Europe/Moscow",
            "institute": "Test Institute",
        },
        headers={"Authorization": f"Bearer {token}"},
    )

    assert response.status_code == 200
    body = response.json()
    assert body["full_name"] == full_name
    assert body["timezone"] == "Europe/Moscow"
    assert body["institute"] == "Test Institute"
    assert body["education_path"]["institute"] == "Test Institute"
    assert body["totp_enrollments"] == []
    assert await _stored_full_name(db_session, uuid.UUID(body["id"])) == full_name


@DISPLAY_NAMES
async def test_registration_create_returns_the_stored_profile(
    db_session, full_name
) -> None:
    # POST /auth/register answers only {"status": "ok"}; the DTO that the
    # registration service receives from create_with_invite is the echo.
    invite = models.InviteCode(code=f"LOAD-{secrets.token_hex(4)}", role="teacher")
    db_session.add(invite)
    await db_session.commit()
    repo = UserRepository(db_session)

    invited = await repo.create_with_invite(
        {
            "email": f"invited-{secrets.token_hex(4)}@example.com",
            "hashed_password": _synthetic_hash(),
            "role": "teacher",
            "full_name": full_name,
            "timezone": "Europe/Moscow",
            "institute": "Test Institute",
        },
        invite,
    )
    plain = await repo.create_with_invite(
        {
            "email": f"plain-{secrets.token_hex(4)}@example.com",
            "hashed_password": _synthetic_hash(),
            "role": "student",
            "full_name": full_name,
        },
        None,
    )
    await db_session.commit()

    assert invited.full_name == full_name
    assert invited.profile is not None
    assert invited.profile.full_name == full_name
    assert invited.preferences is not None
    assert invited.preferences.timezone == "Europe/Moscow"
    assert invited.education_path is not None
    assert invited.education_path.institute == "Test Institute"
    assert plain.full_name == full_name
    # The caller's commit writes the invite update with the new account.
    stored_invite = (
        await db_session.execute(
            select(models.InviteCode.is_used, models.InviteCode.used_by_user_id).where(
                models.InviteCode.id == invite.id
            )
        )
    ).one()
    assert tuple(stored_invite) == (True, invited.id)
    assert await _stored_full_name(db_session, invited.id) == full_name


async def test_me_reports_a_confirmed_totp_factor(
    async_client, user_factory, db_session, mfa_totp_enrollment_factory
) -> None:
    # /users/me loads its user through get_current_user_full, which relies on
    # ensure_mfa_relationships_loaded for the factor list.
    owner = await user_factory(full_name="Factor Owner")
    enrollment, _ = await mfa_totp_enrollment_factory(owner)
    token, _session = await create_access_token(str(owner.id), db_session)

    # No X-Query-Budget override: the factor list fits the default read budget.
    response = await async_client.get(
        "/users/me", headers={"Authorization": f"Bearer {token}"}
    )

    assert response.status_code == 200
    body = response.json()
    assert body["full_name"] == "Factor Owner"
    assert [item["id"] for item in body["totp_enrollments"]] == [str(enrollment.id)]
