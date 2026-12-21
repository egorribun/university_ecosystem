from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import BackgroundTasks, HTTPException, Request, status

from app.services.auth.credential_validator import CredentialValidator

_CLIENT_IP = "192.0.2.1"


def _validator(
    *, triggered: bool, alert_owner: bool | None = None
) -> CredentialValidator:
    lock_until = datetime.now(UTC) + timedelta(minutes=10)
    lockout_service = MagicMock()
    lockout_service.register_failed_attempt = AsyncMock(
        return_value=(
            lock_until,
            triggered,
            5,
            triggered if alert_owner is None else alert_owner,
        )
    )
    lockout_service.format_duration.return_value = "10 minutes"
    lockout_service.get_lockout_message.return_value = ("Account locked", 600)
    session_manager = MagicMock()
    session_manager.extract_client_info.return_value = (_CLIENT_IP, "pytest")
    return CredentialValidator(
        uow=MagicMock(),
        user_repo=MagicMock(),
        profile_service=MagicMock(),
        lockout_service=lockout_service,
        audit=MagicMock(),
        session_manager=session_manager,
    )


@pytest.mark.asyncio
async def test_unknown_login_lockout_does_not_email_unverified_address() -> None:
    validator = _validator(triggered=True)
    request = MagicMock(spec=Request)
    email = "unregistered@example.test"

    with patch.object(
        validator, "_trigger_lockout_alert", new_callable=AsyncMock
    ) as send_alert:
        with pytest.raises(HTTPException) as caught:
            await validator._handle_invalid_user(
                email, request, "en", BackgroundTasks()
            )

    assert caught.value.status_code == status.HTTP_423_LOCKED
    validator.lockout_service.register_failed_attempt.assert_awaited_once_with(
        email, None, _CLIENT_IP
    )
    send_alert.assert_not_awaited()


@pytest.mark.asyncio
async def test_known_user_lockout_still_sends_alert() -> None:
    validator = _validator(triggered=True)
    request = MagicMock(spec=Request)
    email = "known@example.test"
    user = MagicMock()
    user.id = "user-id"
    user.full_name = "Known User"
    user.email_verified_at = datetime.now(UTC)

    with patch.object(
        validator, "_trigger_lockout_alert", new_callable=AsyncMock
    ) as send_alert:
        with pytest.raises(HTTPException) as caught:
            await validator._handle_invalid_password(
                user, email, request, "en", BackgroundTasks()
            )

    assert caught.value.status_code == status.HTTP_423_LOCKED
    validator.lockout_service.register_failed_attempt.assert_awaited_once_with(
        email, user.id, _CLIENT_IP
    )
    send_alert.assert_awaited_once_with(
        email,
        user.full_name,
        validator.lockout_service.register_failed_attempt.return_value[0],
        5,
        "en",
    )


@pytest.mark.asyncio
async def test_unverified_user_lockout_does_not_email_unverified_address() -> None:
    validator = _validator(triggered=True)
    request = MagicMock(spec=Request)
    email = "pending@example.test"
    user = MagicMock()
    user.id = "user-id"
    user.full_name = "Pending User"
    user.email_verified_at = None

    with patch.object(
        validator, "_trigger_lockout_alert", new_callable=AsyncMock
    ) as send_alert:
        with pytest.raises(HTTPException) as caught:
            await validator._handle_invalid_password(
                user, email, request, "en", BackgroundTasks()
            )

    assert caught.value.status_code == status.HTTP_423_LOCKED
    validator.lockout_service.register_failed_attempt.assert_awaited_once_with(
        email, user.id, _CLIENT_IP
    )
    send_alert.assert_not_awaited()


@pytest.mark.parametrize("triggered", [True, False])
@pytest.mark.asyncio
async def test_locked_answer_without_an_alert_sends_no_email(triggered: bool) -> None:
    """A later locked source, or a lock a parallel failure set, stays silent."""
    validator = _validator(triggered=triggered, alert_owner=False)
    request = MagicMock(spec=Request)
    user = MagicMock()
    user.id = "user-id"
    user.email_verified_at = datetime.now(UTC)

    with patch.object(
        validator, "_trigger_lockout_alert", new_callable=AsyncMock
    ) as send_alert:
        with pytest.raises(HTTPException) as caught:
            await validator._handle_invalid_password(
                user, "known@example.test", request, "en", BackgroundTasks()
            )

    assert caught.value.status_code == status.HTTP_423_LOCKED
    send_alert.assert_not_awaited()
    events = [call.args[0] for call in validator.audit.log.call_args_list]
    assert ("auth.login.locked" in events) is triggered


@pytest.mark.parametrize("triggered", [True, False])
@pytest.mark.asyncio
async def test_unknown_email_answers_locked_whoever_set_the_lock(
    triggered: bool,
) -> None:
    validator = _validator(triggered=triggered)

    with pytest.raises(HTTPException) as caught:
        await validator._handle_invalid_user(
            "unregistered@example.test",
            MagicMock(spec=Request),
            "en",
            BackgroundTasks(),
        )

    assert caught.value.status_code == status.HTTP_423_LOCKED
    events = [call.args[0] for call in validator.audit.log.call_args_list]
    assert ("auth.login.locked" in events) is triggered


@pytest.mark.parametrize("known", [True, False])
@pytest.mark.asyncio
async def test_a_wrong_password_is_counted_even_when_it_answers_locked(
    known: bool,
) -> None:
    """A delayed account answers 423 to every guess; they must stay visible."""
    validator = _validator(triggered=True, alert_owner=False)
    request = MagicMock(spec=Request)
    background = MagicMock(spec=BackgroundTasks)
    user = MagicMock()
    user.id = "user-id"
    user.email_verified_at = None

    with patch(
        "app.services.auth.credential_validator.metrics.record_login_failure"
    ) as counted:
        with pytest.raises(HTTPException) as caught:
            if known:
                await validator._handle_invalid_password(
                    user, "known@example.test", request, "en", background
                )
            else:
                await validator._handle_invalid_user(
                    "unregistered@example.test", request, "en", background
                )

    assert caught.value.status_code == status.HTTP_423_LOCKED
    counted.assert_called_once_with(reason="invalid_credentials")
    assert background.add_task.call_count == int(known)
