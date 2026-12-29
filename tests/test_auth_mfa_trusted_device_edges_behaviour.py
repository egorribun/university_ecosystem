"""Edge behaviour tests for trusted device token issuance and consumption."""

from __future__ import annotations

import base64
from datetime import UTC, datetime

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.mfa import trusted_device
from app.auth.mfa.trusted_device import (
    _consume_trusted_device_token,
    create_trusted_device_token,
)
from app.core.config import settings
from app.models import TrustedDevice, User

_FIXED_NOW = datetime(2026, 6, 15, 12, 0, tzinfo=UTC)


@pytest.fixture(autouse=True)
def _configure_trusted_device_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    key = bytes(range(32))
    encoded = base64.urlsafe_b64encode(key).decode("ascii").rstrip("=")
    monkeypatch.setattr(settings, "mfa_trusted_device_hmac_keys", f"edge-key:{encoded}")
    monkeypatch.setattr(settings, "mfa_trusted_device_active_hmac_key_id", "edge-key")
    monkeypatch.setattr(settings, "trusted_device_expire_days", 30)
    monkeypatch.setattr(trusted_device, "_utcnow", lambda: _FIXED_NOW)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("user_agent", "ip_address"),
    [
        (None, None),
        ("", ""),
        (None, "203.0.113.10"),
        ("", "203.0.113.10"),
        ("ExampleBrowser/1.0", None),
        ("ExampleBrowser/1.0", ""),
    ],
)
async def test_create_trusted_device_token_rejects_missing_binding(
    db_session: AsyncSession,
    test_user: User,
    user_agent: str | None,
    ip_address: str | None,
) -> None:
    with pytest.raises(ValueError, match="trusted-device binding is required"):
        await create_trusted_device_token(
            db_session,
            user=test_user,
            user_agent=user_agent,
            ip_address=ip_address,
        )

    devices = list(
        (
            await db_session.scalars(
                select(TrustedDevice).where(TrustedDevice.user_id == test_user.id)
            )
        ).all()
    )
    assert devices == []


@pytest.mark.asyncio
async def test_create_trusted_device_token_persists_normal_values(
    db_session: AsyncSession,
    test_user: User,
) -> None:
    test_user.mfa_epoch = 5
    token, expires_at = await create_trusted_device_token(
        db_session,
        user=test_user,
        user_agent="ExampleBrowser/1.0",
        ip_address="203.0.113.10",
    )

    expected_expiry = datetime(2026, 7, 15, 12, 0, tzinfo=UTC)
    assert len(token) == 64
    assert expires_at.tzinfo == UTC
    assert expires_at == expected_expiry

    device = (
        await db_session.scalars(
            select(TrustedDevice).where(TrustedDevice.user_id == test_user.id)
        )
    ).one()
    stored_expiry = (
        device.expires_at.replace(tzinfo=UTC)
        if device.expires_at.tzinfo is None
        else device.expires_at
    )
    assert device.user_agent == "ExampleBrowser/1.0"
    assert device.ip_address == "203.0.113.10"
    assert device.token_key_id == "edge-key"
    assert device.mfa_epoch == 5
    assert stored_expiry == expected_expiry
    assert device.token_hash != token
    assert len(device.token_hash) == 64


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("user_agent", "ip_address", "expected_ua", "expected_ip"),
    [
        (
            "A" * 600,
            "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
            "A" * 512,
            "2001:0db8:85a3:0000:0000:8a2e:0370:7334",
        ),
        ("B" * 512, "203.0.113.10", "B" * 512, "203.0.113.10"),
    ],
)
async def test_create_trusted_device_token_bounds_metadata_lengths(
    db_session: AsyncSession,
    test_user: User,
    user_agent: str,
    ip_address: str,
    expected_ua: str,
    expected_ip: str,
) -> None:
    token, expires_at = await create_trusted_device_token(
        db_session,
        user=test_user,
        user_agent=user_agent,
        ip_address=ip_address,
    )

    assert len(token) == 64
    assert expires_at.tzinfo == UTC
    device = (
        await db_session.scalars(
            select(TrustedDevice).where(TrustedDevice.user_id == test_user.id)
        )
    ).one()
    assert device.user_agent == expected_ua
    assert device.ip_address == expected_ip


@pytest.mark.asyncio
async def test_create_trusted_device_token_stores_whitespace_values_verbatim(
    db_session: AsyncSession,
    test_user: User,
) -> None:
    raw_ua = "  ExampleBrowser/2.0  "
    raw_ip = "  203.0.113.11  "
    token, _ = await create_trusted_device_token(
        db_session,
        user=test_user,
        user_agent=raw_ua,
        ip_address=raw_ip,
    )

    device = (
        await db_session.scalars(
            select(TrustedDevice).where(TrustedDevice.user_id == test_user.id)
        )
    ).one()
    assert device.user_agent == raw_ua
    assert device.ip_address == raw_ip

    rotated = await _consume_trusted_device_token(
        db_session,
        user=test_user,
        token=token,
        request_ip="203.0.113.11",
        request_ua="ExampleBrowser/2.0",
    )
    assert rotated is not None
    assert len(rotated) == 64
    assert rotated != token


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_token", ["", None, 123, b"bytes"])
async def test_consume_rejects_empty_or_non_string_token_without_db_queries(
    db_session: AsyncSession,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    bad_token: object,
) -> None:
    recorded: list[object] = []
    original_execute = db_session.execute

    async def record_execute(
        statement: object, *args: object, **kwargs: object
    ) -> object:
        recorded.append(statement)
        return await original_execute(statement, *args, **kwargs)

    monkeypatch.setattr(db_session, "execute", record_execute)
    result = await _consume_trusted_device_token(
        db_session,
        user=test_user,
        token=bad_token,
        request_ip="203.0.113.10",
        request_ua="ExampleBrowser/1.0",
    )

    assert result is None
    assert recorded == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("request_ip", "request_ua"),
    [
        (None, "ExampleBrowser/1.0"),
        ("", "ExampleBrowser/1.0"),
        ("203.0.113.10", None),
        ("203.0.113.10", ""),
    ],
)
async def test_consume_rejects_missing_binding_without_db_queries(
    db_session: AsyncSession,
    test_user: User,
    monkeypatch: pytest.MonkeyPatch,
    request_ip: str | None,
    request_ua: str | None,
) -> None:
    issued_token, _ = await create_trusted_device_token(
        db_session,
        user=test_user,
        user_agent="ExampleBrowser/1.0",
        ip_address="203.0.113.10",
    )
    device = (
        await db_session.scalars(
            select(TrustedDevice).where(TrustedDevice.user_id == test_user.id)
        )
    ).one()
    issued_hash = device.token_hash

    recorded: list[object] = []
    original_execute = db_session.execute

    async def record_execute(
        statement: object, *args: object, **kwargs: object
    ) -> object:
        recorded.append(statement)
        return await original_execute(statement, *args, **kwargs)

    monkeypatch.setattr(db_session, "execute", record_execute)
    result = await _consume_trusted_device_token(
        db_session,
        user=test_user,
        token=issued_token,
        request_ip=request_ip,
        request_ua=request_ua,
    )

    assert result is None
    assert recorded == []

    monkeypatch.setattr(db_session, "execute", original_execute)
    await db_session.refresh(device)
    assert device.token_hash == issued_hash


@pytest.mark.asyncio
async def test_consume_returns_none_for_unknown_token_and_keeps_existing_device(
    db_session: AsyncSession,
    test_user: User,
) -> None:
    issued_token, _ = await create_trusted_device_token(
        db_session,
        user=test_user,
        user_agent="ExampleBrowser/1.0",
        ip_address="203.0.113.10",
    )
    device = (
        await db_session.scalars(
            select(TrustedDevice).where(TrustedDevice.user_id == test_user.id)
        )
    ).one()
    issued_hash = device.token_hash
    unknown_token = "u" * 64
    assert unknown_token != issued_token

    result = await _consume_trusted_device_token(
        db_session,
        user=test_user,
        token=unknown_token,
        request_ip="203.0.113.10",
        request_ua="ExampleBrowser/1.0",
    )
    assert result is None

    await db_session.refresh(device)
    assert device.token_hash == issued_hash

    rotated = await _consume_trusted_device_token(
        db_session,
        user=test_user,
        token=issued_token,
        request_ip="203.0.113.10",
        request_ua="ExampleBrowser/1.0",
    )
    assert rotated is not None
    assert len(rotated) == 64
    assert rotated != issued_token
