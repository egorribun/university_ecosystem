import logging
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest
from argon2 import PasswordHasher
from fastapi import BackgroundTasks, HTTPException, Request

from app.auth.security import argon2_hasher, verify_password
from app.core.localization import translate
from app.services.auth.credential_validator import CredentialValidator
from app.services.auth.known_devices import device_claim
from tests.helpers.synthetic_credentials import make_test_password


@pytest.fixture
def mocks():
    lockout_service = AsyncMock()
    lockout_service.get_lockout_message = MagicMock()
    lockout_service.format_duration = MagicMock()
    session_manager = MagicMock()
    session_manager.extract_client_info.return_value = ("192.0.2.1", "UA")
    return {
        "uow": AsyncMock(),
        "user_repo": AsyncMock(),
        "profile_service": AsyncMock(),
        "lockout_service": lockout_service,
        "audit": MagicMock(),
        "session_manager": session_manager,
        "request": AsyncMock(spec=Request),
        "bg_tasks": MagicMock(spec=BackgroundTasks),
    }


@pytest.fixture
def validator(mocks):
    return CredentialValidator(
        uow=mocks["uow"],
        user_repo=mocks["user_repo"],
        profile_service=mocks["profile_service"],
        lockout_service=mocks["lockout_service"],
        audit=mocks["audit"],
        session_manager=mocks["session_manager"],
    )


@pytest.mark.asyncio
async def test_validate_credentials_active_lockout(validator, mocks):
    mocks["lockout_service"].get_active_lockout.return_value = datetime.now(
        UTC
    ) + timedelta(minutes=5)
    mocks["lockout_service"].get_lockout_message.return_value = ("locked", 300)
    mocks["lockout_service"].format_duration.return_value = "5 minutes"
    mocks["profile_service"].get_auth_user_by_email.return_value = None

    with pytest.raises(HTTPException) as exc:
        await validator.validate_credentials(
            "test@example.com", "pass", mocks["request"], "en", mocks["bg_tasks"]
        )

    assert exc.value.status_code == 423
    mocks["audit"].log.assert_called_once()


@pytest.mark.asyncio
async def test_validate_credentials_invalid_user_locks_out_without_alert(
    validator, mocks
):
    mocks["lockout_service"].get_active_lockout.return_value = None
    mocks["profile_service"].get_auth_user_by_email.return_value = None

    lock_until = datetime.now(UTC) + timedelta(minutes=5)
    mocks["lockout_service"].register_failed_attempt.return_value = (
        lock_until,
        True,
        5,
    )
    mocks["lockout_service"].get_lockout_message.return_value = ("locked", 300)
    mocks["lockout_service"].format_duration.return_value = "5 minutes"

    with patch(
        "app.tasks.email.send_lockout_alert.kick", new_callable=AsyncMock
    ) as mock_kick:
        with pytest.raises(HTTPException) as exc:
            await validator.validate_credentials(
                "test@example.com", "pass", mocks["request"], "en", mocks["bg_tasks"]
            )

        assert exc.value.status_code == 423
        mocks["lockout_service"].register_failed_attempt.assert_awaited_once_with(
            "test@example.com",
            None,
            "192.0.2.1",
            device_claim(None, mocks["request"]),
        )
        mock_kick.assert_not_awaited()


@pytest.mark.asyncio
async def test_validate_credentials_invalid_user_no_lockout(validator, mocks):
    mocks["lockout_service"].get_active_lockout.return_value = None
    mocks["profile_service"].get_auth_user_by_email.return_value = None
    mocks["lockout_service"].register_failed_attempt.return_value = (None, False, 1)

    mocks["session_manager"].extract_client_info.return_value = ("1.2.3.4", "UA")

    with pytest.raises(HTTPException) as exc:
        await validator.validate_credentials(
            "test@example.com", "pass", mocks["request"], "en", mocks["bg_tasks"]
        )

    assert exc.value.status_code == 401
    mocks["bg_tasks"].add_task.assert_not_called()


@pytest.mark.asyncio
@patch(
    "app.services.auth.credential_validator.verify_password",
    return_value=False,
)
@patch("app.core.localization.resolve_locale", return_value="en")
async def test_validate_credentials_invalid_password_triggers_lockout(
    mock_resolve_locale, mock_verify, validator, mocks
):
    user = MagicMock(id="123", full_name="John Doe", hashed_password="hash")
    mocks["lockout_service"].get_active_lockout.return_value = None
    mocks["profile_service"].get_auth_user_by_email.return_value = user

    lock_until = datetime.now(UTC) + timedelta(minutes=5)
    mocks["lockout_service"].register_failed_attempt.return_value = (
        lock_until,
        True,
        5,
    )
    mocks["lockout_service"].get_lockout_message.return_value = ("locked", 300)
    mocks["lockout_service"].format_duration.return_value = "5 minutes"

    with patch(
        "app.tasks.email.send_lockout_alert.kick", new_callable=AsyncMock
    ) as mock_kick:
        with pytest.raises(HTTPException) as exc:
            await validator.validate_credentials(
                "test@example.com", "pass", mocks["request"], "en", mocks["bg_tasks"]
            )

        assert exc.value.status_code == 423
        mock_kick.assert_awaited_once_with(
            "test@example.com", "John Doe", user_id="123"
        )


@pytest.mark.asyncio
@patch(
    "app.services.auth.credential_validator.verify_password",
    return_value=False,
)
@patch("app.core.localization.resolve_locale", return_value="en")
async def test_validate_credentials_invalid_password_no_lockout(
    mock_resolve_locale, mock_verify, validator, mocks
):
    user = MagicMock(id="123", full_name="John Doe", hashed_password="hash")
    mocks["lockout_service"].get_active_lockout.return_value = None
    mocks["profile_service"].get_auth_user_by_email.return_value = user
    mocks["lockout_service"].register_failed_attempt.return_value = (None, False, 1)

    mocks["session_manager"].extract_client_info.return_value = ("1.2.3.4", "UA")

    with pytest.raises(HTTPException) as exc:
        await validator.validate_credentials(
            "test@example.com", "pass", mocks["request"], "en", mocks["bg_tasks"]
        )

    assert exc.value.status_code == 401
    mocks["bg_tasks"].add_task.assert_called_once()


def _outdated_hash(password: str) -> str:
    """An Argon2id hash made with older parameters than the current ones."""
    return PasswordHasher(time_cost=1, memory_cost=8_192, parallelism=1).hash(password)


@pytest.mark.asyncio
async def test_an_accepted_login_upgrades_an_outdated_hash_after_the_clear(
    validator: CredentialValidator,
    mocks: dict[str, AsyncMock | MagicMock],
) -> None:
    password = make_test_password()
    user = MagicMock(id="123", hashed_password=_outdated_hash(password))
    events: list[str] = []
    mocks["lockout_service"].get_active_lockout.return_value = None
    mocks["profile_service"].get_auth_user_by_email.return_value = user

    async def clear(*_args: object) -> int:
        events.append("clear")
        return 1

    async def rehash(*_args: object, **_kwargs: object) -> bool:
        events.append("rehash")
        return True

    mocks["lockout_service"].clear_failed_attempts.side_effect = clear
    mocks["user_repo"].rehash_password_if_current.side_effect = rehash
    mocks["uow"].commit.side_effect = lambda: events.append("commit")

    res_user = await validator.validate_credentials(
        "test@example.com", password, mocks["request"], "en", mocks["bg_tasks"]
    )

    assert res_user == user
    # The clear commits inside the lockout service, before the new hash.
    assert events == ["commit", "clear", "rehash", "commit"]
    call = mocks["user_repo"].rehash_password_if_current.await_args
    assert call.args == ("123",)
    assert call.kwargs["expected_hash"] == user.hashed_password
    new_hash = call.kwargs["new_hash"]
    assert await verify_password(password, new_hash)
    assert not argon2_hasher.check_needs_rehash(new_hash)


@pytest.mark.asyncio
@patch(
    "app.services.auth.credential_validator.verify_password",
    return_value=True,
)
async def test_validate_credentials_success_no_new_hash(mock_verify, validator, mocks):
    user = MagicMock(id="123", hashed_password="hash")
    mocks["lockout_service"].get_active_lockout.return_value = None
    mocks["profile_service"].get_auth_user_by_email.return_value = user
    mocks["lockout_service"].clear_failed_attempts.return_value = 0

    res_user = await validator.validate_credentials(
        "test@example.com", "pass", mocks["request"], "en", mocks["bg_tasks"]
    )

    assert res_user == user
    mocks["user_repo"].update.assert_not_awaited()
    # Only the release of the lookup transaction before hashing.
    mocks["uow"].commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_unknown_account_dummy_argon2_check_uses_submitted_password(
    validator: CredentialValidator, mocks: dict[str, AsyncMock | MagicMock]
) -> None:
    from uuid import uuid4

    from app.auth import security

    attempted = uuid4().hex
    mocks["lockout_service"].get_active_lockout.return_value = None
    mocks["profile_service"].get_auth_user_by_email.return_value = None
    mocks["lockout_service"].register_failed_attempt.return_value = (None, False, 1)
    mocks["session_manager"].extract_client_info.return_value = (
        "127.0.0.1",
        "test-agent",
    )

    with (
        patch.object(security, "_dummy_password_hash", None),
        patch.object(
            security,
            "verify_password_sync",
            wraps=security.verify_password_sync,
        ) as verify,
        pytest.raises(HTTPException) as rejected,
    ):
        await validator.validate_credentials(
            "missing@example.invalid",
            attempted,
            mocks["request"],
            "en",
            mocks["bg_tasks"],
        )

    assert rejected.value.status_code == 401
    verify.assert_called_once()
    verification = verify.call_args
    assert verification is not None
    assert verification.args[0] == attempted


@pytest.mark.asyncio
async def test_rehash_compare_and_swap_loser_gets_generic_unauthorized(
    validator: CredentialValidator,
    mocks: dict[str, AsyncMock | MagicMock],
) -> None:
    from uuid import uuid4

    from app.core.localization import translate

    password = make_test_password()
    user = MagicMock(id=uuid4(), hashed_password=_outdated_hash(password))
    mocks["lockout_service"].get_active_lockout.return_value = None
    mocks["lockout_service"].clear_failed_attempts.return_value = 0
    mocks["profile_service"].get_auth_user_by_email.return_value = user
    mocks["user_repo"].rehash_password_if_current.return_value = False

    with pytest.raises(HTTPException) as rejected:
        await validator.validate_credentials(
            "test@example.invalid",
            password,
            mocks["request"],
            "ru",
            mocks["bg_tasks"],
        )

    assert rejected.value.status_code == 401
    assert rejected.value.detail == translate(
        "errors.auth.credentials_invalid", locale="ru"
    )
    mocks["user_repo"].rehash_password_if_current.assert_awaited_once()
    # The lost compare-and-swap never commits; the single commit is the release
    # of the lookup transaction before hashing.
    mocks["uow"].commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_a_correct_password_under_a_lock_is_neither_rehashed_nor_written(
    validator: CredentialValidator,
    mocks: dict[str, AsyncMock | MagicMock],
) -> None:
    password = make_test_password()
    user = MagicMock(id="123", hashed_password=_outdated_hash(password))
    # The lock starts while this login verifies its password.
    mocks["lockout_service"].get_active_lockout.side_effect = [
        None,
        datetime.now(UTC) + timedelta(seconds=30),
    ]
    mocks["lockout_service"].get_lockout_message.return_value = ("locked", 30)
    mocks["profile_service"].get_auth_user_by_email.return_value = user

    with patch(
        "app.services.auth.credential_validator.get_password_hash",
        new_callable=AsyncMock,
    ) as hashed:
        with pytest.raises(HTTPException) as rejected:
            await validator.validate_credentials(
                "test@example.invalid",
                password,
                mocks["request"],
                "en",
                mocks["bg_tasks"],
            )

    assert rejected.value.status_code == 423
    hashed.assert_not_awaited()
    mocks["user_repo"].rehash_password_if_current.assert_not_awaited()
    mocks["lockout_service"].clear_failed_attempts.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("known_user", [True, False])
async def test_lookup_transaction_is_released_before_any_password_hashing(
    validator: CredentialValidator,
    mocks: dict[str, AsyncMock | MagicMock],
    known_user: bool,
) -> None:
    """Queued logins must not hold a pooled connection while they wait to hash."""
    events: list[str] = []
    user = MagicMock(id="123", hashed_password="hash") if known_user else None
    mocks["lockout_service"].get_active_lockout.return_value = None
    mocks["profile_service"].get_auth_user_by_email.return_value = user
    mocks["lockout_service"].clear_failed_attempts.return_value = 0
    mocks["lockout_service"].register_failed_attempt.return_value = (None, False, 1)
    mocks["session_manager"].extract_client_info.return_value = ("127.0.0.1", "ua")
    mocks["uow"].commit.side_effect = lambda: events.append("commit")

    async def verify(*_args: object) -> bool:
        events.append("hash")
        return True

    async def dummy(*_args: object) -> None:
        events.append("hash")

    with (
        patch(
            "app.services.auth.credential_validator.verify_password",
            side_effect=verify,
        ),
        patch(
            "app.services.auth.credential_validator.verify_dummy_password",
            side_effect=dummy,
        ),
    ):
        if known_user:
            await validator.validate_credentials(
                "test@example.com", "pass", mocks["request"], "en", mocks["bg_tasks"]
            )
        else:
            with pytest.raises(HTTPException):
                await validator.validate_credentials(
                    "test@example.com",
                    "pass",
                    mocks["request"],
                    "en",
                    mocks["bg_tasks"],
                )

    assert events[:2] == ["commit", "hash"]


_LOCK_UNTIL = datetime(2030, 1, 1, 12, tzinfo=UTC)
_STORED_DIGEST = "not-an-argon2-digest"


def _russian_request() -> Request:
    return Request(
        {
            "type": "http",
            "headers": [(b"accept-language", b"ru")],
            "query_string": b"",
            "path": "/auth/login",
            "method": "POST",
        }
    )


def _lockout_answer(mocks, *, registered=None, active=(None,)) -> None:
    lockout = mocks["lockout_service"]
    lockout.get_active_lockout.side_effect = list(active)
    lockout.register_failed_attempt.return_value = registered
    lockout.get_lockout_message.return_value = ("unused", 300)
    lockout.clear_failed_attempts.return_value = 0


def _account(*, locale: str | None = None) -> SimpleNamespace:
    return SimpleNamespace(
        id="user-7",
        hashed_password=_STORED_DIGEST,
        full_name="Known User",
        email_verified_at=None,
        preferred_locale=locale,
        tenant_id=None,
        mfa_epoch=0,
    )


async def _rejection(validator, request, background) -> HTTPException:
    with pytest.raises(HTTPException) as caught:
        await validator.validate_credentials(
            " Known@Example.Test ", "guess", request, "ru", background
        )
    return caught.value


def _locked_response(error: HTTPException, locale: str = "ru") -> None:
    assert error.status_code == 423
    assert error.detail == translate("errors.auth.account_locked", locale=locale)
    assert error.headers == {"Retry-After": "300"}


def _locked_refusal(request, user_id) -> object:
    return call(
        "auth.login.failure",
        request,
        level=logging.WARNING,
        user_id=user_id,
        reason="locked",
        extra={"lock_until": _LOCK_UNTIL.isoformat()},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("user", [None, _account()], ids=["unknown", "known"])
async def test_an_active_lock_is_answered_and_audited_before_the_password(
    validator, mocks, user
):
    request = _russian_request()
    mocks["profile_service"].get_auth_user_by_email.return_value = user
    _lockout_answer(mocks, active=(_LOCK_UNTIL,))

    error = await _rejection(validator, request, mocks["bg_tasks"])

    _locked_response(error)
    lockout = mocks["lockout_service"]
    lockout.get_active_lockout.assert_awaited_once_with(
        "known@example.test", "192.0.2.1", device_claim(user, request)
    )
    lockout.get_lockout_message.assert_called_once_with("ru", _LOCK_UNTIL)
    assert mocks["audit"].log.call_args_list == [
        _locked_refusal(request, user.id if user else None)
    ]


@pytest.mark.asyncio
async def test_a_lock_started_while_the_password_was_hashed_refuses_the_login(
    validator, mocks
):
    request = _russian_request()
    user = _account()
    mocks["profile_service"].get_auth_user_by_email.return_value = user
    _lockout_answer(mocks, active=(None, _LOCK_UNTIL))

    with patch(
        "app.services.auth.credential_validator.verify_password",
        AsyncMock(return_value=True),
    ):
        error = await _rejection(validator, request, mocks["bg_tasks"])

    _locked_response(error)
    assert mocks["audit"].log.call_args_list == [_locked_refusal(request, user.id)]
    mocks["lockout_service"].clear_failed_attempts.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("starts_lock", [False, True], ids=["counted", "locking"])
async def test_a_wrong_password_for_an_unknown_email_is_audited_and_answered(
    validator, mocks, starts_lock
):
    request = _russian_request()
    mocks["profile_service"].get_auth_user_by_email.return_value = None
    lock_until = _LOCK_UNTIL if starts_lock else None
    _lockout_answer(mocks, registered=(lock_until, starts_lock, 1))

    with patch(
        "app.services.auth.credential_validator.metrics.record_login_failure"
    ) as counted:
        error = await _rejection(validator, request, mocks["bg_tasks"])

    counted.assert_called_once_with(reason="invalid_credentials")
    failure = call(
        "auth.login.failure",
        request,
        level=logging.WARNING,
        reason="invalid_credentials",
    )
    locked = call(
        "auth.login.locked",
        request,
        level=logging.WARNING,
        reason="lockout",
        until=_LOCK_UNTIL.isoformat(),
    )
    if starts_lock:
        _locked_response(error)
        assert mocks["audit"].log.call_args_list == [failure, locked]
    else:
        assert error.status_code == 401
        assert error.detail == translate("errors.auth.credentials_invalid", locale="ru")
        assert error.headers == {"WWW-Authenticate": "Bearer"}
        assert mocks["audit"].log.call_args_list == [failure]


@pytest.mark.asyncio
@pytest.mark.parametrize("starts_lock", [False, True], ids=["counted", "locking"])
async def test_a_wrong_password_for_an_account_is_audited_in_its_language(
    validator, mocks, starts_lock
):
    request = _russian_request()
    user = _account(locale="en")
    mocks["profile_service"].get_auth_user_by_email.return_value = user
    lock_until = _LOCK_UNTIL if starts_lock else None
    _lockout_answer(mocks, registered=(lock_until, starts_lock, 1))
    background = mocks["bg_tasks"]

    with patch(
        "app.services.auth.credential_validator.verify_password",
        AsyncMock(return_value=False),
    ):
        error = await _rejection(validator, request, background)

    background.add_task.assert_called_once_with(
        mocks["session_manager"].record_login_history_bg,
        user.id,
        "192.0.2.1",
        "UA",
        "failure",
    )
    failure = call(
        "auth.login.failure",
        request,
        level=logging.WARNING,
        user_id=user.id,
        reason="invalid_credentials",
    )
    locked = call(
        "auth.login.locked",
        request,
        level=logging.WARNING,
        user_id=user.id,
        reason="lockout",
        until=_LOCK_UNTIL.isoformat(),
    )
    # The account's own language wins over the request's for its errors.
    if starts_lock:
        _locked_response(error, locale="en")
        assert mocks["audit"].log.call_args_list == [failure, locked]
    else:
        assert error.status_code == 401
        assert error.detail == translate("errors.auth.credentials_invalid", locale="en")
        assert mocks["audit"].log.call_args_list == [failure]


@pytest.mark.asyncio
async def test_a_guess_found_under_a_lock_answers_like_the_correct_password(
    validator, mocks
):
    request = _russian_request()
    user = _account(locale="en")
    mocks["profile_service"].get_auth_user_by_email.return_value = user
    _lockout_answer(mocks, registered=(_LOCK_UNTIL, False, 5))

    with patch(
        "app.services.auth.credential_validator.verify_password",
        AsyncMock(return_value=False),
    ):
        error = await _rejection(validator, request, mocks["bg_tasks"])

    # A lock is always answered in the request's language (ADR-063).
    _locked_response(error)
    assert mocks["audit"].log.call_args_list == [_locked_refusal(request, user.id)]


@pytest.mark.asyncio
@pytest.mark.parametrize(("cleared", "unlocked"), [(0, False), (1, True)])
async def test_a_success_that_clears_failures_is_audited_as_an_unlock(
    validator, mocks, cleared, unlocked
):
    request = _russian_request()
    user = _account()
    mocks["profile_service"].get_auth_user_by_email.return_value = user
    _lockout_answer(mocks, active=(None, None))
    mocks["lockout_service"].clear_failed_attempts.return_value = cleared

    with patch(
        "app.services.auth.credential_validator.verify_password",
        AsyncMock(return_value=True),
    ):
        accepted = await validator.validate_credentials(
            "known@example.test", "secret", request, "ru", mocks["bg_tasks"]
        )

    assert accepted is user
    expected = [
        call(
            "auth.login.unlocked",
            request,
            user_id=user.id,
            reason="successful_login",
        )
    ]
    assert mocks["audit"].log.call_args_list == (expected if unlocked else [])


@pytest.mark.asyncio
async def test_a_legacy_password_below_the_current_policy_is_still_rehashed(
    validator, mocks
):
    weak = "password"
    outdated = PasswordHasher(time_cost=1, memory_cost=8, parallelism=1).hash(weak)
    user = _account()
    user.hashed_password = outdated
    mocks["user_repo"].rehash_password_if_current.return_value = True

    await validator._upgrade_password_hash(user, weak, "en")

    call_args = mocks["user_repo"].rehash_password_if_current.await_args
    assert call_args.kwargs["expected_hash"] == outdated
    assert argon2_hasher.verify(call_args.kwargs["new_hash"], weak)
    mocks["uow"].commit.assert_awaited_once_with()


_EMAIL = "owner@example.test"
_IP = "192.0.2.7"
_AGENT = "browser"


def _login_request() -> Request:
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/auth/login",
            "query_string": b"",
            "headers": [(b"cookie", b"known_device=mark-of-this-browser")],
        }
    )


class _Login:
    """A validator whose collaborators answer only the arguments they should get."""

    def __init__(self, *, hashed_password: str, full_name: str | None = "Owner"):
        self.request = _login_request()
        self.user = SimpleNamespace(
            id=7,
            tenant_id=None,
            mfa_epoch=3,
            preferred_locale="ru",
            hashed_password=hashed_password,
            full_name=full_name,
            email_verified_at=datetime.now(UTC),
        )
        self.lock_until = datetime.now(UTC) + timedelta(minutes=5)
        self.mocks = {
            "uow": AsyncMock(),
            "user_repo": AsyncMock(),
            "profile_service": AsyncMock(),
            "lockout_service": AsyncMock(),
            "audit": MagicMock(),
            "session_manager": MagicMock(),
        }
        self.lockout = self.mocks["lockout_service"]
        self.audit = self.mocks["audit"]
        self.mocks["session_manager"].extract_client_info.side_effect = (
            lambda request: {id(self.request): (_IP, _AGENT)}[id(request)]
        )
        self.mocks["profile_service"].get_auth_user_by_email.side_effect = (
            lambda email: {_EMAIL: self.user}.get(email)
        )
        self.lockout.get_active_lockout.return_value = None
        self.lockout.register_failed_attempt.return_value = (None, False, 1)
        self.lockout.clear_failed_attempts.return_value = 0
        self.lockout.get_lockout_message = MagicMock(
            side_effect=lambda locale, until: {
                ("en", self.lock_until): ("locked", 300),
                ("ru", self.lock_until): ("locked", 200),
            }[(locale, until)]
        )
        self.validator = CredentialValidator(**self.mocks)
        self.background = BackgroundTasks()

    async def sign_in(self, password: str, email: str = f"  {_EMAIL.upper()} "):
        return await self.validator.validate_credentials(
            email, password, self.request, "en", self.background
        )

    async def refused(self, password: str, email: str = _EMAIL) -> HTTPException:
        with pytest.raises(HTTPException) as caught:
            await self.sign_in(password, email)
        return caught.value

    def claim(self):
        return device_claim(self.user, self.request)


def _outdated_hash(password: str) -> str:
    return PasswordHasher(time_cost=1, memory_cost=8, parallelism=1).hash(password)


async def test_an_accepted_login_unlocks_the_account_and_renews_its_hash():
    password = make_test_password()
    old_hash = _outdated_hash(password)
    login = _Login(hashed_password=old_hash)
    login.lockout.clear_failed_attempts.return_value = 1

    assert await login.sign_in(password) is login.user

    device = login.claim()
    assert device.user_id == 7
    assert login.lockout.get_active_lockout.await_args_list == [
        call(_EMAIL, _IP, device),
        call(_EMAIL, _IP, device),
    ]
    login.lockout.clear_failed_attempts.assert_awaited_once_with(_EMAIL, _IP)
    login.audit.log.assert_called_once_with(
        "auth.login.unlocked",
        login.request,
        user_id=7,
        reason="successful_login",
    )
    renewal = login.mocks["user_repo"].rehash_password_if_current.await_args
    assert renewal.args == (7,)
    assert renewal.kwargs["expected_hash"] == old_hash
    new_hash = renewal.kwargs["new_hash"]
    assert new_hash != old_hash
    assert not argon2_hasher.check_needs_rehash(new_hash)
    assert await verify_password(password, new_hash)


async def test_a_login_without_earlier_failures_reports_no_unlock():
    password = make_test_password()
    login = _Login(hashed_password=argon2_hasher.hash(password))

    assert await login.sign_in(password) is login.user

    login.audit.log.assert_not_called()
    login.mocks["user_repo"].rehash_password_if_current.assert_not_awaited()


async def test_a_renewal_that_lost_to_a_password_change_refuses_the_login():
    password = make_test_password()
    login = _Login(hashed_password=_outdated_hash(password))
    login.mocks["user_repo"].rehash_password_if_current.return_value = False

    refusal = await login.refused(password)

    assert (refusal.status_code, refusal.detail) == (
        401,
        translate("errors.auth.credentials_invalid", locale="en"),
    )


async def test_a_wrong_password_is_recorded_for_the_account_and_the_device():
    login = _Login(hashed_password=argon2_hasher.hash(make_test_password()))

    refusal = await login.refused(make_test_password())

    # The account's own language answers once the account is known.
    assert (refusal.status_code, refusal.detail) == (
        401,
        translate("errors.auth.credentials_invalid", locale="ru"),
    )
    login.lockout.register_failed_attempt.assert_awaited_once_with(
        _EMAIL, 7, _IP, login.claim()
    )
    login.audit.log.assert_called_once_with(
        "auth.login.failure",
        login.request,
        level=logging.WARNING,
        user_id=7,
        reason="invalid_credentials",
    )
    (task,) = login.background.tasks
    assert task.args == (7, _IP, _AGENT, "failure")


@pytest.mark.parametrize(("full_name", "addressed"), [("Owner", "Owner"), (None, "")])
async def test_the_failure_that_locks_the_account_writes_to_its_owner(
    full_name, addressed
):
    login = _Login(
        hashed_password=argon2_hasher.hash(make_test_password()), full_name=full_name
    )
    login.lockout.register_failed_attempt.return_value = (login.lock_until, True, 5)

    with patch(
        "app.tasks.email.send_lockout_alert.kick", new_callable=AsyncMock
    ) as kick:
        refusal = await login.refused(make_test_password())

    assert (refusal.status_code, refusal.headers) == (423, {"Retry-After": "200"})
    kick.assert_awaited_once_with(_EMAIL, addressed, user_id="7")


async def test_an_account_locked_while_the_password_was_checked_stays_locked():
    password = make_test_password()
    login = _Login(hashed_password=argon2_hasher.hash(password))
    login.lockout.get_active_lockout.side_effect = [None, login.lock_until]

    refusal = await login.refused(password)

    assert (refusal.status_code, refusal.headers) == (423, {"Retry-After": "300"})
    assert refusal.detail == translate("errors.auth.account_locked", locale="en")
    login.audit.log.assert_called_once_with(
        "auth.login.failure",
        login.request,
        level=logging.WARNING,
        user_id=7,
        reason="locked",
        extra={"lock_until": login.lock_until.isoformat()},
    )
    login.lockout.clear_failed_attempts.assert_not_awaited()


async def test_a_lock_decided_by_a_parallel_failure_answers_like_an_active_one():
    login = _Login(hashed_password=argon2_hasher.hash(make_test_password()))
    login.lockout.register_failed_attempt.return_value = (login.lock_until, False, 6)

    refusal = await login.refused(make_test_password())

    # The request's language, as for a lock that was already active.
    assert (refusal.status_code, refusal.headers) == (423, {"Retry-After": "300"})
    assert login.audit.log.call_args.kwargs["user_id"] == 7


async def test_an_unknown_address_costs_and_records_what_a_known_one_does():
    login = _Login(hashed_password="")
    password = make_test_password()
    unknown = "nobody@example.test"

    with patch(
        "app.services.auth.credential_validator.verify_dummy_password",
        new_callable=AsyncMock,
    ) as dummy_check:
        refusal = await login.refused(password, unknown)

    assert (refusal.status_code, refusal.headers) == (
        401,
        {"WWW-Authenticate": "Bearer"},
    )
    dummy_check.assert_awaited_once_with(password)
    login.lockout.register_failed_attempt.assert_awaited_once_with(
        unknown, None, _IP, device_claim(None, login.request)
    )


@pytest.mark.parametrize("triggered", [False, True])
async def test_a_locked_unknown_address_is_told_the_time_left(triggered):
    login = _Login(hashed_password="")
    login.lockout.register_failed_attempt.return_value = (
        login.lock_until,
        triggered,
        5,
    )

    refusal = await login.refused(make_test_password(), "nobody@example.test")

    assert (refusal.status_code, refusal.headers) == (423, {"Retry-After": "300"})
    assert refusal.detail == translate("errors.auth.account_locked", locale="en")
    reasons = [entry.kwargs["reason"] for entry in login.audit.log.call_args_list]
    assert reasons == (["invalid_credentials", "lockout"] if triggered else ["locked"])
    assert all(
        entry.args[1] is login.request for entry in login.audit.log.call_args_list
    )
