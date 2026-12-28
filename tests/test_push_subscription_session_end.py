"""Push delivery stops for the devices of sign-ins that are ended for security.

Every case goes through the public API. A "device" is one sign-in with the
browser endpoint it registered; what counts is which endpoints the delivery
query would still send to.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import NamedTuple
from unittest.mock import AsyncMock

import pytest
from fastapi import status
from sqlalchemy import update

from app import models
from app.auth.mfa import create_totp_secret
from app.auth.security import get_password_hash
from app.cli import db as cli_db
from app.core.database import async_session
from app.routers import notifications
from app.services.auth_service import _hash_token
from app.services.notifications.delivery import push_subscription_query
from app.services.session_cleanup import cleanup_expired_sessions
from tests.fixtures.auth.auth_fixtures import create_access_token
from tests.helpers.synthetic_credentials import make_test_password


class Device(NamedTuple):
    headers: dict[str, str]
    session_id: uuid.UUID
    endpoint: str


@pytest.fixture(autouse=True)
def offline_services(monkeypatch: pytest.MonkeyPatch) -> None:
    # The only calls that would leave the process: the DNS lookup of the push
    # endpoint and the breached-password lookup.
    monkeypatch.setattr(notifications, "_validate_public_endpoint_dns", AsyncMock())
    monkeypatch.setattr("app.services.auth_service.validate_password_hibp", AsyncMock())
    monkeypatch.setattr("app.auth.security.validate_password_hibp", AsyncMock())


def _endpoint() -> str:
    return f"https://push.example.com/{uuid.uuid4().hex}"


async def _register(async_client, headers: dict[str, str], endpoint: str):
    return await async_client.post(
        "/push/subscribe",
        json={"endpoint": endpoint, "keys": {"p256dh": "p256dh", "auth": "auth"}},
        headers=headers,
    )


async def _device(async_client, db_session, user_id: uuid.UUID) -> Device:
    token, session = await create_access_token(str(user_id), db_session)
    headers = {"Authorization": f"Bearer {token}"}
    endpoint = _endpoint()
    registered = await _register(async_client, headers, endpoint)
    assert registered.status_code == status.HTTP_200_OK, registered.text
    return Device(headers, session.id, endpoint)


def _named(statements: list[str]) -> list[str]:
    """Verb and table of each statement, without the PostgreSQL tenant setting."""
    named = []
    for statement in statements:
        words = statement.split()
        if words[:2] == ["SELECT", "set_config('app.current_tenant',"]:
            continue
        table = {"SELECT": "FROM", "DELETE": "FROM"}.get(words[0])
        named.append(f"{words[0]} {words[words.index(table) + 1 if table else 1]}")
    return named


async def _unlinked_endpoint(db_session, user_id: uuid.UUID) -> str:
    """A row stored before subscriptions recorded their sign-in."""
    endpoint = _endpoint()
    db_session.add(
        models.PushSubscription(
            user_id=user_id, endpoint=endpoint, p256dh="p256dh", auth="auth", topics=[]
        )
    )
    await db_session.commit()
    return endpoint


async def _targets(db_session, user_id: uuid.UUID) -> set[str]:
    async with async_session() as reader:
        rows = await reader.execute(
            push_subscription_query().where(models.PushSubscription.user_id == user_id)
        )
        return {row.endpoint for row in rows.scalars()}


async def _user_with_password(user_factory) -> tuple[uuid.UUID, str, str]:
    password = make_test_password()
    user = await user_factory(hashed_password=await get_password_hash(password))
    return user.id, user.email, password


async def _email_change_link(db_session, user_id: uuid.UUID) -> str:
    token = uuid.uuid4().hex
    db_session.add(
        models.EmailChangeToken(
            user_id=user_id,
            new_email=f"moved-{uuid.uuid4().hex}@example.net",
            token_hash=_hash_token(token),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
        )
    )
    await db_session.commit()
    return token


async def test_password_change_keeps_only_the_current_device(
    async_client, db_session, user_factory
) -> None:
    user_id, _, password = await _user_with_password(user_factory)
    other_id = (await user_factory()).id
    bystander = await _device(async_client, db_session, other_id)
    current = await _device(async_client, db_session, user_id)
    elsewhere = await _device(async_client, db_session, user_id)
    await _unlinked_endpoint(db_session, user_id)

    changed = await async_client.post(
        "/users/me/password",
        json={
            "current_password": password,
            "new_password": make_test_password(excluding=(password,)),
        },
        headers=current.headers,
    )

    assert changed.status_code == status.HTTP_200_OK, changed.text
    assert await _targets(db_session, user_id) == {current.endpoint}
    assert await _targets(db_session, other_id) == {bystander.endpoint}
    ended = await async_client.get("/users/me", headers=elsewhere.headers)
    assert ended.status_code == status.HTTP_401_UNAUTHORIZED


async def test_ending_other_sessions_keeps_only_the_current_device(
    async_client, db_session, user_factory
) -> None:
    user_id = (await user_factory()).id
    other_id = (await user_factory()).id
    bystander = await _device(async_client, db_session, other_id)
    current = await _device(async_client, db_session, user_id)
    await _device(async_client, db_session, user_id)
    await _unlinked_endpoint(db_session, user_id)

    ended = await async_client.post(
        "/auth/sessions/revoke-others", headers=current.headers
    )

    assert ended.status_code == status.HTTP_200_OK, ended.text
    assert await _targets(db_session, user_id) == {current.endpoint}
    assert await _targets(db_session, other_id) == {bystander.endpoint}


async def test_expiry_keeps_push_until_the_other_sessions_are_ended(
    async_client, db_session, user_factory
) -> None:
    user_id = (await user_factory()).id
    current = await _device(async_client, db_session, user_id)
    forgotten = await _device(async_client, db_session, user_id)
    await db_session.execute(
        update(models.ActiveSession)
        .where(models.ActiveSession.id == forgotten.session_id)
        .values(expires_at=datetime.now(UTC) - timedelta(minutes=1))
    )
    await db_session.commit()
    await cleanup_expired_sessions(db=db_session)

    # A sign-in that merely ran out keeps its notifications.
    assert await _targets(db_session, user_id) == {
        current.endpoint,
        forgotten.endpoint,
    }

    ended = await async_client.post(
        "/auth/sessions/revoke-others", headers=current.headers
    )

    assert ended.status_code == status.HTTP_200_OK, ended.text
    assert await _targets(db_session, user_id) == {current.endpoint}


async def test_ending_one_session_removes_its_device_and_the_unlinked_ones(
    async_client, db_session, user_factory
) -> None:
    user_id = (await user_factory()).id
    current = await _device(async_client, db_session, user_id)
    lost = await _device(async_client, db_session, user_id)
    kept = await _device(async_client, db_session, user_id)
    await _unlinked_endpoint(db_session, user_id)

    ended = await async_client.delete(
        f"/auth/sessions/{lost.session_id}", headers=current.headers
    )

    assert ended.status_code == status.HTTP_200_OK, ended.text
    assert await _targets(db_session, user_id) == {current.endpoint, kept.endpoint}

    own = await async_client.delete(
        f"/auth/sessions/{current.session_id}", headers=current.headers
    )

    assert own.status_code == status.HTTP_200_OK, own.text
    assert await _targets(db_session, user_id) == {kept.endpoint}


async def test_password_reset_removes_every_device(
    async_client, db_session, user_factory
) -> None:
    user_id, email, password = await _user_with_password(user_factory)
    await _device(async_client, db_session, user_id)
    await _device(async_client, db_session, user_id)
    await _unlinked_endpoint(db_session, user_id)
    reset_link = uuid.uuid4().hex
    db_session.add(
        models.PasswordResetToken(
            user_id=user_id,
            token_hash=_hash_token(reset_link),
            expires_at=datetime.now(UTC) + timedelta(hours=1),
        )
    )
    await db_session.commit()
    replacement = make_test_password(excluding=(password,))

    reset = await async_client.post(
        "/password/reset", json={"token": reset_link, "password": replacement}
    )

    assert reset.status_code == status.HTTP_200_OK, reset.text
    assert await _targets(db_session, user_id) == set()

    signed_in = await async_client.post(
        "/auth/login", data={"username": email, "password": replacement}
    )
    assert signed_in.status_code == status.HTTP_200_OK, signed_in.text
    headers = {"Authorization": f"Bearer {signed_in.cookies.get('access_token_v2')}"}
    async_client.cookies.clear()

    # The same browser registers again after the new sign-in.
    browser = _endpoint()
    registered = await _register(async_client, headers, browser)
    assert registered.status_code == status.HTTP_200_OK, registered.text
    assert await _targets(db_session, user_id) == {browser}


async def test_confirmed_email_change_keeps_only_the_current_device(
    async_client, db_session, user_factory
) -> None:
    user_id = (await user_factory()).id
    current = await _device(async_client, db_session, user_id)
    await _device(async_client, db_session, user_id)
    await _unlinked_endpoint(db_session, user_id)
    link = await _email_change_link(db_session, user_id)

    confirmed = await async_client.post(
        "/users/me/email/confirm", json={"token": link}, headers=current.headers
    )

    assert confirmed.status_code == status.HTTP_200_OK, confirmed.text
    assert await _targets(db_session, user_id) == {current.endpoint}


@pytest.mark.parametrize("factor", ["email", "totp"])
async def test_disabling_a_factor_keeps_only_the_device_that_asked(
    async_client, db_session, user_factory, factor: str
) -> None:
    email_factor = factor == "email"
    user_id = (
        await user_factory(
            email_mfa_enabled_at=datetime.now(UTC) if email_factor else None
        )
    ).id
    enrollment = models.MfaTotpEnrollment(
        user_id=user_id,
        secret=create_totp_secret(),
        label="authenticator",
        is_active=True,
        confirmed_at=datetime.now(UTC),
    )
    if not email_factor:
        db_session.add(enrollment)
        await db_session.commit()
    path = "/auth/mfa/email" if email_factor else f"/auth/mfa/totp/{enrollment.id}"
    current = await _device(async_client, db_session, user_id)
    await _device(async_client, db_session, user_id)

    disabled = await async_client.delete(path, headers=current.headers)

    assert disabled.status_code == status.HTTP_200_OK, disabled.text
    assert await _targets(db_session, user_id) == {current.endpoint}
    signed_out = await async_client.get("/users/me", headers=current.headers)
    assert signed_out.status_code == status.HTTP_401_UNAUTHORIZED


async def test_the_fingerprint_check_ends_the_device_of_the_session_it_revokes(
    async_client,
    db_session,
    user_factory,
    assert_max_queries,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user_id = (await user_factory()).id
    current = await _device(async_client, db_session, user_id)
    copied = await _device(async_client, db_session, user_id)
    await db_session.execute(
        update(models.ActiveSession)
        .where(models.ActiveSession.id == copied.session_id)
        .values(user_agent="Original/1.0", fingerprint_hash="original")
    )
    await db_session.commit()
    # The check only revokes outside the development and testing environments.
    monkeypatch.setenv("ENVIRONMENT", "production")

    # PostgreSQL adds the tenant setting to the statements of a request, so the
    # statements are named here instead of counted by the default read budget.
    async with assert_max_queries(6) as statements:
        refused = await async_client.get(
            "/users/me", headers={**copied.headers, "X-Disable-Query-Budget": "1"}
        )

    assert refused.status_code == status.HTTP_403_FORBIDDEN, refused.text
    assert _named(statements) == [
        "SELECT users",
        "SELECT users",
        "DELETE push_subscriptions",
        "UPDATE active_sessions",
        "DELETE known_login_devices",
    ]
    assert await _targets(db_session, user_id) == {current.endpoint}


async def test_an_operator_password_reset_removes_every_device(
    db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    tenant = models.Tenant(name="Push tenant", slug=f"push-{uuid.uuid4().hex[:12]}")
    db_session.add(tenant)
    await db_session.commit()
    tenant_id = tenant.id
    admin = await user_factory(role="admin", tenant_id=tenant_id)
    admin_id, email = admin.id, admin.email
    await _unlinked_endpoint(db_session, admin_id)
    commands: list = []
    monkeypatch.setattr(cli_db, "asyncio", SimpleNamespace(run=commands.append))
    monkeypatch.setattr(cli_db.settings, "mvp_tenant_id", tenant_id)

    cli_db.create_admin(
        email=email, password=make_test_password(), full_name="Operator"
    )
    await commands.pop()

    assert await _targets(db_session, admin_id) == set()


async def test_registration_that_outlives_its_sign_in_is_refused(
    async_client, db_session, user_factory, monkeypatch: pytest.MonkeyPatch
) -> None:
    user_id = (await user_factory()).id
    token, session = await create_access_token(str(user_id), db_session)
    session_id = session.id

    async def end_the_sign_in_meanwhile(_endpoint: str) -> None:
        # The request is already authenticated; another one ends its session
        # while the endpoint is still being checked.
        async with async_session() as other:
            await other.execute(
                update(models.ActiveSession)
                .where(models.ActiveSession.id == session_id)
                .values(revoked_at=datetime.now(UTC))
            )
            await other.commit()

    monkeypatch.setattr(
        notifications, "_validate_public_endpoint_dns", end_the_sign_in_meanwhile
    )

    refused = await _register(
        async_client, {"Authorization": f"Bearer {token}"}, _endpoint()
    )

    assert refused.status_code == status.HTTP_401_UNAUTHORIZED, refused.text
    assert await _targets(db_session, user_id) == set()
