from __future__ import annotations

import logging
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import NamedTuple
from unittest.mock import AsyncMock, MagicMock, call, patch
from uuid import UUID

import pytest
from fastapi import HTTPException, status
from starlette.requests import Request

from app.auth.security import argon2_hasher
from app.services.auth.credential_validator import CredentialValidator
from app.services.auth.known_devices import device_claim
from tests.helpers.synthetic_credentials import make_test_password

_EMAIL = "member@example.test"
_CLIENT_IP = "192.0.2.10"
_USER_ID = UUID("00000000-0000-0000-0000-000000000042")
_LOCK_UNTIL = datetime(2030, 6, 15, 12, 0, tzinfo=UTC)
_VERIFIED_AT = datetime(2030, 1, 10, 9, 0, tzinfo=UTC)
_RETRY_AFTER = 240

_INVALID_CREDENTIALS_EN = "Could not validate credentials"
_INVALID_CREDENTIALS_RU = "Не удалось подтвердить учётные данные"
_ACCOUNT_LOCKED_EN = "Too many failed attempts. Sign-in is temporarily limited."
_ACCOUNT_LOCKED_RU = "Слишком много неудачных попыток входа. Вход временно ограничен."


class _Harness(NamedTuple):
    validator: CredentialValidator
    uow: AsyncMock
    profile_service: AsyncMock
    lockout_service: AsyncMock
    audit: MagicMock


def _make_request(
    *,
    accept_language: str | None = None,
    query_string: str = "",
) -> Request:
    headers: list[tuple[bytes, bytes]] = []
    if accept_language is not None:
        headers.append((b"accept-language", accept_language.encode("ascii")))
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/auth/login",
            "query_string": query_string.encode("ascii"),
            "headers": headers,
        }
    )


def _make_user(
    *,
    hashed_password: str,
    preferred_locale: str | None = None,
    email_verified_at: datetime | None = None,
    full_name: str = "Example Owner",
) -> SimpleNamespace:
    return SimpleNamespace(
        id=_USER_ID,
        tenant_id=None,
        mfa_epoch=0,
        preferred_locale=preferred_locale,
        hashed_password=hashed_password,
        full_name=full_name,
        email_verified_at=email_verified_at,
    )


def _build_harness(
    *,
    user: SimpleNamespace,
    lock_until: datetime | None = None,
    triggered: bool = False,
    attempts: int = 1,
    claimed: bool = True,
) -> _Harness:
    uow = AsyncMock()
    user_repo = AsyncMock()
    profile_service = AsyncMock()
    profile_service.get_auth_user_by_email.return_value = user

    lockout_service = AsyncMock()
    lockout_service.get_active_lockout.return_value = None
    lockout_service.register_failed_attempt.return_value = (
        lock_until,
        triggered,
        attempts,
    )
    lockout_service.claim_owner_alert.return_value = claimed
    lockout_service.get_lockout_message = MagicMock(
        return_value=("unused", _RETRY_AFTER)
    )

    audit = MagicMock()
    session_manager = MagicMock()
    session_manager.extract_client_info.return_value = (_CLIENT_IP, "browser-agent")

    validator = CredentialValidator(
        uow=uow,
        user_repo=user_repo,
        profile_service=profile_service,
        lockout_service=lockout_service,
        audit=audit,
        session_manager=session_manager,
    )
    return _Harness(
        validator=validator,
        uow=uow,
        profile_service=profile_service,
        lockout_service=lockout_service,
        audit=audit,
    )


@pytest.fixture(scope="module")
def stored_credentials() -> tuple[str, str]:
    secret_value = make_test_password()
    return secret_value, argon2_hasher.hash(secret_value)


@pytest.mark.asyncio
async def test_wrong_password_uses_request_header_locale_without_user_preference(
    stored_credentials: tuple[str, str],
) -> None:
    real_value, stored_hash = stored_credentials
    wrong_value = make_test_password(excluding=(real_value,))
    user = _make_user(hashed_password=stored_hash, preferred_locale=None)
    request = _make_request(accept_language="ru")
    harness = _build_harness(user=user)

    with patch(
        "app.services.auth.credential_validator.metrics.record_login_failure"
    ) as record_failure:
        with pytest.raises(HTTPException) as caught:
            await harness.validator.validate_credentials(
                f"  {_EMAIL.upper()} ", wrong_value, request, "en"
            )

    error = caught.value
    assert error.status_code == status.HTTP_401_UNAUTHORIZED
    assert error.detail == _INVALID_CREDENTIALS_RU
    assert error.headers == {"WWW-Authenticate": "Bearer"}
    harness.profile_service.get_auth_user_by_email.assert_awaited_once_with(_EMAIL)
    harness.uow.commit.assert_awaited_once()
    harness.lockout_service.register_failed_attempt.assert_awaited_once_with(
        _EMAIL, _USER_ID, _CLIENT_IP, device_claim(user, request)
    )
    assert harness.audit.log.call_args_list == [
        call(
            "auth.login.failure",
            request,
            level=logging.WARNING,
            user_id=_USER_ID,
            reason="invalid_credentials",
        )
    ]
    record_failure.assert_called_once_with(reason="invalid_credentials")


@pytest.mark.asyncio
async def test_wrong_password_triggering_lockout_uses_request_header_locale(
    stored_credentials: tuple[str, str],
) -> None:
    real_value, stored_hash = stored_credentials
    wrong_value = make_test_password(excluding=(real_value,))
    user = _make_user(
        hashed_password=stored_hash,
        preferred_locale=None,
        email_verified_at=_VERIFIED_AT,
    )
    request = _make_request(accept_language="ru")
    harness = _build_harness(
        user=user, lock_until=_LOCK_UNTIL, triggered=True, attempts=5
    )

    with (
        patch(
            "app.services.auth.credential_validator.metrics.record_login_failure"
        ) as record_failure,
        patch(
            "app.tasks.email.send_lockout_alert.kick", new_callable=AsyncMock
        ) as send_alert,
    ):
        with pytest.raises(HTTPException) as caught:
            await harness.validator.validate_credentials(
                _EMAIL, wrong_value, request, "en"
            )

    error = caught.value
    assert error.status_code == status.HTTP_423_LOCKED
    assert error.detail == _ACCOUNT_LOCKED_RU
    assert error.headers == {"Retry-After": str(_RETRY_AFTER)}
    harness.lockout_service.get_lockout_message.assert_called_once_with(
        "ru", _LOCK_UNTIL
    )
    harness.lockout_service.claim_owner_alert.assert_awaited_once_with(_EMAIL, _USER_ID)
    send_alert.assert_awaited_once_with(_EMAIL, "Example Owner")
    assert harness.audit.log.call_args_list == [
        call(
            "auth.login.failure",
            request,
            level=logging.WARNING,
            user_id=_USER_ID,
            reason="invalid_credentials",
        ),
        call(
            "auth.login.locked",
            request,
            level=logging.WARNING,
            user_id=_USER_ID,
            reason="lockout",
            until=_LOCK_UNTIL.isoformat(),
        ),
    ]
    record_failure.assert_called_once_with(reason="invalid_credentials")


@pytest.mark.asyncio
async def test_wrong_password_uses_query_param_locale_over_user_preference(
    stored_credentials: tuple[str, str],
) -> None:
    real_value, stored_hash = stored_credentials
    wrong_value = make_test_password(excluding=(real_value,))
    user = _make_user(hashed_password=stored_hash, preferred_locale="en")
    request = _make_request(accept_language="en", query_string="lang=ru")
    harness = _build_harness(user=user)

    with patch(
        "app.services.auth.credential_validator.metrics.record_login_failure"
    ) as record_failure:
        with pytest.raises(HTTPException) as caught:
            await harness.validator.validate_credentials(
                _EMAIL, wrong_value, request, "en"
            )

    error = caught.value
    assert error.status_code == status.HTTP_401_UNAUTHORIZED
    assert error.detail == _INVALID_CREDENTIALS_RU
    assert error.headers == {"WWW-Authenticate": "Bearer"}
    record_failure.assert_called_once_with(reason="invalid_credentials")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    (
        "user_locale",
        "accept_language",
        "starts_lock",
        "expected_status",
        "expected_detail",
        "expected_headers",
    ),
    [
        (
            "ru",
            "en",
            False,
            status.HTTP_401_UNAUTHORIZED,
            _INVALID_CREDENTIALS_RU,
            {"WWW-Authenticate": "Bearer"},
        ),
        (
            "en",
            "ru",
            False,
            status.HTTP_401_UNAUTHORIZED,
            _INVALID_CREDENTIALS_EN,
            {"WWW-Authenticate": "Bearer"},
        ),
        (
            "ru",
            "en",
            True,
            status.HTTP_423_LOCKED,
            _ACCOUNT_LOCKED_RU,
            {"Retry-After": str(_RETRY_AFTER)},
        ),
        (
            "en",
            "ru",
            True,
            status.HTTP_423_LOCKED,
            _ACCOUNT_LOCKED_EN,
            {"Retry-After": str(_RETRY_AFTER)},
        ),
    ],
)
async def test_wrong_password_uses_user_preference_over_accept_language(
    stored_credentials: tuple[str, str],
    user_locale: str,
    accept_language: str,
    starts_lock: bool,
    expected_status: int,
    expected_detail: str,
    expected_headers: dict[str, str],
) -> None:
    real_value, stored_hash = stored_credentials
    wrong_value = make_test_password(excluding=(real_value,))
    user = _make_user(
        hashed_password=stored_hash,
        preferred_locale=user_locale,
        email_verified_at=None,
    )
    request = _make_request(accept_language=accept_language)
    harness = _build_harness(
        user=user,
        lock_until=_LOCK_UNTIL if starts_lock else None,
        triggered=starts_lock,
        attempts=5 if starts_lock else 1,
    )

    with (
        patch("app.services.auth.credential_validator.metrics.record_login_failure"),
        patch(
            "app.tasks.email.send_lockout_alert.kick", new_callable=AsyncMock
        ) as send_alert,
    ):
        with pytest.raises(HTTPException) as caught:
            await harness.validator.validate_credentials(
                _EMAIL, wrong_value, request, accept_language
            )

    error = caught.value
    assert error.status_code == expected_status
    assert error.detail == expected_detail
    assert error.headers == expected_headers
    send_alert.assert_not_awaited()
    harness.lockout_service.claim_owner_alert.assert_not_awaited()
    if starts_lock:
        harness.lockout_service.get_lockout_message.assert_called_once_with(
            user_locale, _LOCK_UNTIL
        )


@pytest.mark.asyncio
async def test_wrong_password_defaults_to_english_when_no_locale_hint_is_present(
    stored_credentials: tuple[str, str],
) -> None:
    real_value, stored_hash = stored_credentials
    wrong_value = make_test_password(excluding=(real_value,))
    user = _make_user(hashed_password=stored_hash, preferred_locale=None)
    request = _make_request()
    harness = _build_harness(user=user)

    with patch("app.services.auth.credential_validator.metrics.record_login_failure"):
        with pytest.raises(HTTPException) as caught:
            await harness.validator.validate_credentials(
                _EMAIL, wrong_value, request, "ru"
            )

    error = caught.value
    assert error.status_code == status.HTTP_401_UNAUTHORIZED
    assert error.detail == _INVALID_CREDENTIALS_EN
    assert error.headers == {"WWW-Authenticate": "Bearer"}


@pytest.mark.asyncio
async def test_handle_invalid_password_lockout_preserves_supplied_locale(
    stored_credentials: tuple[str, str],
) -> None:
    _, stored_hash = stored_credentials
    user = _make_user(
        hashed_password=stored_hash,
        preferred_locale="en",
        email_verified_at=None,
    )
    request = _make_request(accept_language="en")
    harness = _build_harness(
        user=user, lock_until=_LOCK_UNTIL, triggered=True, attempts=5
    )

    with (
        patch("app.services.auth.credential_validator.metrics.record_login_failure"),
        patch(
            "app.tasks.email.send_lockout_alert.kick", new_callable=AsyncMock
        ) as send_alert,
    ):
        with pytest.raises(HTTPException) as caught:
            await harness.validator._handle_invalid_password(
                user, _EMAIL, request, "ru"
            )

    error = caught.value
    assert error.status_code == status.HTTP_423_LOCKED
    assert error.detail == _ACCOUNT_LOCKED_RU
    assert error.headers == {"Retry-After": str(_RETRY_AFTER)}
    harness.lockout_service.get_lockout_message.assert_called_once_with(
        "ru", _LOCK_UNTIL
    )
    harness.lockout_service.claim_owner_alert.assert_not_awaited()
    send_alert.assert_not_awaited()


@pytest.mark.asyncio
async def test_handle_invalid_password_returns_exact_challenge_header(
    stored_credentials: tuple[str, str],
) -> None:
    _, stored_hash = stored_credentials
    user = _make_user(hashed_password=stored_hash, preferred_locale="en")
    request = _make_request(accept_language="en")
    harness = _build_harness(user=user)

    with patch(
        "app.services.auth.credential_validator.metrics.record_login_failure"
    ) as record_failure:
        with pytest.raises(HTTPException) as caught:
            await harness.validator._handle_invalid_password(
                user, _EMAIL, request, "ru"
            )

    error = caught.value
    assert error.status_code == status.HTTP_401_UNAUTHORIZED
    assert error.detail == _INVALID_CREDENTIALS_RU
    assert error.headers == {"WWW-Authenticate": "Bearer"}
    record_failure.assert_called_once_with(reason="invalid_credentials")


@pytest.mark.asyncio
async def test_handle_invalid_password_concurrent_lock_uses_only_request_locale(
    stored_credentials: tuple[str, str],
) -> None:
    _, stored_hash = stored_credentials
    user = _make_user(
        hashed_password=stored_hash,
        preferred_locale="ru",
        email_verified_at=_VERIFIED_AT,
    )
    request = _make_request(accept_language="en")
    harness = _build_harness(
        user=user, lock_until=_LOCK_UNTIL, triggered=False, attempts=6
    )

    with patch(
        "app.services.auth.credential_validator.metrics.record_login_failure"
    ) as record_failure:
        with pytest.raises(HTTPException) as caught:
            await harness.validator._handle_invalid_password(
                user, _EMAIL, request, "ru"
            )

    error = caught.value
    assert error.status_code == status.HTTP_423_LOCKED
    assert error.detail == _ACCOUNT_LOCKED_EN
    assert error.headers == {"Retry-After": str(_RETRY_AFTER)}
    harness.lockout_service.get_lockout_message.assert_called_once_with(
        "en", _LOCK_UNTIL
    )
    assert harness.audit.log.call_args_list == [
        call(
            "auth.login.failure",
            request,
            level=logging.WARNING,
            user_id=_USER_ID,
            reason="locked",
            extra={"lock_until": _LOCK_UNTIL.isoformat()},
        )
    ]
    record_failure.assert_called_once_with(reason="locked")
    harness.lockout_service.claim_owner_alert.assert_not_awaited()
