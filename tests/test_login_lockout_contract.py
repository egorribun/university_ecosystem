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
from fastapi import BackgroundTasks, HTTPException, Request, status
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from app.auth.security import get_password_hash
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


async def test_failures_older_than_the_history_window_are_forgotten(
    db_session, lockout_clock
):
    email = _email()
    expired = lockout_clock.current - timedelta(hours=25)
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


async def test_owner_is_told_about_one_locked_address_and_one_account_delay(
    db_session, lockout_clock, monkeypatch
):
    monkeypatch.setattr(auth_models, "datetime", lockout_clock)
    email = _email()
    service = LockoutService(db_session)

    async def fail(source: str, times: int = 1) -> list[bool]:
        return [
            (await service.register_failed_attempt(email, None, source)).alert_owner
            for _ in range(times)
        ]

    first, second, third, fourth, fifth = _sources(5)
    # One guessing address alerts on every new lock, as before.
    assert await fail(first, 5) == [False, False, False, False, True]
    lockout_clock.advance(31)
    assert await fail(first) == [True]
    # Further locked addresses do not add e-mails.
    assert await fail(second, 5) == [False] * 5
    assert await fail(third, 5) == [False] * 5
    # The account-wide delay is reported once, when it starts.
    assert await fail(fourth, 5) == [False, False, False, False, True]
    lockout_clock.advance(11)
    assert await fail(fifth, 5) == [False] * 5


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


async def _validate(session, client_ip: str, email: str, password: str):
    request = Request(
        {
            "type": "http",
            "headers": [(b"accept-language", b"en")],
            "query_string": b"",
            "path": "/auth/login",
            "method": "POST",
        }
    )
    return await _validator(session, client_ip).validate_credentials(
        email, password, request, "en", BackgroundTasks()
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

    async def gated_verify(password: str, _encoded: str) -> tuple[bool, None]:
        nonlocal entered
        entered += 1
        if entered == 3:
            all_passed_lockout_read.set()
        await asyncio.wait_for(all_passed_lockout_read.wait(), _GATE_TIMEOUT_SECONDS)
        if password != correct:
            return False, None
        await asyncio.wait_for(failures_recorded.wait(), _GATE_TIMEOUT_SECONDS)
        return True, None

    async def counting_register(self, *args):
        nonlocal recorded
        try:
            return await real_register(self, *args)
        finally:
            recorded += 1
            if recorded == 2:
                failures_recorded.set()

    monkeypatch.setattr(
        credential_validator, "verify_and_update_password", gated_verify
    )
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
    assert len(await _stored_sources(db_session, email)) == 22


async def test_unreadable_lockout_history_stops_login_before_the_password_check(
    db_session, user_factory, lockout_clock, monkeypatch
):
    user = await user_factory()
    verify = AsyncMock(return_value=(True, None))
    monkeypatch.setattr(credential_validator, "verify_and_update_password", verify)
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
