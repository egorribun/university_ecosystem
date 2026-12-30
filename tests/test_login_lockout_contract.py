"""Public login contract of the (email, client source) lockout (ADR-063)."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import httpx
import pytest
from argon2 import PasswordHasher
from fastapi import HTTPException, Request, status
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from app.auth.security import argon2_hasher, get_password_hash
from app.core import database
from app.core.config import settings
from app.core.localization import translate
from app.models import FailedLoginAttempt
from app.models import auth as auth_models
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.services.auth import credential_validator, lockout
from app.services.auth.credential_validator import CredentialValidator
from app.services.auth.lockout import LockoutService, lockout_source
from app.services.privacy_cleanup import _cleanup_failed_logins
from tests.fixtures.infrastructure.infrastructure import _configure_csrf_client
from tests.helpers.synthetic_credentials import make_test_password

pytestmark = pytest.mark.asyncio(loop_scope="session")

PAIR_DEFAULT = "5:30,8:300,10:3600"
ACCOUNT_DEFAULT = "20:10,40:30,80:60"
# The peer address of the shared ``async_client`` transport.
CLIENT_IP = "127.0.0.1"
OWNER_IP = "203.0.113.10"
ATTACKER_IP = "198.51.100.20"
_GATE_TIMEOUT_SECONDS = 10


@pytest.fixture
def lockout_clock(monkeypatch):
    class Clock(datetime):
        current = datetime.now(UTC).replace(microsecond=0)

        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return cls.current.replace(tzinfo=None)
            return cls.current.astimezone(tz)

        @classmethod
        def advance(cls, seconds: int) -> None:
            cls.current += timedelta(seconds=seconds)

    monkeypatch.setattr(settings, "auth_lockout_thresholds", PAIR_DEFAULT)
    monkeypatch.setattr(settings, "auth_lockout_account_thresholds", ACCOUNT_DEFAULT)
    monkeypatch.setattr(settings, "auth_lockout_history_minutes", 1_440)
    monkeypatch.setattr(lockout, "datetime", Clock)
    monkeypatch.setattr(credential_validator, "datetime", Clock)
    return Clock


@asynccontextmanager
async def _client_from(app, ip: str):
    """An API client whose socket peer is ``ip``."""
    transport = httpx.ASGITransport(app=app, client=(ip, 40_000))
    async with httpx.AsyncClient(
        transport=transport, base_url="http://testserver/api/v1"
    ) as client:
        await _configure_csrf_client(client, "/auth/csrf-cookie")
        yield client


def _email(prefix: str = "unknown") -> str:
    return f"{prefix}-{uuid4().hex}@example.com"


def _sources(count: int) -> list[str]:
    return [f"192.0.2.{index}" for index in range(1, count + 1)]


async def _seed(db_session, email, ip, attempted_at, *, count=1, user_id=None):
    db_session.add_all(
        [
            FailedLoginAttempt(
                email=email,
                user_id=user_id,
                ip_address=ip,
                attempted_at=attempted_at,
            )
            for _ in range(count)
        ]
    )
    await db_session.commit()


async def _lock_of(db_session, email, ip):
    """Read the active deadline and end the read's transaction."""
    lock_until = await LockoutService(db_session).get_active_lockout(email, ip)
    await db_session.commit()
    return lock_until


async def _stored_sources(db_session, email) -> list[str]:
    rows = await db_session.scalars(
        select(FailedLoginAttempt.ip_address).where(FailedLoginAttempt.email == email)
    )
    sources = sorted(rows.all())
    await db_session.commit()
    return sources


async def _login(client, endpoint, email, password, locale="en", headers=None):
    request_headers = {"Accept-Language": locale, **(headers or {})}
    if endpoint == "/auth/login":
        return await client.post(
            endpoint,
            data={"username": email, "password": password},
            headers=request_headers,
        )
    return await client.post(
        endpoint,
        json={"email": email, "password": password},
        headers=request_headers,
    )


def _assert_same_public_lockout(known, unknown, locale):
    assert known.status_code == unknown.status_code == status.HTTP_423_LOCKED
    assert known.headers["content-type"] == unknown.headers["content-type"]
    assert known.headers["content-type"].startswith("application/problem+json")
    assert known.headers["retry-after"] == unknown.headers["retry-after"]

    known_body, unknown_body = known.json(), unknown.json()
    # Trace IDs are request-specific, not authentication information.
    assert "trace_id" in known_body and "trace_id" in unknown_body
    known_body.pop("trace_id")
    unknown_body.pop("trace_id")
    assert known_body == unknown_body
    assert known_body["detail"] == translate(
        "errors.auth.account_locked", locale=locale
    )


async def test_default_rules_keep_the_pair_lock_and_add_a_short_account_delay():
    fields = type(settings).model_fields
    assert fields["auth_lockout_thresholds"].default == PAIR_DEFAULT
    assert fields["auth_lockout_account_thresholds"].default == ACCOUNT_DEFAULT


@pytest.mark.parametrize(
    ("offsets", "duration"),
    [
        ((0, 1, 2, 3, 4), 30),
        ((0, 1, 2, 3, 4, 31, 32, 33), 300),
        ((0, 1, 2, 3, 4, 31, 32, 33, 301, 302), 3_600),
    ],
)
async def test_default_threshold_windows_expire_from_newest_attempt(
    db_session, lockout_clock, offsets, duration
):
    email = _email()
    newest = lockout_clock.current - timedelta(seconds=duration - 1)
    oldest = newest - timedelta(seconds=offsets[-1])
    for offset in offsets:
        attempted_at = oldest + timedelta(seconds=offset)
        await _seed(db_session, email, ATTACKER_IP, attempted_at)

    assert await _lock_of(db_session, email, ATTACKER_IP) == newest + timedelta(
        seconds=duration
    )
    assert await _lock_of(db_session, email, OWNER_IP) is None
    lockout_clock.advance(1)
    assert await _lock_of(db_session, email, ATTACKER_IP) is None


async def test_owner_signs_in_while_the_attackers_address_is_locked(
    app, prepare_database, user_factory, db_session, lockout_clock, monkeypatch
):
    password = make_test_password()
    wrong = make_test_password(excluding=(password,))
    user = await user_factory(hashed_password=await get_password_hash(password))

    with monkeypatch.context() as attempt_clock:
        attempt_clock.setattr(auth_models, "datetime", lockout_clock)
        async with _client_from(app, ATTACKER_IP) as attacker:
            answers = [
                (await _login(attacker, "/auth/login", user.email, wrong)).status_code
                for _ in range(5)
            ]
        assert answers == [401, 401, 401, 401, 423]
        async with _client_from(app, OWNER_IP) as owner:
            for _ in range(3):
                mistype = await _login(owner, "/auth/login", user.email, wrong)
                assert mistype.status_code == status.HTTP_401_UNAUTHORIZED

    async with _client_from(app, OWNER_IP) as owner:
        success = await _login(owner, "/auth/login", user.email, password)
    assert success.status_code == status.HTTP_200_OK

    # The success forgave the owner's own mistakes and nothing else.
    assert await _stored_sources(db_session, user.email) == [ATTACKER_IP] * 5
    async with _client_from(app, ATTACKER_IP) as attacker:
        still_locked = await _login(attacker, "/auth/login", user.email, password)
    assert still_locked.status_code == status.HTTP_423_LOCKED


@pytest.mark.parametrize("endpoint", ["/auth/login", "/auth/login/json"])
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_locked_address_is_rejected_with_a_valid_password_until_expiry(
    async_client, user_factory, db_session, lockout_clock, endpoint, locale
):
    password = make_test_password()
    user = await user_factory(hashed_password=await get_password_hash(password))
    unknown_email = _email()
    oldest = lockout_clock.current - timedelta(minutes=10)
    # The offsets respect the shorter 5- and 8-attempt lockout windows.
    offsets = (0, 1, 2, 3, 4, 31, 32, 33, 301, 302)
    for offset in offsets:
        attempted_at = oldest + timedelta(seconds=offset)
        await _seed(db_session, user.email, CLIENT_IP, attempted_at, user_id=user.id)
        await _seed(db_session, unknown_email, CLIENT_IP, attempted_at)

    expected_expiry = oldest + timedelta(seconds=offsets[-1]) + timedelta(hours=1)
    assert await _lock_of(db_session, user.email, CLIENT_IP) == expected_expiry
    assert await _lock_of(db_session, unknown_email, CLIENT_IP) == expected_expiry

    known = await _login(async_client, endpoint, user.email, password, locale)
    unknown = await _login(async_client, endpoint, unknown_email, password, locale)
    _assert_same_public_lockout(known, unknown, locale)
    assert int(known.headers["retry-after"]) == 3_302
    assert await _stored_sources(db_session, user.email) == [CLIENT_IP] * 10

    lockout_clock.current = expected_expiry + timedelta(seconds=1)
    unlocked = await _login(async_client, endpoint, user.email, password, locale)
    assert unlocked.status_code == status.HTTP_200_OK
    assert await _stored_sources(db_session, user.email) == []


@pytest.mark.parametrize("endpoint", ["/auth/login", "/auth/login/json"])
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_new_lockout_has_same_public_response_for_known_and_unknown_email(
    async_client, user_factory, db_session, lockout_clock, monkeypatch, endpoint, locale
):
    password = make_test_password()
    incorrect = make_test_password(excluding=(password,))
    user = await user_factory(hashed_password=await get_password_hash(password))
    unknown_email = _email()
    oldest = lockout_clock.current - timedelta(seconds=1)
    await _seed(db_session, user.email, CLIENT_IP, oldest, count=4, user_id=user.id)
    await _seed(db_session, unknown_email, CLIENT_IP, oldest, count=4)

    with monkeypatch.context() as attempt_clock:
        attempt_clock.setattr(auth_models, "datetime", lockout_clock)
        known = await _login(async_client, endpoint, user.email, incorrect, locale)
        unknown = await _login(async_client, endpoint, unknown_email, incorrect, locale)
    _assert_same_public_lockout(known, unknown, locale)
    assert int(known.headers["retry-after"]) == 30


@pytest.mark.parametrize("endpoint", ["/auth/login", "/auth/login/json"])
@pytest.mark.parametrize(("locale", "account_locale"), [("en", "ru"), ("ru", "en")])
async def test_the_answer_never_shows_the_language_of_an_existing_account(
    async_client, user_factory, endpoint, locale, account_locale
):
    password = make_test_password()
    incorrect = make_test_password(excluding=(password,))
    user = await user_factory(
        hashed_password=await get_password_hash(password),
        notification_language=account_locale,
    )
    unknown_email = _email()

    statuses = []
    for _ in range(5):
        known = await _login(async_client, endpoint, user.email, incorrect, locale)
        unknown = await _login(async_client, endpoint, unknown_email, incorrect, locale)
        assert known.status_code == unknown.status_code
        assert known.json()["detail"] == unknown.json()["detail"]
        statuses.append(known.status_code)

    # The refusals and the lock that the fifth one starts were both compared.
    assert statuses == [401, 401, 401, 401, 423]


async def test_distributed_guessing_delays_known_and_unknown_emails_alike(
    app, prepare_database, user_factory, db_session, lockout_clock, monkeypatch
):
    password = make_test_password()
    wrong = make_test_password(excluding=(password,))
    user = await user_factory(hashed_password=await get_password_hash(password))
    unknown_email = _email()

    with monkeypatch.context() as attempt_clock:
        attempt_clock.setattr(auth_models, "datetime", lockout_clock)
        for source in _sources(4):
            async with _client_from(app, source) as attacker:
                for email in (user.email, unknown_email):
                    for _ in range(5):
                        await _login(attacker, "/auth/login", email, wrong)

    # An address that never failed waits too, for ten seconds, not for hours.
    async with _client_from(app, OWNER_IP) as owner:
        known = await _login(owner, "/auth/login", user.email, password)
        unknown = await _login(owner, "/auth/login", unknown_email, password)
        _assert_same_public_lockout(known, unknown, "en")
        assert known.headers["retry-after"] == "10"

        lockout_clock.advance(10)
        success = await _login(owner, "/auth/login", user.email, password)
    assert success.status_code == status.HTTP_200_OK
    # The other sources' failures stay counted after the owner's success.
    assert len(await _stored_sources(db_session, user.email)) == 20


@pytest.mark.parametrize(("source_count", "delay"), [(4, 10), (8, 30), (16, 60)])
async def test_account_delay_grows_with_the_number_of_guessing_sources(
    db_session, lockout_clock, source_count, delay
):
    email = _email()
    for source in _sources(source_count):
        await _seed(db_session, email, source, lockout_clock.current, count=5)

    assert await _lock_of(db_session, email, OWNER_IP) == (
        lockout_clock.current + timedelta(seconds=delay)
    )
    lockout_clock.advance(delay)
    assert await _lock_of(db_session, email, OWNER_IP) is None


async def test_account_delay_starts_exactly_at_its_threshold(db_session, lockout_clock):
    email = _email()
    for source in _sources(3):
        await _seed(db_session, email, source, lockout_clock.current, count=5)
    await _seed(db_session, email, ATTACKER_IP, lockout_clock.current, count=4)

    assert await _lock_of(db_session, email, OWNER_IP) is None
    await _seed(db_session, email, ATTACKER_IP, lockout_clock.current)
    assert await _lock_of(db_session, email, OWNER_IP) is not None


@pytest.mark.parametrize(
    ("pair_rules", "account_rules", "failures", "delay"),
    [
        ("10:60", "4:600", {ATTACKER_IP: 5}, None),
        ("10:60", "4:600", {ATTACKER_IP: 5, "192.0.2.1": 1}, 600),
        ("2:60", "10:600", {ATTACKER_IP: 9, "192.0.2.1": 1}, None),
        ("10:60", "1:60,2:600", {ATTACKER_IP: 5}, 60),
        ("", "4:600", {ATTACKER_IP: 2, "192.0.2.1": 2}, 600),
    ],
    ids=[
        "below-the-first-account-threshold",
        "a-second-source-reaches-it",
        "no-more-than-locks-the-source",
        "a-first-threshold-of-one",
        "account-rules-without-pair-rules",
    ],
)
async def test_each_source_adds_a_capped_share_to_the_account_delay(
    db_session, lockout_clock, monkeypatch, pair_rules, account_rules, failures, delay
):
    monkeypatch.setattr(settings, "auth_lockout_thresholds", pair_rules)
    monkeypatch.setattr(settings, "auth_lockout_account_thresholds", account_rules)
    email = _email()
    for source, count in failures.items():
        await _seed(db_session, email, source, lockout_clock.current, count=count)

    expected = delay and lockout_clock.current + timedelta(seconds=delay)
    assert await _lock_of(db_session, email, OWNER_IP) == expected


@pytest.mark.parametrize("pair_rules", [PAIR_DEFAULT, "200:30", ""])
async def test_one_address_alone_never_delays_the_account(
    db_session, lockout_clock, monkeypatch, pair_rules
):
    monkeypatch.setattr(settings, "auth_lockout_thresholds", pair_rules)
    email = _email()
    await _seed(db_session, email, ATTACKER_IP, lockout_clock.current, count=100)

    assert await _lock_of(db_session, email, OWNER_IP) is None


async def test_empty_account_rules_disable_only_the_account_delay(
    db_session, lockout_clock, monkeypatch
):
    monkeypatch.setattr(settings, "auth_lockout_account_thresholds", "")
    email = _email()
    for source in _sources(16):
        await _seed(db_session, email, source, lockout_clock.current, count=5)

    assert await _lock_of(db_session, email, OWNER_IP) is None
    assert await _lock_of(db_session, email, "192.0.2.1") is not None


@pytest.mark.parametrize(
    ("history_minutes", "age"),
    [(1_440, timedelta(hours=25)), (1, timedelta(minutes=2))],
)
async def test_failures_older_than_the_history_window_are_forgotten(
    db_session, lockout_clock, monkeypatch, history_minutes, age
):
    monkeypatch.setattr(settings, "auth_lockout_history_minutes", history_minutes)
    email = _email()
    expired = lockout_clock.current - age
    for source in _sources(16):
        await _seed(db_session, email, source, expired, count=5)

    assert await _lock_of(db_session, email, "192.0.2.1") is None
    assert await _stored_sources(db_session, email) == []


@pytest.mark.parametrize(
    ("client_ip", "source"),
    [
        ("203.0.113.7", "203.0.113.7"),
        (" 203.0.113.7 ", "203.0.113.7"),
        ("::ffff:203.0.113.7", "203.0.113.7"),
        ("2001:db8:1:2:aaaa::1", "2001:db8:1:2::/64"),
        ("2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"),
        ("2001:db8:1:3::1", "2001:db8:1:3::/64"),
        ("fe80::1%eth0", "fe80::/64"),
        (None, "unknown"),
        ("", "unknown"),
        ("unknown", "unknown"),
        ("testclient", "unknown"),
    ],
)
async def test_client_addresses_are_grouped_into_lockout_sources(client_ip, source):
    assert lockout_source(client_ip) == source


@pytest.mark.parametrize(
    ("failing", "locked", "free"),
    [
        (
            ("2001:db8:1:2::1", "2001:db8:1:2::2"),
            "2001:db8:1:2:abcd::9",
            "2001:db8:1:3::1",
        ),
        ((None, "testclient"), "", "203.0.113.7"),
    ],
)
async def test_addresses_of_one_source_share_its_lock(
    db_session, lockout_clock, monkeypatch, failing, locked, free
):
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    email = _email()
    service = LockoutService(db_session)
    for attempt in range(5):
        await service.register_failed_attempt(email, None, failing[attempt % 2])

    assert await _lock_of(db_session, email, locked) is not None
    assert await _lock_of(db_session, email, free) is None


async def test_peer_without_an_ip_address_is_still_locked_out(
    app, prepare_database, lockout_clock, monkeypatch
):
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    email = _email()
    wrong = make_test_password()
    async with _client_from(app, "testclient") as client:
        answers = [
            (await _login(client, "/auth/login", email, wrong)).status_code
            for _ in range(5)
        ]

    assert answers == [401, 401, 401, 401, 423]


async def test_forwarded_header_of_an_untrusted_peer_does_not_change_the_source(
    app, prepare_database, db_session, lockout_clock, monkeypatch
):
    monkeypatch.setattr(settings, "trusted_proxies_list", [])
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    email = _email()
    wrong = make_test_password()
    async with _client_from(app, ATTACKER_IP) as client:
        answers = [
            (
                await _login(
                    client,
                    "/auth/login",
                    email,
                    wrong,
                    headers={"X-Forwarded-For": spoofed},
                )
            ).status_code
            for spoofed in _sources(5)
        ]

    assert answers == [401, 401, 401, 401, 423]
    assert await _stored_sources(db_session, email) == [ATTACKER_IP] * 5


async def test_address_behind_a_trusted_proxy_is_the_source(
    app, prepare_database, db_session, lockout_clock, monkeypatch
):
    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.0/8"])
    email = _email()
    async with _client_from(app, "10.0.0.5") as client:
        answer = await _login(
            client,
            "/auth/login",
            email,
            make_test_password(),
            headers={"X-Forwarded-For": ATTACKER_IP},
        )

    assert answer.status_code == status.HTTP_401_UNAUTHORIZED
    assert await _stored_sources(db_session, email) == [ATTACKER_IP]


async def test_a_counted_failure_is_stored_for_its_account_and_source(
    db_session, user_factory, lockout_clock, monkeypatch
):
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    monkeypatch.setattr(settings, "auth_lockout_thresholds", "1:30")
    user = await user_factory()
    for age in (timedelta(hours=25), timedelta(seconds=31)):
        await _seed(
            db_session,
            user.email,
            ATTACKER_IP,
            lockout_clock.current - age,
            user_id=user.id,
        )

    outcome = await LockoutService(db_session).register_failed_attempt(
        user.email, user.id, ATTACKER_IP
    )

    # The count stops at what locks the source; the expired row is gone.
    assert outcome == (lockout_clock.current + timedelta(seconds=30), True, 1)
    rows = await db_session.execute(
        select(FailedLoginAttempt.user_id, FailedLoginAttempt.ip_address).where(
            FailedLoginAttempt.email == user.email
        )
    )
    assert rows.all() == [(user.id, ATTACKER_IP), (user.id, ATTACKER_IP)]
    await db_session.commit()


async def test_one_address_can_send_the_owner_one_email_a_day(
    db_session, user_factory, lockout_clock, monkeypatch
):
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    user = await user_factory()
    service = LockoutService(db_session)
    started = lockout_clock.current
    guesses = emails = 0

    # Guess as fast as the source lock allows for a whole day.
    while lockout_clock.current - started < timedelta(hours=24):
        deadline = await _lock_of(db_session, user.email, ATTACKER_IP)
        if deadline:
            lockout_clock.current = deadline
            continue
        _, triggered, _ = await service.register_failed_attempt(
            user.email, user.id, ATTACKER_IP
        )
        guesses += 1
        if triggered and await service.claim_owner_alert(user.email, user.id):
            emails += 1
        lockout_clock.advance(1)

    assert (guesses, emails) == (33, 1)


async def test_the_email_cooldown_is_shared_by_all_addresses_and_instances(
    db_session, user_factory, lockout_clock, monkeypatch
):
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    user = await user_factory()
    other = await user_factory()

    async with database.async_session() as second_instance:
        first = LockoutService(db_session)
        second = LockoutService(second_instance)

        assert await first.claim_owner_alert(user.email, user.id) is True
        marker = await db_session.scalars(
            select(FailedLoginAttempt.user_id).where(
                FailedLoginAttempt.ip_address == lockout.OWNER_ALERT_MARKER,
                FailedLoginAttempt.email == user.email,
            )
        )
        assert marker.all() == [user.id]
        await db_session.commit()
        assert await second.claim_owner_alert(user.email, user.id) is False
        # Another account's first notice is not held back.
        assert await second.claim_owner_alert(other.email, other.id) is True

        # A successful login from any address does not restart the period.
        await first.clear_failed_attempts(user.email, ATTACKER_IP)
        lockout_clock.advance(24 * 3600 - 1)
        assert await second.claim_owner_alert(user.email, user.id) is False
        lockout_clock.advance(1)
        assert await second.claim_owner_alert(user.email, user.id) is True

        # A released claim lets the next lock send the notice.
        await second.release_owner_alert(user.email)
        assert await first.claim_owner_alert(user.email, user.id) is True


async def test_the_email_marker_is_not_a_failure(
    db_session, user_factory, lockout_clock
):
    user = await user_factory()
    for source in _sources(3):
        await _seed(db_session, user.email, source, lockout_clock.current, count=5)
    await _seed(db_session, user.email, ATTACKER_IP, lockout_clock.current, count=4)

    assert await LockoutService(db_session).claim_owner_alert(user.email, user.id)
    # Nineteen failures: a counted marker would start the delay at twenty.
    assert await _lock_of(db_session, user.email, OWNER_IP) is None


def _validator(session, client_ip: str) -> CredentialValidator:
    users = UserRepository(session)
    session_manager = MagicMock()
    session_manager.extract_client_info.return_value = (client_ip, "pytest")
    return CredentialValidator(
        uow_from_session(session),
        users,
        SimpleNamespace(get_auth_user_by_email=users.get_auth_by_email),
        LockoutService(session),
        MagicMock(),
        session_manager,
    )


def _request() -> Request:
    return Request(
        {
            "type": "http",
            "headers": [(b"accept-language", b"en")],
            "query_string": b"",
            "path": "/auth/login",
            "method": "POST",
        }
    )


async def _validate(session, client_ip: str, email: str, password: str):
    return await _validator(session, client_ip).validate_credentials(
        email, password, _request(), "en"
    )


async def test_parallel_guesses_from_many_addresses_reveal_one_answer_per_delay(
    db_session, user_factory, lockout_clock, monkeypatch
):
    correct = make_test_password()
    wrong = [make_test_password(excluding=(correct,)) for _ in range(2)]
    user = await user_factory()
    email = user.email
    # The account delay has just elapsed, so all three pass the first check.
    earlier = lockout_clock.current - timedelta(seconds=11)
    for source in _sources(4):
        await _seed(db_session, email, source, earlier, count=5, user_id=user.id)

    entered = 0
    recorded = 0
    all_passed_lockout_read = asyncio.Event()
    failures_recorded = asyncio.Event()
    real_register = LockoutService.register_failed_attempt

    async def gated_verify(password: str, _encoded: str) -> bool:
        nonlocal entered
        entered += 1
        if entered == 3:
            all_passed_lockout_read.set()
        await asyncio.wait_for(all_passed_lockout_read.wait(), _GATE_TIMEOUT_SECONDS)
        if password != correct:
            return False
        await asyncio.wait_for(failures_recorded.wait(), _GATE_TIMEOUT_SECONDS)
        return True

    async def counting_register(self, *args):
        nonlocal recorded
        try:
            return await real_register(self, *args)
        finally:
            recorded += 1
            if recorded == 2:
                failures_recorded.set()

    monkeypatch.setattr(credential_validator, "verify_password", gated_verify)
    monkeypatch.setattr(LockoutService, "register_failed_attempt", counting_register)

    with patch("app.tasks.email.send_lockout_alert.kick", new=AsyncMock()):
        async with (
            database.async_session() as first,
            database.async_session() as second,
            database.async_session() as third,
        ):
            outcomes = await asyncio.gather(
                _validate(first, "203.0.113.1", email, wrong[0]),
                _validate(second, "203.0.113.2", email, wrong[1]),
                _validate(third, "203.0.113.3", email, correct),
                return_exceptions=True,
            )

    assert all(isinstance(outcome, HTTPException) for outcome in outcomes), outcomes
    assert [outcome.status_code for outcome in outcomes] == [423, 423, 423]
    # The first failure started the delay; the second added nothing.
    assert len(await _stored_sources(db_session, email)) == 21


_STEP_SECONDS = 2


async def _released_in_order(
    db_session, user, lockout_clock, monkeypatch, scenario, plan
):
    """Let guesses that all passed the first lockout read finish one at a time.

    ``plan`` says, in order of completion, which guess carries the correct
    password. Returns each guess's public answer and the traces it left.
    """
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    correct = make_test_password()
    passwords: list[str] = []
    for is_correct in plan:
        passwords.append(
            correct
            if is_correct
            else make_test_password(excluding=(correct, *passwords))
        )
    now = lockout_clock.current
    if scenario == "source_lock":
        # Four failures of one address: the next one locks it for 30 seconds.
        addresses = [ATTACKER_IP] * len(plan)
        await _seed(db_session, user.email, ATTACKER_IP, now, count=4, user_id=user.id)
    else:
        # Twenty failures of four addresses whose ten-second delay has passed.
        addresses = [f"203.0.113.{index}" for index in range(1, len(plan) + 1)]
        earlier = now - timedelta(seconds=11)
        for source in _sources(4):
            await _seed(
                db_session, user.email, source, earlier, count=5, user_id=user.id
            )

    entered = 0
    all_entered = asyncio.Event()
    turns = {password: asyncio.Event() for password in passwords}

    async def gated_verify(password: str, _encoded: str) -> bool:
        nonlocal entered
        entered += 1
        if entered == len(plan):
            all_entered.set()
        await asyncio.wait_for(turns[password].wait(), _GATE_TIMEOUT_SECONDS)
        return password == correct

    monkeypatch.setattr(credential_validator, "verify_password", gated_verify)
    counted = MagicMock()
    monkeypatch.setattr(credential_validator.metrics, "record_login_failure", counted)

    async def guess(address: str, password: str):
        audit = MagicMock()
        async with database.async_session() as session:
            validator = _validator(session, address)
            validator.audit = audit
            try:
                await validator.validate_credentials(
                    user.email, password, _request(), "en"
                )
                answer = ("signed in", None, None, False)
            except HTTPException as error:
                # An open transaction would still hold the per-email lock.
                answer = (
                    error.status_code,
                    error.detail,
                    error.headers,
                    session.in_transaction(),
                )
            await session.commit()
        audited = [
            (call.args[0], call.kwargs.get("reason"))
            for call in audit.log.call_args_list
        ]
        return answer, audited

    answers = []
    with patch("app.tasks.email.send_lockout_alert.kick", new=AsyncMock()) as mail:
        tasks = [
            asyncio.create_task(guess(address, password))
            for address, password in zip(addresses, passwords, strict=True)
        ]
        await asyncio.wait_for(all_entered.wait(), _GATE_TIMEOUT_SECONDS)
        for task, password in zip(tasks, passwords, strict=True):
            turns[password].set()
            answer, audited = await task
            metric = [call.kwargs["reason"] for call in counted.call_args_list]
            counted.reset_mock()
            answers.append((answer, audited, metric, mail.await_count))
            mail.reset_mock()
            lockout_clock.advance(_STEP_SECONDS)
    return answers, await _stored_sources(db_session, user.email)


@pytest.mark.parametrize(
    "correct_at", [1, 2, 3, None], ids=["first", "middle", "last", "none"]
)
@pytest.mark.parametrize(
    ("scenario", "duration", "stored"),
    [("source_lock", 30, 5), ("account_delay", 10, 21)],
)
async def test_a_correct_password_cannot_be_told_from_a_wrong_one_under_a_lock(
    db_session,
    user_factory,
    lockout_clock,
    monkeypatch,
    scenario,
    duration,
    stored,
    correct_at,
):
    # The first guess to finish is wrong and starts the lock; three follow it.
    plan = [position == correct_at for position in range(4)]

    answers, sources = await _released_in_order(
        db_session, await user_factory(), lockout_clock, monkeypatch, scenario, plan
    )

    detail = translate("errors.auth.account_locked", locale="en")
    for position, (answer, audited, metric, mails) in enumerate(answers):
        retry_after = str(duration - _STEP_SECONDS * position)
        assert answer == (423, detail, {"Retry-After": retry_after}, False), position
        if position:
            assert audited == [("auth.login.failure", "locked")], position
            assert (metric, mails) == (["locked"], 0), position
    assert len(sources) == stored


@pytest.mark.parametrize("scenario", ["source_lock", "account_delay"])
async def test_a_correct_password_that_finishes_before_any_lock_signs_in(
    db_session, user_factory, lockout_clock, monkeypatch, scenario
):
    answers, _ = await _released_in_order(
        db_session,
        await user_factory(),
        lockout_clock,
        monkeypatch,
        scenario,
        [True, False, False],
    )

    assert answers[0][0] == ("signed in", None, None, False)


@pytest.mark.parametrize("scenario", ["source_lock", "account_delay"])
async def test_a_burst_under_a_lock_adds_no_rows_and_does_not_extend_it(
    db_session, lockout_clock, monkeypatch, scenario
):
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    email = _email()
    now = lockout_clock.current
    if scenario == "source_lock":
        await _seed(db_session, email, ATTACKER_IP, now, count=5)
        addresses, duration = [ATTACKER_IP] * 50, 30
    else:
        for source in _sources(4):
            await _seed(db_session, email, source, now, count=5)
        addresses, duration = [f"198.51.100.{index}" for index in range(50)], 10
    service = LockoutService(db_session)
    stored = len(await _stored_sources(db_session, email))

    for window in range(3):
        deadline = await _lock_of(db_session, email, addresses[0])
        assert deadline == now + timedelta(seconds=duration)
        lockout_clock.advance(duration - 1)
        for address in addresses:
            lock_until, triggered, _ = await service.register_failed_attempt(
                email, None, address
            )
            assert (lock_until, triggered) == (deadline, False)
        assert len(await _stored_sources(db_session, email)) == stored + window

        # Once the lock ends, a whole burst records exactly one more failure.
        lockout_clock.advance(1)
        now = lockout_clock.current
        outcomes = [
            (await service.register_failed_attempt(email, None, address))[1]
            for address in addresses
        ]
        assert outcomes == [True] + [False] * 49
        assert len(await _stored_sources(db_session, email)) == stored + window + 1


async def test_cleanup_drops_unregistered_emails_once_the_lockout_window_passed(
    db_session, user_factory, lockout_clock, monkeypatch
):
    user = await user_factory()
    unknown, fresh, registered, ancient = (_email() for _ in range(4))
    now = datetime.now(UTC)
    await _seed(db_session, unknown, ATTACKER_IP, now - timedelta(hours=25))
    await _seed(db_session, fresh, ATTACKER_IP, now - timedelta(hours=23))
    await _seed(
        db_session, registered, ATTACKER_IP, now - timedelta(days=29), user_id=user.id
    )
    await _seed(
        db_session, ancient, ATTACKER_IP, now - timedelta(days=31), user_id=user.id
    )

    async def stored() -> list[bool]:
        return [
            bool(await _stored_sources(db_session, email))
            for email in (unknown, fresh, registered, ancient)
        ]

    # Without a lockout window only the general retention applies.
    monkeypatch.setattr(settings, "auth_lockout_history_minutes", 0)
    await _cleanup_failed_logins(db_session, 30)
    await db_session.commit()
    assert await stored() == [True, True, True, False]

    monkeypatch.setattr(settings, "auth_lockout_history_minutes", 1_440)
    await _cleanup_failed_logins(db_session, 30)
    await db_session.commit()
    assert await stored() == [False, True, True, False]


def _outdated_hash(password: str) -> str:
    """An Argon2id hash made with older parameters than the current ones."""
    return PasswordHasher(time_cost=1, memory_cost=8_192, parallelism=1).hash(password)


async def test_only_an_accepted_login_upgrades_an_outdated_hash(
    db_session, user_factory, lockout_clock, monkeypatch
):
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    password = make_test_password()
    old_hash = _outdated_hash(password)
    user = await user_factory(hashed_password=old_hash)
    real_verify = credential_validator.verify_password
    hashed = AsyncMock(wraps=credential_validator.get_password_hash)
    monkeypatch.setattr(credential_validator, "get_password_hash", hashed)

    async def locked_while_verifying(attempted: str, encoded: str) -> bool:
        # Failures of parallel guesses lock this source meanwhile.
        async with database.async_session() as other:
            await _seed(other, user.email, CLIENT_IP, lockout_clock.current, count=5)
        return await real_verify(attempted, encoded)

    async def stored_hash() -> str:
        await db_session.refresh(user)
        return user.hashed_password

    monkeypatch.setattr(credential_validator, "verify_password", locked_while_verifying)
    with pytest.raises(HTTPException) as rejected:
        async with database.async_session() as session:
            await _validate(session, CLIENT_IP, user.email, password)

    assert rejected.value.status_code == status.HTTP_423_LOCKED
    hashed.assert_not_awaited()
    assert await stored_hash() == old_hash
    assert await _stored_sources(db_session, user.email) == [CLIENT_IP] * 5

    monkeypatch.setattr(credential_validator, "verify_password", real_verify)
    lockout_clock.advance(30)
    async with database.async_session() as session:
        await _validate(session, CLIENT_IP, user.email, password)

    upgraded = await stored_hash()
    assert upgraded != old_hash
    assert not argon2_hasher.check_needs_rehash(upgraded)
    assert await real_verify(password, upgraded)
    assert await _stored_sources(db_session, user.email) == []


@pytest.mark.parametrize(
    "broker_error", [None, TimeoutError()], ids=["slow", "slow-then-down"]
)
async def test_a_slow_or_failing_broker_does_not_show_which_accounts_exist(
    db_session, user_factory, lockout_clock, monkeypatch, broker_error
):
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    password = make_test_password()
    wrong = make_test_password(excluding=(password,))
    user = await user_factory(
        hashed_password=await get_password_hash(password),
        email_verified_at=lockout_clock.current,
    )

    async def five_guesses(email: str) -> list[tuple[int, str, object]]:
        answers = []
        for _ in range(5):
            async with database.async_session() as session:
                with pytest.raises(HTTPException) as caught:
                    await _validate(session, ATTACKER_IP, email, wrong)
            error = caught.value
            answers.append((error.status_code, error.detail, error.headers))
        return answers

    async def take_five_seconds(*_args: object, **_kwargs: object) -> None:
        lockout_clock.advance(5)
        if broker_error is not None:
            raise broker_error

    broker = AsyncMock(side_effect=take_five_seconds)
    with patch("app.tasks.email.send_lockout_alert.kick", new=broker):
        known = await five_guesses(user.email)
        unknown = await five_guesses(_email())

    # Retry-After included: the time the e-mail takes is not subtracted from it.
    assert known == unknown
    assert [answer[0] for answer in known] == [401, 401, 401, 401, 423]
    assert known[-1][2] == {"Retry-After": "30"}
    broker.assert_awaited_once()
    # A notice that was not queued leaves no marker: the next lock sends it.
    marker = [] if broker_error else ["owner-alert"]
    assert await _stored_sources(db_session, user.email) == [ATTACKER_IP] * 5 + marker


async def test_unreadable_lockout_history_stops_login_before_the_password_check(
    db_session, user_factory, lockout_clock, monkeypatch
):
    user = await user_factory()
    verify = AsyncMock(return_value=True)
    monkeypatch.setattr(credential_validator, "verify_password", verify)
    outage = OperationalError("select", {}, ConnectionError("database unavailable"))
    monkeypatch.setattr(
        "app.repositories.auth_repository.AuthRepository.get_failed_attempts",
        AsyncMock(side_effect=outage),
    )

    with pytest.raises(OperationalError):
        await _validate(db_session, CLIENT_IP, user.email, make_test_password())

    verify.assert_not_awaited()


@pytest.mark.parametrize("value", ["", "2:1", "20:10,40:10,80:300", ["3:5", "4:6"]])
async def test_account_rules_accept_short_increasing_delays(value):
    configured = type(settings)(auth_lockout_account_thresholds=value)

    assert configured.auth_lockout_account_thresholds == value


@pytest.mark.parametrize(
    "value",
    [
        "20",
        "x:10",
        "20:x",
        "20:10:5",
        "1:10",
        "20:0",
        "20:301",
        "20:10,20:30",
        "40:10,20:30",
        "20:30,40:10",
    ],
)
async def test_account_rules_reject_malformed_or_long_delays(value):
    with pytest.raises(ValidationError, match="AUTH_LOCKOUT_ACCOUNT_THRESHOLDS"):
        type(settings)(auth_lockout_account_thresholds=value)
