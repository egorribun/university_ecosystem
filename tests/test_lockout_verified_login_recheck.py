"""A verified password must not bypass or clear a concurrently activated lockout."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import BackgroundTasks, HTTPException, Request, status
from sqlalchemy import select

from app.core import database
from app.core.config import settings
from app.models import FailedLoginAttempt
from app.repositories.unit_of_work import uow_from_session
from app.repositories.user_repository import UserRepository
from app.services.auth import credential_validator, lockout
from app.services.auth.credential_validator import CredentialValidator
from app.services.auth.known_devices import DeviceClaim
from app.services.auth.lockout import LockoutService
from tests.helpers.synthetic_credentials import make_test_password

_GATE_TIMEOUT_SECONDS = 10


@pytest.fixture
def frozen_lockout_clock(monkeypatch):
    class Clock(datetime):
        current = datetime.now(UTC).replace(microsecond=0)

        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return cls.current.replace(tzinfo=None)
            return cls.current.astimezone(tz)

    monkeypatch.setattr(settings, "auth_lockout_thresholds", "5:30")
    monkeypatch.setattr(settings, "auth_lockout_history_minutes", 1_440)
    monkeypatch.setattr(lockout, "datetime", Clock)
    monkeypatch.setattr(credential_validator, "datetime", Clock)
    return Clock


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


def _validator(session) -> CredentialValidator:
    users = UserRepository(session)
    session_manager = MagicMock()
    session_manager.extract_client_info.return_value = ("192.0.2.10", "pytest")
    return CredentialValidator(
        uow_from_session(session),
        users,
        SimpleNamespace(get_auth_user_by_email=users.get_auth_by_email),
        LockoutService(session),
        MagicMock(),
        session_manager,
    )


async def _login(session, email: str, password: str):
    return await _validator(session).validate_credentials(
        email, password, _request(), "en", BackgroundTasks()
    )


async def test_concurrent_failures_lock_out_a_verified_password(
    db_session, user_factory, frozen_lockout_clock, monkeypatch
) -> None:
    correct = make_test_password()
    wrong = [make_test_password(excluding=(correct,)) for _ in range(2)]
    user = await user_factory()
    email = user.email
    db_session.add_all(
        [
            FailedLoginAttempt(
                email=email,
                user_id=user.id,
                ip_address="192.0.2.10",
                attempted_at=frozen_lockout_clock.current - timedelta(seconds=10 - i),
            )
            for i in range(4)
        ]
    )
    await db_session.commit()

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
        # Release the verified login only after both failures are committed.
        await asyncio.wait_for(failures_recorded.wait(), _GATE_TIMEOUT_SECONDS)
        return True

    async def counting_register(self, attempt_email, user_id, client_ip, device):
        nonlocal recorded
        try:
            return await real_register(self, attempt_email, user_id, client_ip, device)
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
                _login(first, email, wrong[0]),
                _login(second, email, wrong[1]),
                _login(third, email, correct),
                return_exceptions=True,
            )

    assert all(isinstance(outcome, HTTPException) for outcome in outcomes), outcomes
    failed, verified = outcomes[:2], outcomes[2]
    # The failure that finds the lock already active answers like the one that
    # triggered it, so parallel guesses cannot be told apart (ADR-063).
    assert [outcome.status_code for outcome in failed] == [
        status.HTTP_423_LOCKED,
        status.HTTP_423_LOCKED,
    ]
    assert verified.status_code == status.HTTP_423_LOCKED
    history = await db_session.scalars(
        select(FailedLoginAttempt.id).where(FailedLoginAttempt.email == email)
    )
    # Four earlier failures and the one that started the lock. The failure that
    # found the lock active is answered but not recorded (ADR-063).
    assert len(history.all()) == 5

    # The verified login received the same public 423 as the pre-check.
    async with database.async_session() as later:
        with pytest.raises(HTTPException) as precheck:
            await _login(later, email, correct)
    assert precheck.value.status_code == status.HTTP_423_LOCKED
    assert verified.detail == precheck.value.detail
    assert verified.headers == precheck.value.headers


async def test_verified_login_recheck_reuses_uniform_lockout_response() -> None:
    lock_until = datetime.now(UTC) + timedelta(seconds=30)
    lockout_service = MagicMock()
    lockout_service.get_active_lockout = AsyncMock(side_effect=[None, lock_until])
    lockout_service.clear_failed_attempts = AsyncMock(return_value=4)
    lockout_service.get_lockout_message.return_value = ("locked", 30)
    lockout_service.format_duration.return_value = "30 seconds"
    user = SimpleNamespace(
        id="user-id",
        hashed_password=make_test_password(),
        tenant_id=None,
        mfa_epoch=0,
    )
    profiles = SimpleNamespace(get_auth_user_by_email=AsyncMock(return_value=user))
    audit = MagicMock()
    uow = MagicMock()
    uow.commit = AsyncMock()
    session_manager = MagicMock()
    session_manager.extract_client_info.return_value = ("192.0.2.10", "pytest")
    validator = CredentialValidator(
        uow, MagicMock(), profiles, lockout_service, audit, session_manager
    )

    with patch.object(
        credential_validator,
        "verify_password",
        AsyncMock(return_value=True),
    ):
        with pytest.raises(HTTPException) as rejected:
            await validator.validate_credentials(
                " User@Example.test ",
                make_test_password(),
                _request(),
                "en",
                BackgroundTasks(),
            )

    assert rejected.value.status_code == status.HTTP_423_LOCKED
    assert rejected.value.headers == {"Retry-After": "30"}
    assert lockout_service.get_active_lockout.await_count == 2
    lockout_service.get_active_lockout.assert_awaited_with(
        "user@example.test",
        "192.0.2.10",
        DeviceClaim("", "user-id", None, 0),
    )
    lockout_service.clear_failed_attempts.assert_not_awaited()
    audit.log.assert_called_once()
    assert audit.log.call_args.kwargs["reason"] == "locked"
    assert audit.log.call_args.kwargs["user_id"] == "user-id"


async def test_lockout_read_takes_the_email_lock_before_pruning(monkeypatch) -> None:
    monkeypatch.setattr(settings, "auth_lockout_thresholds", "5:30")
    monkeypatch.setattr(settings, "auth_lockout_account_thresholds", "")
    events: list[tuple[str, object]] = []
    db = AsyncMock()
    db.execute.side_effect = lambda statement, parameters=None: events.append(
        (str(statement), parameters)
    )
    service = LockoutService(db)
    service._is_postgresql = True
    service._prune_stale_attempts = AsyncMock(
        side_effect=lambda email: events.append(("prune", email))
    )
    service._fetch_recent_attempts = AsyncMock(return_value=[])

    assert await service.get_active_lockout("lock@example.test", "192.0.2.10") is None

    assert len(events) == 2
    assert "pg_advisory_xact_lock" in str(events[0][0])
    assert events[0][1] == {"email": "lock@example.test"}
    assert events[1] == ("prune", "lock@example.test")
