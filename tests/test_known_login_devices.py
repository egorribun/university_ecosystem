"""A known device skips only the account-wide login delay (ADR-063)."""

from __future__ import annotations

import hashlib
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pyotp
import pytest
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy import select
from sqlalchemy.exc import OperationalError
from starlette.requests import Request
from starlette.responses import Response

from app.auth import mfa
from app.auth.security import get_password_hash
from app.core.config import settings
from app.core.database import async_session
from app.models import KnownLoginDevice, MfaTotpEnrollment, User
from app.models import auth as auth_models
from app.repositories.user_repository import UserRepository
from app.services.auth import credential_validator, known_devices, lockout
from app.services.privacy_cleanup import PrivacyCleanupConfig, cleanup_privacy_artifacts
from app.services.session_service import SessionService
from tests.helpers.log_events import captured_log_events
from tests.helpers.synthetic_credentials import make_test_password
from tests.test_login_lockout_contract import (
    ACCOUNT_DEFAULT,
    PAIR_DEFAULT,
    _client_from,
    _login,
    _seed,
    _sources,
)

pytestmark = pytest.mark.asyncio(loop_scope="session")

OWNER_IP = "203.0.113.10"
GUESSERS = 20


@pytest.fixture
def clock(monkeypatch):
    class Clock(datetime):
        current = datetime.now(UTC).replace(microsecond=0)

        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return cls.current.replace(tzinfo=None)
            return cls.current.astimezone(tz)

        @classmethod
        def advance(cls, **delta: int) -> None:
            cls.current += timedelta(**delta)

    monkeypatch.setattr(settings, "auth_lockout_thresholds", PAIR_DEFAULT)
    monkeypatch.setattr(settings, "auth_lockout_account_thresholds", ACCOUNT_DEFAULT)
    monkeypatch.setattr(settings, "auth_lockout_history_minutes", 1_440)
    for module in (lockout, credential_validator, known_devices, auth_models):
        monkeypatch.setattr(module, "datetime", Clock)
    # These scenarios sign one account in more often than the testing limit of
    # concurrent sessions allows.
    monkeypatch.setattr(SessionService, "_enforce_concurrent_limit", AsyncMock())
    return Clock


@pytest.fixture
async def account(app, prepare_database, user_factory):
    """A user with a real password hash."""

    async def _account():
        password = make_test_password()
        user = await user_factory(hashed_password=await get_password_hash(password))
        return user, password

    return _account


@asynccontextmanager
async def _browser(app, ip: str, mark: str | None = None):
    async with _client_from(app, ip) as client:
        if mark is not None:
            client.cookies.set(known_devices.COOKIE_NAME, mark)
        yield client


async def _sign_in(app, user, password, *, mark=None, ip=OWNER_IP):
    async with _browser(app, ip, mark) as client:
        return await _login(client, "/auth/login", user.email, password)


def _mark(response) -> str | None:
    return response.cookies.get(known_devices.COOKIE_NAME)


async def _new_mark(app, user, password, *, mark=None) -> str:
    response = await _sign_in(app, user, password, mark=mark)
    assert response.status_code == 200, response.text
    issued = _mark(response)
    assert issued and issued != mark
    return issued


async def _attack(db_session, email: str, clock) -> None:
    """Guesses from many other addresses: the account is delayed from now."""
    for source in _sources(GUESSERS):
        await _seed(db_session, email, source, clock.current)


async def _rows(db_session, user) -> list[KnownLoginDevice]:
    result = await db_session.scalars(
        select(KnownLoginDevice)
        .where(KnownLoginDevice.user_id == user.id)
        .order_by(KnownLoginDevice.created_at)
        .execution_options(populate_existing=True)
    )
    rows = list(result.all())
    await db_session.commit()
    return rows


async def _waits(app, db_session, user, password, clock, mark) -> bool:
    """Whether the account delay applies to this mark, under a fresh attack."""
    clock.advance(hours=1)
    await _attack(db_session, user.email, clock)
    response = await _sign_in(app, user, password, mark=mark)
    assert response.status_code in {200, 423}, response.text
    return response.status_code == 423


def _public(response) -> tuple[int, dict, str | None, bool]:
    body = response.json()
    body.pop("trace_id", None)
    return (
        response.status_code,
        body,
        response.headers.get("retry-after"),
        _mark(response) is not None,
    )


async def test_known_device_signs_in_during_an_attack_from_many_addresses(
    app, db_session, account, clock
):
    user, password = await account()
    wrong = make_test_password(excluding=(password,))
    mark = await _new_mark(app, user, password)

    answers = []
    for source in _sources(GUESSERS):
        async with _browser(app, source) as attacker:
            answer = await _login(attacker, "/auth/login", user.email, wrong)
        answers.append(answer.status_code)
    # The last of them starts the account delay.
    assert answers == [401] * (GUESSERS - 1) + [423]

    unknown_device = await _sign_in(app, user, password, ip="198.51.100.77")
    assert unknown_device.status_code == 423
    assert unknown_device.headers["retry-after"] == "10"
    known_device = await _sign_in(app, user, password, mark=mark)
    assert known_device.status_code == 200
    assert _mark(known_device) not in {None, mark}


async def test_the_address_lock_still_applies_to_a_known_device(
    app, db_session, account, clock
):
    user, password = await account()
    wrong = make_test_password(excluding=(password,))
    mark = await _new_mark(app, user, password)

    answers = [
        (await _sign_in(app, user, wrong, mark=mark)).status_code for _ in range(5)
    ]
    assert answers == [401, 401, 401, 401, 423]
    locked = await _sign_in(app, user, password, mark=mark)
    assert (locked.status_code, locked.headers["retry-after"]) == (423, "30")


async def _expire(db_session, user, clock) -> None:
    clock.advance(days=90, seconds=1)


async def _delete_rows(db_session, user, clock) -> None:
    for row in await _rows(db_session, user):
        await db_session.delete(row)
    await db_session.commit()


async def _advance_epoch(db_session, user, clock) -> None:
    stored = await db_session.get(User, user.id, populate_existing=True)
    stored.mfa_epoch += 1
    await db_session.commit()


async def _exhaust(db_session, user, clock) -> None:
    for row in await _rows(db_session, user):
        row.failed_attempts = known_devices.FAILURES_PER_MARK
        db_session.add(row)
    await db_session.commit()


@pytest.mark.parametrize("retire", [_expire, _delete_rows, _advance_epoch, _exhaust])
@pytest.mark.parametrize("password_is_right", [True, False])
async def test_a_retired_mark_answers_like_no_mark(
    app, db_session, account, clock, retire, password_is_right
):
    user, password = await account()
    offered = password if password_is_right else make_test_password()
    mark = await _new_mark(app, user, password)
    await retire(db_session, user, clock)
    await _attack(db_session, user.email, clock)

    with_mark = await _sign_in(app, user, offered, mark=mark)
    without = await _sign_in(app, user, offered)

    assert _public(with_mark) == _public(without)
    assert _public(without)[0] == 423
    assert "set-cookie" not in {
        name
        for name, value in with_mark.headers.multi_items()
        if value.startswith(f"{known_devices.COOKIE_NAME}=")
    }


@pytest.mark.parametrize(
    "forge",
    [
        lambda own, other: other,
        lambda own, other: "x" * 500,
        lambda own, other: own + "x",
        lambda own, other: "",
    ],
    ids=["another-account", "oversized", "altered", "empty"],
)
async def test_a_foreign_or_malformed_mark_answers_like_no_mark(
    app, db_session, account, clock, forge
):
    user, password = await account()
    other, other_password = await account()
    own = await _new_mark(app, user, password)
    foreign = await _new_mark(app, other, other_password)
    await _attack(db_session, user.email, clock)
    offered = forge(own, foreign)

    with_mark = await _sign_in(app, user, password, mark=offered)
    without = await _sign_in(app, user, password)
    unknown_email = f"nobody-{uuid4().hex}@example.com"
    await _attack(db_session, unknown_email, clock)
    async with _browser(app, OWNER_IP, offered) as client:
        nobody = await _login(client, "/auth/login", unknown_email, password)

    assert _public(with_mark) == _public(without) == _public(nobody)
    assert _public(without)[0] == 423


async def test_a_stolen_mark_gets_ten_guesses_and_is_then_deleted(
    app, db_session, account, clock
):
    user, password = await account()
    wrong = make_test_password(excluding=(password,))
    stolen = await _new_mark(app, user, password)
    await _attack(db_session, user.email, clock)

    answers = []
    for index in range(known_devices.FAILURES_PER_MARK + 2):
        # A new address each time: only the mark's own counter can stop this.
        answer = await _sign_in(
            app, user, wrong, mark=stolen, ip=f"198.51.100.{index + 1}"
        )
        answers.append(answer.status_code)

    limit = known_devices.FAILURES_PER_MARK
    assert answers == [401] * limit + [423, 423]
    assert await _rows(db_session, user) == []
    assert (await _sign_in(app, user, password, mark=stolen)).status_code == 423


async def test_a_copy_of_a_replaced_mark_is_worth_nothing(
    app, db_session, account, clock
):
    user, password = await account()
    first = await _new_mark(app, user, password)
    second = await _new_mark(app, user, password, mark=first)

    assert len(await _rows(db_session, user)) == 1
    assert await _waits(app, db_session, user, password, clock, first)
    assert not await _waits(app, db_session, user, password, clock, second)


async def test_a_second_tab_with_the_older_mark_still_signs_in(
    app, db_session, account, clock
):
    user, password = await account()
    shared = await _new_mark(app, user, password)

    # Both tabs composed their request before either answer arrived.
    first_tab = await _new_mark(app, user, password, mark=shared)
    second_tab = await _new_mark(app, user, password, mark=shared)

    assert len(await _rows(db_session, user)) == 2
    assert not await _waits(app, db_session, user, password, clock, second_tab)
    assert not await _waits(app, db_session, user, password, clock, first_tab)
    assert await _waits(app, db_session, user, password, clock, shared)


async def test_a_sign_in_beyond_five_devices_drops_the_oldest(
    app, db_session, account, clock
):
    user, password = await account()
    marks = []
    for _ in range(known_devices.MARKS_PER_ACCOUNT + 1):
        clock.advance(seconds=1)
        marks.append(await _new_mark(app, user, password))

    assert len(await _rows(db_session, user)) == known_devices.MARKS_PER_ACCOUNT
    assert await _waits(app, db_session, user, password, clock, marks[0])
    assert not await _waits(app, db_session, user, password, clock, marks[1])


async def test_the_second_account_on_a_shared_computer_takes_over_the_mark(
    app, db_session, account, clock
):
    first, first_password = await account()
    second, second_password = await account()
    first_mark = await _new_mark(app, first, first_password)

    # The browser now holds only the second account's mark.
    second_mark = await _new_mark(app, second, second_password, mark=first_mark)

    assert await _waits(app, db_session, first, first_password, clock, second_mark)
    assert not await _waits(
        app, db_session, second, second_password, clock, second_mark
    )
    assert len(await _rows(db_session, first)) == 1


async def test_no_mark_is_issued_before_the_second_factor(
    app, db_session, account, clock
):
    user, password = await account()
    secret = pyotp.random_base32()
    db_session.add(
        MfaTotpEnrollment(
            user_id=user.id,
            secret=secret,
            is_active=True,
            confirmed_at=datetime.now(UTC),
            created_at=datetime.now(UTC),
        )
    )
    await db_session.commit()

    async with _browser(app, OWNER_IP) as client:
        pending = await _login(client, "/auth/login", user.email, password)
        assert pending.status_code == 202
        assert _mark(pending) is None
        assert await _rows(db_session, user) == []
        challenge = next(
            entry
            for entry in pending.json()["methods"]
            if entry["method"] == mfa.MFA_METHOD_TOTP
        )
        verified = await client.post(
            "/auth/mfa/verify",
            json={
                "method": mfa.MFA_METHOD_TOTP,
                "challenge_token": challenge["challenge_token"],
                "code": pyotp.TOTP(secret).now(),
            },
        )

    assert verified.status_code == 200, verified.text
    assert _mark(verified)
    assert len(await _rows(db_session, user)) == 1


async def test_a_wrong_password_neither_sets_nor_clears_the_mark(
    app, db_session, account, clock
):
    user, password = await account()
    mark = await _new_mark(app, user, password)

    failed = await _sign_in(app, user, make_test_password(), mark=mark)

    assert failed.status_code == 401
    assert not any(
        value.startswith(f"{known_devices.COOKIE_NAME}=")
        for value in failed.headers.get_list("set-cookie")
    )
    [row] = await _rows(db_session, user)
    assert row.failed_attempts == 1


@pytest.mark.parametrize("secure", [True, False])
async def test_the_cookie_is_protected_and_only_its_hash_is_stored(
    app, db_session, account, clock, monkeypatch, secure
):
    monkeypatch.setattr(type(settings), "cookie_secure", property(lambda _: secure))
    user, password = await account()

    response = await _sign_in(app, user, password)

    [header] = [
        value
        for value in response.headers.get_list("set-cookie")
        if value.startswith(f"{known_devices.COOKIE_NAME}=")
    ]
    attributes = {part.strip().lower() for part in header.split(";")[1:]}
    assert {"httponly", "path=/", "max-age=7776000"} <= attributes
    assert f"samesite={settings.cookie_samesite}" in attributes
    assert ("secure" in attributes) is secure

    [row] = await _rows(db_session, user)
    token = _mark(response)
    assert len(token) == 43
    material = f"known-device\x1f{user.tenant_id}\x1f{user.id}\x1f{token}"
    assert row.token_hash == hashlib.sha256(material.encode()).hexdigest()
    assert row.expires_at.replace(tzinfo=UTC) == clock.current + timedelta(days=90)


async def test_a_mark_is_bound_to_its_tenant(db_session):
    claim = known_devices.DeviceClaim("token", uuid4(), uuid4(), 0)

    moved = claim._replace(tenant_id=uuid4())

    assert known_devices._digest(claim) != known_devices._digest(moved)


async def _bearer(app, user, password) -> tuple[dict[str, str], str]:
    response = await _sign_in(app, user, password)
    assert response.status_code == 200
    token = response.cookies.get("access_token_v2")
    return {"Authorization": f"Bearer {token}"}, _mark(response)


async def test_logout_keeps_the_device_known(app, db_session, account, clock):
    user, password = await account()
    headers, mark = await _bearer(app, user, password)

    async with _browser(app, OWNER_IP, mark) as client:
        logged_out = await client.post("/auth/logout", headers=headers)
    assert logged_out.status_code == 200

    assert not await _waits(app, db_session, user, password, clock, mark)


@pytest.mark.parametrize("revoke", ["one-session", "other-sessions"])
async def test_revoking_sessions_forgets_every_device(
    app, db_session, account, clock, revoke
):
    user, password = await account()
    _, phone = await _bearer(app, user, password)
    headers, laptop = await _bearer(app, user, password)

    async with _browser(app, OWNER_IP) as client:
        if revoke == "one-session":
            sessions = (await client.get("/auth/sessions", headers=headers)).json()
            other = next(row for row in sessions if not row["is_current"])
            answer = await client.delete(
                f"/auth/sessions/{other['id']}", headers=headers
            )
        else:
            answer = await client.post("/auth/sessions/revoke-others", headers=headers)
    assert answer.status_code == 200, answer.text

    assert await _rows(db_session, user) == []
    assert await _waits(app, db_session, user, password, clock, phone)
    assert await _waits(app, db_session, user, password, clock, laptop)


async def test_a_password_change_retires_every_mark(
    app, db_session, account, clock, monkeypatch
):
    monkeypatch.setattr("app.services.auth_service.validate_password_hibp", AsyncMock())
    user, password = await account()
    headers, mark = await _bearer(app, user, password)
    replacement = make_test_password(excluding=(password,))

    async with _browser(app, OWNER_IP) as client:
        changed = await client.post(
            "/users/me/password",
            json={"current_password": password, "new_password": replacement},
            headers=headers,
        )
    assert changed.status_code == 200, changed.text

    assert await _waits(app, db_session, user, replacement, clock, mark)


async def test_account_deletion_removes_the_marks(app, db_session, account, clock):
    user, password = await account()
    await _new_mark(app, user, password)

    async with async_session() as session:
        await UserRepository(session).delete_sensitive_data(user.id)
        await session.commit()

    assert await _rows(db_session, user) == []


async def test_the_retention_job_purges_expired_marks(
    app, db_session, account, clock, monkeypatch
):
    user, password = await account()
    await _new_mark(app, user, password)
    clock.advance(days=30)
    await _new_mark(app, user, password)
    clock.advance(days=61)
    monkeypatch.setattr("app.services.privacy_cleanup._now", lambda: clock.current)

    async with async_session() as session:
        counts = await cleanup_privacy_artifacts(
            db=session, config=PrivacyCleanupConfig()
        )

    assert counts["known_devices"] == 1
    assert len(await _rows(db_session, user)) == 1


async def test_a_mark_that_cannot_be_stored_does_not_fail_the_sign_in(
    app, db_session, account, clock, monkeypatch
):
    user, password = await account()
    unavailable = OperationalError("INSERT", {}, Exception("unavailable"))
    monkeypatch.setattr(
        known_devices.KnownDevices, "_replace", AsyncMock(side_effect=unavailable)
    )

    response = await _sign_in(app, user, password)

    assert response.status_code == 200
    assert response.cookies.get("access_token_v2")
    assert _mark(response) is None


async def test_known_devices_work_while_redis_is_down(
    app, db_session, account, clock, monkeypatch
):
    down = AsyncMock(side_effect=RedisConnectionError("redis is down"))
    monkeypatch.setattr("app.services.auth.redis_session._get_shared_client", down)
    user, password = await account()
    mark = await _new_mark(app, user, password)

    assert not await _waits(app, db_session, user, password, clock, mark)
    assert await _waits(app, db_session, user, password, clock, None)


def _request(cookie: str | None) -> Request:
    headers = []
    if cookie is not None:
        headers = [(b"cookie", f"{known_devices.COOKIE_NAME}={cookie}".encode())]
    return Request({"type": "http", "headers": headers})


async def test_a_claim_names_the_account_its_epoch_and_the_presented_mark():
    user = SimpleNamespace(id=uuid4(), tenant_id=uuid4(), mfa_epoch=3)
    longest = "m" * 64

    claim = known_devices.device_claim(user, _request(longest))

    assert claim == known_devices.DeviceClaim(longest, user.id, user.tenant_id, 3)
    user.mfa_epoch = None
    assert known_devices.device_claim(user, _request("abc")).epoch == 0


@pytest.mark.parametrize(
    ("cookie", "presented"), [("abc", "abc"), (None, ""), ("m" * 65, "")]
)
async def test_an_unknown_email_claims_the_account_that_nobody_has(cookie, presented):
    claim = known_devices.device_claim(None, _request(cookie))

    assert claim == known_devices.DeviceClaim(presented, UUID(int=0), None, 0)


@pytest.fixture
def local_clock(monkeypatch):
    """A host three hours ahead of UTC: a time read without a zone is local."""

    class Local(datetime):
        current = datetime(2026, 5, 1, 12, tzinfo=UTC)

        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return cls.current.replace(tzinfo=None) + timedelta(hours=3)
            return cls.current.astimezone(tz)

    monkeypatch.setattr(known_devices, "datetime", Local)
    return Local.current


def _stored_mark(claim, *, now, **overrides) -> KnownLoginDevice:
    values = {
        "user_id": claim.user_id,
        "token_hash": known_devices._digest(claim),
        "mfa_epoch": claim.epoch,
        "expires_at": now + timedelta(days=1),
        "created_at": now,
    }
    return KnownLoginDevice(**(values | overrides))


@pytest.mark.parametrize(
    ("overrides", "found"),
    [
        ({}, True),
        ({"failed_attempts": 9}, True),
        ({"failed_attempts": 10}, False),
        ({"expires_in": timedelta(hours=2)}, True),
        ({"expires_in": timedelta(0)}, False),
        ({"mfa_epoch": 1}, False),
        ({"token_hash": "0" * 64}, False),
        ({"other_account": True}, False),
    ],
)
async def test_only_a_live_mark_of_the_claimed_account_is_found(
    db_session, user_factory, local_clock, overrides, found
):
    user = await user_factory()
    values = dict(overrides)
    if "expires_in" in values:
        values["expires_at"] = local_clock + values.pop("expires_in")
    if values.pop("other_account", False):
        values["user_id"] = (await user_factory()).id
    claim = known_devices.DeviceClaim("token", user.id, user.tenant_id, 0)
    mark = _stored_mark(claim, now=local_clock, **values)
    db_session.add(mark)
    await db_session.commit()

    result = await known_devices.KnownDevices(db_session).find(claim)

    assert result == (mark.id if found else None)


async def test_a_wrong_password_charges_only_the_presented_mark(
    db_session, user_factory, local_clock
):
    user = await user_factory()
    claims = [
        known_devices.DeviceClaim(token, user.id, user.tenant_id, 0)
        for token in ("used", "other", "spent")
    ]
    used = _stored_mark(claims[0], now=local_clock, failed_attempts=8)
    other = _stored_mark(claims[1], now=local_clock, failed_attempts=2)
    spent = _stored_mark(claims[2], now=local_clock, failed_attempts=10)
    db_session.add_all([used, other, spent])
    await db_session.commit()
    used_id, other_id, spent_id = used.id, other.id, spent.id
    devices = known_devices.KnownDevices(db_session)

    await devices.count_failure(used_id)

    left = {row.id: row.failed_attempts for row in await _rows(db_session, user)}
    assert left == {used_id: 9, other_id: 2, spent_id: 10}

    await devices.count_failure(used_id)

    left = {row.id for row in await _rows(db_session, user)}
    assert left == {other_id, spent_id}


@pytest.mark.parametrize("tied", [False, True], ids=["by-age", "same-moment"])
async def test_a_new_mark_drops_the_oldest_beyond_five(
    db_session, user_factory, local_clock, tied
):
    user = await user_factory(mfa_epoch=4)
    claim = known_devices.DeviceClaim("old", user.id, user.tenant_id, 4)
    # Without a tie the oldest mark has the highest id: age decides, not the id.
    numbers = range(1, 6) if tied else range(5, 0, -1)
    for age, number in enumerate(numbers):
        made = local_clock - timedelta(days=1, hours=0 if tied else 10 - age)
        db_session.add(
            _stored_mark(
                claim._replace(token=f"token-{number}"),
                now=local_clock,
                id=UUID(int=number),
                created_at=made,
            )
        )
    await db_session.commit()

    issued = claim._replace(token="issued")
    await known_devices.KnownDevices(db_session)._replace(claim, issued)

    rows = await _rows(db_session, user)
    dropped = UUID(int=1) if tied else UUID(int=5)
    assert len(rows) == 5
    assert dropped not in {row.id for row in rows}
    newest = rows[-1]
    assert newest.token_hash == known_devices._digest(issued)
    assert newest.user_id == user.id
    assert newest.mfa_epoch == 4
    assert newest.created_at.replace(tzinfo=UTC) == local_clock
    assert newest.expires_at.replace(tzinfo=UTC) == local_clock + timedelta(days=90)


async def test_sign_ins_of_one_account_take_turns_on_its_row():
    db = AsyncMock()
    db.add = lambda _mark: None
    issued = known_devices.DeviceClaim("issued", uuid4(), uuid4(), 0)

    await known_devices.KnownDevices(db)._replace(issued, issued)

    first = db.execute.await_args_list[0].args[0]
    assert first.compare(first.with_for_update())
    assert first.whereclause.compare(User.id == issued.user_id)


async def test_a_mark_that_cannot_be_stored_is_reported_and_not_sent():
    db = AsyncMock()
    db.execute.side_effect = OperationalError("INSERT", {}, Exception("down"))
    response = Response()

    with captured_log_events(known_devices) as events:
        await known_devices.KnownDevices(db).remember(
            known_devices.DeviceClaim("", uuid4(), None, 0), response
        )

    assert [(e["event"], e["log_level"], e["error_type"]) for e in events] == [
        ("known_device_not_stored", "warning", "OperationalError")
    ]
    assert "set-cookie" not in response.headers
    db.rollback.assert_awaited_once()


async def test_the_cookie_follows_the_configured_same_site_rule(monkeypatch):
    monkeypatch.setattr(type(settings), "cookie_samesite", property(lambda _: "strict"))
    response = Response()
    db = AsyncMock()
    db.add = lambda _mark: None

    await known_devices.KnownDevices(db).remember(
        known_devices.DeviceClaim("", uuid4(), None, 0), response
    )

    assert "samesite=strict" in response.headers["set-cookie"].lower().split("; ")
