from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from argon2 import PasswordHasher
from fastapi import BackgroundTasks, HTTPException, Request

from app.auth.security import argon2_hasher, verify_password
from app.services.auth.credential_validator import CredentialValidator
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
            "test@example.com", None, "192.0.2.1"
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
        mock_kick.assert_awaited_once_with("test@example.com", "John Doe", "en")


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
