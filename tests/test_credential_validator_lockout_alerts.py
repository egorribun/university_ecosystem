from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import nats.errors
import pytest
from fastapi import HTTPException, Request, status

from app.services.auth.credential_validator import CredentialValidator
from app.services.auth.known_devices import device_claim

_CLIENT_IP = "192.0.2.1"


def _validator(*, triggered: bool, claimed: bool = True) -> CredentialValidator:
    lock_until = datetime.now(UTC) + timedelta(minutes=10)
    lockout_service = MagicMock()
    lockout_service.register_failed_attempt = AsyncMock(
        return_value=(lock_until, triggered, 5)
    )
    lockout_service.claim_owner_alert = AsyncMock(return_value=claimed)
    lockout_service.release_owner_alert = AsyncMock()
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
    request = Request(
        {"type": "http", "method": "POST", "path": "/auth/login", "headers": []}
    )
    email = "unregistered@example.test"
    device = device_claim(None, request)

    with patch.object(
        validator, "_trigger_lockout_alert", new_callable=AsyncMock
    ) as send_alert:
        with pytest.raises(HTTPException) as caught:
            await validator._handle_invalid_user(email, request, "en", device)

    assert caught.value.status_code == status.HTTP_423_LOCKED
    validator.lockout_service.register_failed_attempt.assert_awaited_once_with(
        email, None, _CLIENT_IP, device
    )
    send_alert.assert_not_awaited()


@pytest.mark.asyncio
async def test_known_user_lockout_still_sends_alert() -> None:
    validator = _validator(triggered=True)
    request = Request(
        {"type": "http", "method": "POST", "path": "/auth/login", "headers": []}
    )
    email = "known@example.test"
    user = MagicMock()
    user.id = "user-id"
    user.full_name = "Known User"
    user.email_verified_at = datetime.now(UTC)
    device = device_claim(user, request)

    with patch.object(
        validator, "_trigger_lockout_alert", new_callable=AsyncMock
    ) as send_alert:
        with pytest.raises(HTTPException) as caught:
            await validator._handle_invalid_password(user, email, request, "en", device)

    assert caught.value.status_code == status.HTTP_423_LOCKED
    validator.lockout_service.register_failed_attempt.assert_awaited_once_with(
        email, user.id, _CLIENT_IP, device
    )
    send_alert.assert_awaited_once_with(email, user.full_name)
    validator.lockout_service.claim_owner_alert.assert_awaited_once_with(email, user.id)
    validator.lockout_service.release_owner_alert.assert_not_awaited()


@pytest.mark.asyncio
async def test_unverified_user_lockout_does_not_email_unverified_address() -> None:
    validator = _validator(triggered=True)
    request = Request(
        {"type": "http", "method": "POST", "path": "/auth/login", "headers": []}
    )
    email = "pending@example.test"
    user = MagicMock()
    user.id = "user-id"
    user.full_name = "Pending User"
    user.email_verified_at = None
    device = device_claim(user, request)

    with patch.object(
        validator, "_trigger_lockout_alert", new_callable=AsyncMock
    ) as send_alert:
        with pytest.raises(HTTPException) as caught:
            await validator._handle_invalid_password(user, email, request, "en", device)

    assert caught.value.status_code == status.HTTP_423_LOCKED
    validator.lockout_service.register_failed_attempt.assert_awaited_once_with(
        email, user.id, _CLIENT_IP, device
    )
    send_alert.assert_not_awaited()
    # No e-mail is possible, so the account's one e-mail stays unclaimed.
    validator.lockout_service.claim_owner_alert.assert_not_awaited()


def _verified_user() -> MagicMock:
    user = MagicMock()
    user.id = "user-id"
    user.full_name = "Known User"
    user.email_verified_at = datetime.now(UTC)
    return user


async def _fail(validator: CredentialValidator, *, known: bool) -> None:
    request = Request(
        {"type": "http", "method": "POST", "path": "/auth/login", "headers": []}
    )
    if known:
        user = _verified_user()
        await validator._handle_invalid_password(
            user, "known@example.test", request, "en", device_claim(user, request)
        )
    else:
        await validator._handle_invalid_user(
            "unregistered@example.test",
            request,
            "en",
            device_claim(None, request),
        )


@pytest.mark.asyncio
async def test_a_lock_within_the_cooldown_sends_no_second_email() -> None:
    validator = _validator(triggered=True, claimed=False)

    with patch.object(
        validator, "_trigger_lockout_alert", new_callable=AsyncMock
    ) as send_alert:
        with pytest.raises(HTTPException) as caught:
            await _fail(validator, known=True)

    assert caught.value.status_code == status.HTTP_423_LOCKED
    send_alert.assert_not_awaited()


async def _answer_during(
    failure: Exception, *, known: bool
) -> tuple[CredentialValidator, AsyncMock, tuple[int, str, dict[str, str] | None]]:
    """The public answer to the guess that starts a lock while publishing fails."""
    validator = _validator(triggered=True)
    with patch(
        "app.tasks.email.send_lockout_alert.kick", new=AsyncMock(side_effect=failure)
    ) as publish:
        with pytest.raises(HTTPException) as caught:
            await _fail(validator, known=known)
    error = caught.value
    return validator, publish, (error.status_code, error.detail, error.headers)


@pytest.mark.parametrize(
    "failure",
    [
        ConnectionError("broker unavailable"),
        TimeoutError(),
        nats.errors.NoServersError(),
        RuntimeError("NATS JetStream not available"),
    ],
    ids=["connection", "timeout", "nats", "jetstream"],
)
@pytest.mark.asyncio
async def test_a_broker_outage_does_not_show_which_accounts_exist(
    failure: Exception,
) -> None:
    with patch("app.services.auth.credential_validator.logger") as log:
        known_validator, publish, known = await _answer_during(failure, known=True)
        _, unpublished, unknown = await _answer_during(failure, known=False)

    assert known == unknown
    assert known[0] == status.HTTP_423_LOCKED
    publish.assert_awaited_once()
    unpublished.assert_not_awaited()
    # The claim is released, so the next lock sends the notice.
    known_validator.lockout_service.release_owner_alert.assert_awaited_once_with(
        "known@example.test"
    )
    log.warning.assert_called_once_with(
        "lockout_alert_not_queued", error_type=type(failure).__name__
    )


@pytest.mark.asyncio
async def test_an_unexpected_queueing_error_surfaces_and_releases_the_claim() -> None:
    validator = _validator(triggered=True)

    with patch.object(
        validator,
        "_trigger_lockout_alert",
        new=AsyncMock(side_effect=TypeError("not serialisable")),
    ):
        with pytest.raises(TypeError):
            await _fail(validator, known=True)

    validator.lockout_service.release_owner_alert.assert_awaited_once_with(
        "known@example.test"
    )


@pytest.mark.parametrize("known", [True, False])
@pytest.mark.asyncio
async def test_a_guess_decided_under_a_lock_leaves_only_the_locked_trace(
    known: bool,
) -> None:
    """A wrong password must look like a correct one that found the same lock."""
    validator = _validator(triggered=False)

    with patch(
        "app.services.auth.credential_validator.metrics.record_login_failure"
    ) as counted:
        with pytest.raises(HTTPException) as caught:
            await _fail(validator, known=known)

    assert caught.value.status_code == status.HTTP_423_LOCKED
    counted.assert_called_once_with(reason="locked")
    [audited] = validator.audit.log.call_args_list
    assert audited.args[0] == "auth.login.failure"
    assert audited.kwargs["reason"] == "locked"
    validator.lockout_service.claim_owner_alert.assert_not_awaited()


@pytest.mark.parametrize("known", [True, False])
@pytest.mark.asyncio
async def test_the_guess_that_starts_a_lock_is_counted_and_audited(
    known: bool,
) -> None:
    validator = _validator(triggered=True, claimed=False)

    with patch(
        "app.services.auth.credential_validator.metrics.record_login_failure"
    ) as counted:
        with pytest.raises(HTTPException) as caught:
            await _fail(validator, known=known)

    assert caught.value.status_code == status.HTTP_423_LOCKED
    counted.assert_called_once_with(reason="invalid_credentials")
    events = [call.args[0] for call in validator.audit.log.call_args_list]
    assert events == ["auth.login.failure", "auth.login.locked"]
