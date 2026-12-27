"""Behavioral tests for account lockout rules, deadlines, alerts, and formatting."""

from __future__ import annotations

import hashlib
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta, tzinfo
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import TextClause
from sqlalchemy.sql.selectable import Select

from app.core.config import settings
from app.models import FailedLoginAttempt, KnownLoginDevice, User
from app.models import auth as auth_models
from app.services.auth import known_devices, lockout
from app.services.auth.known_devices import DeviceClaim
from app.services.auth.lockout import LockoutService, lockout_source

_SOURCE_ONE = "192.0.2.1"
_SOURCE_TWO = "192.0.2.2"
_SOURCE_THREE = "192.0.2.3"
_ALERT_MARKER = "owner-alert"


class _FixedClock:
    def __init__(self, initial: datetime) -> None:
        self.current = initial

    def now(self, tz: tzinfo | None = None) -> datetime:
        if tz is None:
            return self.current.replace(tzinfo=None)
        return self.current.astimezone(tz)

    def advance(
        self,
        *,
        hours: int = 0,
        minutes: int = 0,
        seconds: int = 0,
        microseconds: int = 0,
    ) -> None:
        self.current += timedelta(
            hours=hours,
            minutes=minutes,
            seconds=seconds,
            microseconds=microseconds,
        )


def _install_clock(monkeypatch: pytest.MonkeyPatch, initial: datetime) -> _FixedClock:
    clock = _FixedClock(initial)
    monkeypatch.setattr(lockout, "datetime", clock)
    monkeypatch.setattr(auth_models, "datetime", clock)
    monkeypatch.setattr(known_devices, "datetime", clock)
    return clock


def _unique_email(prefix: str) -> str:
    return f"{prefix}-{uuid4().hex}@example.com"


async def _stored_attempts(
    db_session: AsyncSession, email: str
) -> list[FailedLoginAttempt]:
    result = await db_session.scalars(
        select(FailedLoginAttempt)
        .where(FailedLoginAttempt.email == email)
        .order_by(FailedLoginAttempt.attempted_at.asc())
    )
    return list(result.all())


@pytest.mark.parametrize(
    ("database_url", "expects_lock"),
    [
        ("not-a-valid-url", False),
        ("sqlite+aiosqlite:///:memory:", False),
        ("postgresql+asyncpg://localhost/university", True),
    ],
    ids=["invalid-url", "sqlite-url", "postgresql-url"],
)
async def test_get_active_lockout_locks_email_only_for_postgresql_url(
    monkeypatch: pytest.MonkeyPatch,
    database_url: str,
    expects_lock: bool,
) -> None:
    monkeypatch.setattr(settings, "database_url", database_url)
    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "1:30")
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "")
    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 0)
    db = AsyncMock()
    empty_result = MagicMock()
    empty_result.scalars.return_value.all.return_value = []
    db.execute.return_value = empty_result
    email = _unique_email("dialect")

    deadline = await LockoutService(db).get_active_lockout(email, _SOURCE_ONE)

    assert deadline is None
    db.commit.assert_not_awaited()
    db.flush.assert_not_awaited()
    calls = db.execute.await_args_list
    if expects_lock:
        assert len(calls) == 2
        assert len(calls[0].args) == 2
        assert isinstance(calls[0].args[0], TextClause)
        assert calls[0].args[1] == {"email": email}
        assert isinstance(calls[1].args[0], Select)
    else:
        assert len(calls) == 1
        assert isinstance(calls[0].args[0], Select)


async def test_invalid_database_url_clears_only_target_source_without_advisory_lock(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "database_url", "not-a-valid-url")
    email = _unique_email("invalid-url")
    attempted_at = datetime(2026, 7, 23, 12, 0, 0, tzinfo=UTC)
    db_session.add_all(
        [
            FailedLoginAttempt(
                email=email, ip_address=_SOURCE_ONE, attempted_at=attempted_at
            ),
            FailedLoginAttempt(
                email=email, ip_address=_SOURCE_TWO, attempted_at=attempted_at
            ),
        ]
    )
    await db_session.commit()

    deleted = await LockoutService(db_session).clear_failed_attempts(email, _SOURCE_ONE)

    assert deleted == 1
    remaining = await _stored_attempts(db_session, email)
    assert [row.ip_address for row in remaining] == [_SOURCE_TWO]


async def test_account_rules_only_delay_unknown_devices_and_expire_cleanly(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    start = datetime(2026, 7, 23, 12, 0, 0, tzinfo=UTC)
    clock = _install_clock(monkeypatch, start)
    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "")
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "2:60")
    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 60)

    user = await user_factory()
    email = user.email
    epoch = int(user.mfa_epoch or 0)
    token = "browser-one"
    material = f"known-device\x1f{user.tenant_id}\x1f{user.id}\x1f{token}"
    claim = DeviceClaim(token, user.id, user.tenant_id, epoch)
    db_session.add(
        KnownLoginDevice(
            user_id=user.id,
            token_hash=hashlib.sha256(material.encode("utf-8")).hexdigest(),
            mfa_epoch=epoch,
            expires_at=start + timedelta(days=30),
            created_at=start,
        )
    )
    db_session.add(
        FailedLoginAttempt(
            email=email, user_id=user.id, ip_address=_SOURCE_ONE, attempted_at=start
        )
    )
    await db_session.commit()

    service = LockoutService(db_session)
    assert await service.get_active_lockout(email, _SOURCE_THREE) is None

    db_session.add(
        FailedLoginAttempt(
            email=email, user_id=user.id, ip_address=_SOURCE_TWO, attempted_at=start
        )
    )
    await db_session.commit()

    expected_deadline = datetime(2026, 7, 23, 12, 1, 0, tzinfo=UTC)
    assert await service.get_active_lockout(email, _SOURCE_THREE) == expected_deadline
    assert await service.get_active_lockout(email, _SOURCE_THREE, device=claim) is None
    assert await service.register_failed_attempt(email, user.id, _SOURCE_THREE) == (
        expected_deadline,
        False,
        0,
    )
    assert len(await _stored_attempts(db_session, email)) == 2

    clock.advance(seconds=60)
    assert await service.get_active_lockout(email, _SOURCE_THREE) is None


@pytest.mark.parametrize(
    ("source_rules", "account_rules"),
    [("", ""), ("bad,0:5", "bad,5:0")],
    ids=["empty-rules", "malformed-rules"],
)
async def test_no_lockout_rules_leaves_stale_attempts_and_returns_none(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    source_rules: str,
    account_rules: str,
) -> None:
    start = datetime(2026, 7, 23, 12, 0, 0, tzinfo=UTC)
    _install_clock(monkeypatch, start)
    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", source_rules)
    monkeypatch.setattr(
        settings.security, "auth_lockout_account_thresholds", account_rules
    )
    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 1)
    email = _unique_email("no-rules")
    db_session.add(
        FailedLoginAttempt(
            email=email,
            ip_address=_SOURCE_ONE,
            attempted_at=start - timedelta(minutes=10),
        )
    )
    await db_session.commit()

    assert await LockoutService(db_session).get_active_lockout(email, _SOURCE_ONE) is (
        None
    )
    remaining = await _stored_attempts(db_session, email)
    assert len(remaining) == 1


async def test_source_lockout_expires_at_exact_deadline_and_allows_fresh_attempt(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    start = datetime(2026, 7, 23, 12, 0, 0, tzinfo=UTC)
    clock = _install_clock(monkeypatch, start)
    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", "2:30")
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "")
    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 60)
    email = _unique_email("exact-expiry")
    db_session.add_all(
        [
            FailedLoginAttempt(email=email, ip_address=_SOURCE_ONE, attempted_at=start),
            FailedLoginAttempt(email=email, ip_address=_SOURCE_ONE, attempted_at=start),
        ]
    )
    await db_session.commit()

    service = LockoutService(db_session)
    first_deadline = datetime(2026, 7, 23, 12, 0, 30, tzinfo=UTC)
    clock.advance(seconds=29, microseconds=999_999)
    assert await service.get_active_lockout(email, _SOURCE_ONE) == first_deadline
    assert await service.get_active_lockout(email, _SOURCE_TWO) is None

    clock.advance(microseconds=1)
    assert await service.get_active_lockout(email, _SOURCE_ONE) is None

    next_deadline = datetime(2026, 7, 23, 12, 1, 0, tzinfo=UTC)
    assert await service.register_failed_attempt(email, None, _SOURCE_ONE) == (
        next_deadline,
        True,
        2,
    )
    assert len(await _stored_attempts(db_session, email)) == 3

    clock.advance(seconds=29)
    assert await service.register_failed_attempt(email, None, _SOURCE_ONE) == (
        next_deadline,
        False,
        2,
    )
    assert len(await _stored_attempts(db_session, email)) == 3


@pytest.mark.parametrize(
    "source_rules",
    ["2:300,3:30", "2:30,3:300"],
    ids=["earlier-rule-longer", "later-rule-longer"],
)
async def test_source_lockout_keeps_longest_active_deadline(
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
    source_rules: str,
) -> None:
    start = datetime(2026, 7, 23, 12, 0, 0, tzinfo=UTC)
    _install_clock(monkeypatch, start)
    monkeypatch.setattr(settings.security, "auth_lockout_thresholds", source_rules)
    monkeypatch.setattr(settings.security, "auth_lockout_account_thresholds", "")
    monkeypatch.setattr(settings.security, "auth_lockout_history_minutes", 60)
    email = _unique_email("longest-rule")
    db_session.add_all(
        [
            FailedLoginAttempt(
                email=email,
                ip_address=_SOURCE_ONE,
                attempted_at=start - timedelta(minutes=10),
            ),
            FailedLoginAttempt(email=email, ip_address=_SOURCE_ONE, attempted_at=start),
            FailedLoginAttempt(email=email, ip_address=_SOURCE_ONE, attempted_at=start),
        ]
    )
    await db_session.commit()

    deadline = await LockoutService(db_session).get_active_lockout(email, _SOURCE_ONE)

    assert deadline == datetime(2026, 7, 23, 12, 5, 0, tzinfo=UTC)


async def test_claim_owner_alert_checks_only_newest_marker_and_enforces_cooldown(
    db_session: AsyncSession,
    user_factory: Callable[..., Awaitable[User]],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    start = datetime(2026, 7, 23, 12, 0, 0, tzinfo=UTC)
    clock = _install_clock(monkeypatch, start)
    user = await user_factory()
    email, user_id = user.email, user.id
    service = LockoutService(db_session)

    assert await service.claim_owner_alert(email, user_id) is True
    rows = await _stored_attempts(db_session, email)
    assert [(row.ip_address, row.user_id) for row in rows] == [(_ALERT_MARKER, user_id)]

    clock.advance(hours=23, minutes=59, seconds=59)
    assert await service.claim_owner_alert(email, user_id) is False
    assert len(await _stored_attempts(db_session, email)) == 1

    clock.advance(seconds=1)
    assert await service.claim_owner_alert(email, user_id) is True
    assert len(await _stored_attempts(db_session, email)) == 2

    db_session.add_all(
        [
            FailedLoginAttempt(
                email=email,
                user_id=user_id,
                ip_address=_ALERT_MARKER,
                attempted_at=clock.current - timedelta(hours=50),
            ),
            FailedLoginAttempt(
                email=email,
                user_id=user_id,
                ip_address=_SOURCE_ONE,
                attempted_at=clock.current,
            ),
        ]
    )
    await db_session.commit()

    lookup_spy = AsyncMock(wraps=service.repo.get_failed_attempts)
    monkeypatch.setattr(service.repo, "get_failed_attempts", lookup_spy)

    assert await service.claim_owner_alert(email, user_id) is False
    lookup_spy.assert_awaited_once_with(email, 1, source=_ALERT_MARKER)
    assert [row.ip_address for row in await _stored_attempts(db_session, email)].count(
        _ALERT_MARKER
    ) == 3

    lookup_spy.reset_mock()
    clock.advance(hours=24)
    assert await service.claim_owner_alert(email, user_id) is True
    lookup_spy.assert_awaited_once_with(email, 1, source=_ALERT_MARKER)
    after_claim = [row.ip_address for row in await _stored_attempts(db_session, email)]
    assert after_claim.count(_ALERT_MARKER) == 4
    assert after_claim.count(_SOURCE_ONE) == 1

    await service.release_owner_alert(email)
    after_release = [
        row.ip_address for row in await _stored_attempts(db_session, email)
    ]
    assert after_release == [_SOURCE_ONE]
    assert await service.claim_owner_alert(email, user_id) is True


@pytest.mark.parametrize(
    ("locale", "seconds", "expected"),
    [
        ("en", -5, "1 second"),
        ("en", 0, "1 second"),
        ("en", 1, "1 second"),
        ("en", 2, "2 seconds"),
        ("en", 59, "59 seconds"),
        ("en", 60, "1 minute"),
        ("en", 61, "2 minutes"),
        ("en", 3599, "60 minutes"),
        ("en", 3600, "1 hour"),
        ("en", 3601, "2 hours"),
        ("de", 1, "1 second"),
        ("de", 2, "2 seconds"),
        ("ru", -5, "1 секунду"),
        ("ru", 0, "1 секунду"),
        ("ru", 1, "1 секунду"),
        ("ru", 2, "2 секунды"),
        ("ru", 4, "4 секунды"),
        ("ru", 5, "5 секунд"),
        ("ru", 11, "11 секунд"),
        ("ru", 12, "12 секунд"),
        ("ru", 14, "14 секунд"),
        ("ru", 21, "21 секунду"),
        ("ru", 22, "22 секунды"),
        ("ru", 25, "25 секунд"),
        ("ru", 59, "59 секунд"),
        ("ru", 60, "1 минуту"),
        ("ru", 61, "2 минуты"),
        ("ru", 11 * 60, "11 минут"),
        ("ru", 21 * 60, "21 минуту"),
        ("ru", 22 * 60, "22 минуты"),
        ("ru", 25 * 60, "25 минут"),
        ("ru", 3599, "60 минут"),
        ("ru", 3600, "1 час"),
        ("ru", 3601, "2 часа"),
        ("ru", 101 * 3600, "101 час"),
        ("ru", 102 * 3600, "102 часа"),
        ("ru", 105 * 3600, "105 часов"),
        ("ru", 111 * 3600, "111 часов"),
        ("ru", 311 * 3600, "311 часов"),
        ("ru", 1011 * 3600, "1011 часов"),
        ("ru", 1012 * 3600, "1012 часов"),
        ("ru", 1014 * 3600, "1014 часов"),
    ],
)
def test_format_duration_applies_locale_plural_and_rounding_rules(
    locale: str,
    seconds: int,
    expected: str,
) -> None:
    assert LockoutService(AsyncMock()).format_duration(locale, seconds) == expected


@pytest.mark.parametrize(
    ("client_ip", "expected"),
    [
        (None, "unknown"),
        ("", "unknown"),
        ("   ", "unknown"),
        ("not-an-address", "unknown"),
        ("testclient", "unknown"),
        ("адрес", "unknown"),
        ("192.0.2.1", "192.0.2.1"),
        (" 192.0.2.1 ", "192.0.2.1"),
        ("::ffff:192.0.2.1", "192.0.2.1"),
        ("2001:db8:1:2::", "2001:db8:1:2::/64"),
        ("2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"),
        ("2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"),
        ("fe80::1%eth0", "fe80::/64"),
    ],
)
def test_lockout_source_normalizes_addresses_and_groups_ipv6_subnets(
    client_ip: str | None,
    expected: str,
) -> None:
    assert lockout_source(client_ip) == expected
