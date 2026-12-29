"""Collaborator-contract tests for the password-reset flow of ``AuthService``.

The reset flow is a security boundary: lock ordering, locale propagation,
session revocation scope and rate-limit parameters are all part of its
contract, so each is pinned here through the collaborators the service drives.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, call, patch
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import BackgroundTasks, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient
from pydantic import BaseModel, Field

import app.api.validation as validation_module
import app.auth.security as security_module
import app.services.auth_service as auth_module
from app.core.exceptions.handlers import (
    http_exception_handler,
    safe_request_validation_exception_handler,
)
from app.core.localization import translate
from app.schemas.identity import ForgotPasswordIn, ResetPasswordIn
from app.services.auth_service import (
    AuthService,
    _password_reset_rate_limit_identifier,
)

_LOCALE = "ru"
_TOKEN_DIGEST = "digest-of-token"  # pragma: allowlist secret
_NEW_PASSWORD = "new-password-888"  # pragma: allowlist secret
_EXPIRED_KEY = "errors.password.invalid_or_expired_link"


class _CountIn(BaseModel):
    count: int
    name: str = Field(min_length=3)


class _AsyncDatabase:
    """Minimal awaitable-``execute`` session so the production branch is taken."""

    def __init__(self) -> None:
        self.statements: list[Any] = []

    async def execute(self, statement: Any) -> None:
        self.statements.append(statement)


def _request() -> MagicMock:
    request = MagicMock(spec=Request)
    request.state = MagicMock()
    request.headers = {"accept-language": "en"}
    return request


def _service(*, db: object | None = None) -> AuthService:
    auth_repo = MagicMock()
    auth_repo.db = db if db is not None else MagicMock(execute=AsyncMock())
    auth_repo.mark_password_reset_token_used = AsyncMock()
    auth_repo.invalidate_all_user_password_reset_tokens = AsyncMock()
    uow = MagicMock()
    uow.__aenter__.return_value = uow
    uow.__aexit__.return_value = None
    uow.commit = AsyncMock()
    uow.rollback = AsyncMock()
    user_repo = MagicMock()
    user_repo.update = AsyncMock()
    return AuthService(
        audit=MagicMock(),
        auth_repo=auth_repo,
        user_repo=user_repo,
        session_repo=MagicMock(),
        uow=uow,
    )


def _record(
    user_id: uuid.UUID, *, expires_in: timedelta = timedelta(minutes=10)
) -> SimpleNamespace:
    return SimpleNamespace(
        id=7, user_id=user_id, expires_at=datetime.now(UTC) + expires_in
    )


def _user(user_id: uuid.UUID, **attributes: Any) -> SimpleNamespace:
    return SimpleNamespace(id=user_id, is_active=True, **attributes)


@pytest.fixture(autouse=True)
def _reset_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> list[tuple[str, dict[str, Any]]]:
    """Force the reset locale and spy on the translation lookups."""

    monkeypatch.setattr(auth_module, "resolve_locale", lambda **_: _LOCALE)
    monkeypatch.setattr(auth_module, "_hash_token", lambda _: _TOKEN_DIGEST)
    monkeypatch.setattr(
        security_module, "validate_password_hibp", AsyncMock(return_value=None)
    )
    monkeypatch.setattr(
        auth_module, "get_password_hash", AsyncMock(return_value="new-hash")
    )
    lookups: list[tuple[str, dict[str, Any]]] = []
    real_translate = validation_module.translate

    def _spy(message_key: str, **kwargs: Any) -> str:
        lookups.append((message_key, kwargs))
        return real_translate(message_key, **kwargs)

    monkeypatch.setattr(validation_module, "translate", _spy)
    return lookups


async def test_reset_error_instance_omits_untrusted_host_and_query_token() -> None:
    query_marker = f"synthetic-reset-query-{uuid.uuid4().hex}"
    reset_path = "/api/v1/users/password/reset"
    request = Request(
        {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "https",
            "server": ("reset-attacker.invalid", 443),
            "client": ("127.0.0.1", 12345),
            "root_path": "",
            "path": reset_path,
            "raw_path": reset_path.encode(),
            "query_string": f"token={query_marker}".encode(),
            "headers": [
                (b"host", b"reset-attacker.invalid"),
                (b"accept-language", b"en"),
            ],
        }
    )

    response = await http_exception_handler(
        request, HTTPException(status_code=400, detail="Invalid reset request")
    )
    problem = json.loads(response.body)
    response_text = response.body.decode()
    is_safe = (
        response.status_code == 400
        and problem.get("instance") == reset_path
        and query_marker not in response_text
        and "reset-attacker.invalid" not in response_text
    )

    assert is_safe


def test_reset_request_validation_does_not_echo_token_input() -> None:
    token_marker = f"synthetic-reset-body-{uuid.uuid4().hex}"
    test_app = FastAPI()
    test_app.add_exception_handler(
        RequestValidationError, safe_request_validation_exception_handler
    )

    @test_app.post("/api/v1/password/reset")
    async def reset_endpoint(payload: ResetPasswordIn) -> dict[str, bool]:
        return {"accepted": True}

    response = TestClient(test_app).post(
        "/api/v1/password/reset", json={"token": token_marker}
    )
    payload = response.json()
    errors = payload.get("detail", [])
    is_safe = (
        response.status_code == 422
        and token_marker not in response.text
        and bool(errors)
        and set(errors[0]) == {"loc", "msg", "type"}
        and errors[0]["loc"] == ["body", "password"]
        and isinstance(errors[0]["msg"], str)
        and isinstance(errors[0]["type"], str)
    )

    assert is_safe


def test_forgot_password_validation_does_not_echo_email_input() -> None:
    email_marker = f"synthetic-forgot-email-{uuid.uuid4().hex}"
    test_app = FastAPI()
    test_app.add_exception_handler(
        RequestValidationError, safe_request_validation_exception_handler
    )

    @test_app.post("/api/v1/password/forgot")
    async def forgot_endpoint(payload: ForgotPasswordIn) -> dict[str, bool]:
        return {"accepted": True}

    response = TestClient(test_app).post(
        "/api/v1/password/forgot", json={"email": email_marker}
    )
    payload = response.json()
    errors = payload.get("detail", [])
    is_safe = (
        response.status_code == 422
        and email_marker not in response.text
        and bool(errors)
        and set(errors[0]) == {"loc", "msg", "type"}
        and errors[0]["loc"] == ["body", "email"]
        and isinstance(errors[0]["msg"], str)
        and isinstance(errors[0]["type"], str)
    )

    assert is_safe


def test_other_validation_errors_omit_the_submitted_input() -> None:
    marker = f"synthetic-profile-input-{uuid.uuid4().hex}"
    test_app = FastAPI()
    test_app.add_exception_handler(
        RequestValidationError, safe_request_validation_exception_handler
    )

    @test_app.post("/api/v1/profile")
    async def update_profile(payload: _CountIn) -> dict[str, bool]:
        return {"accepted": True}

    response = TestClient(test_app).post(
        "/api/v1/profile", json={"count": marker, "name": "ab", "note": marker}
    )
    errors = {tuple(error["loc"]): error for error in response.json()["detail"]}

    assert response.status_code == 422
    assert marker not in response.text
    # Each issue keeps what a client maps to its field: type, loc, msg, ctx.
    assert set(errors[("body", "count")]) == {"type", "loc", "msg"}
    assert errors[("body", "count")]["type"] == "int_parsing"
    assert errors[("body", "name")]["ctx"] == {"min_length": 3}
    assert set(errors[("body", "name")]) == {"type", "loc", "msg", "ctx"}


@pytest.mark.asyncio(loop_scope="session")
@pytest.mark.parametrize(
    ("path", "fields", "missing"),
    [
        ("/auth/login/json", {}, "email"),
        ("/auth/register", {"full_name": "Validation Test"}, "email"),
    ],
    ids=["login", "register"],
)
async def test_app_validation_errors_do_not_echo_a_submitted_credential(
    async_client: Any, path: str, fields: dict[str, str], missing: str
) -> None:
    """A missing field's ``input`` is the whole body, credential included."""
    marker = f"synthetic-credential-{uuid.uuid4().hex}"
    body = {**fields, "password": marker}

    response = await async_client.post(path, json=body)
    errors = response.json()["detail"]

    assert response.status_code == 422
    assert marker not in response.text
    assert {"loc": ["body", missing], "msg": "Field required", "type": "missing"} in (
        errors
    )
    assert all("input" not in error for error in errors)


def test_production_app_registers_password_reset_validation_handler() -> None:
    from app.main import app

    assert (
        app.exception_handlers[RequestValidationError]
        is safe_request_validation_exception_handler
    )


async def test_reset_success_pins_locks_arguments_and_revocation_scope(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Every collaborator receives exactly the documented lock/scope arguments."""

    user_id = uuid.uuid4()
    db = _AsyncDatabase()
    service = _service(db=db)
    record = _record(user_id)
    service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[record, record]
    )
    service.user_repo.get = AsyncMock(return_value=_user(user_id, mfa_epoch=3))
    revoke = AsyncMock(return_value=5)
    monkeypatch.setattr(auth_module, "revoke_sessions_matching", revoke)
    request = _request()

    await service.perform_password_reset("opaque-token", _NEW_PASSWORD, request)

    assert service.auth_repo.get_valid_password_reset_token.await_args_list == [
        call(_TOKEN_DIGEST, with_for_update=False),
        call(_TOKEN_DIGEST, with_for_update=True),
    ]
    service.user_repo.get.assert_awaited_once_with(user_id, with_for_update=True)
    security_module.validate_password_hibp.assert_awaited_once_with(
        _NEW_PASSWORD, locale=_LOCALE
    )
    auth_module.get_password_hash.assert_awaited_once_with(
        _NEW_PASSWORD, locale=_LOCALE
    )
    service.user_repo.update.assert_awaited_once_with(
        user_id, {"hashed_password": "new-hash", "mfa_epoch": 4}
    )
    cleanup_statements = (
        (
            auth_module.models.MfaChallenge,
            "DELETE FROM mfa_challenges WHERE mfa_challenges.user_id = :user_id_1",
        ),
        (
            auth_module.models.TrustedDevice,
            "DELETE FROM trusted_devices WHERE trusted_devices.user_id = :user_id_1",
        ),
        (
            auth_module.models.MfaTotpEnrollment,
            "DELETE FROM mfa_totp_enrollments WHERE "
            "mfa_totp_enrollments.user_id = :user_id_1 AND "
            "mfa_totp_enrollments.confirmed_at IS NULL AND "
            "mfa_totp_enrollments.revoked_at IS NULL",
        ),
    )
    assert len(db.statements) == len(cleanup_statements)
    for statement, (model, expected_sql) in zip(
        db.statements, cleanup_statements, strict=True
    ):
        assert statement.table.name == model.__tablename__
        compiled = statement.compile()
        assert str(compiled) == expected_sql
        assert compiled.params == {"user_id_1": user_id}

    revoke.assert_awaited_once()
    assert revoke.await_args.kwargs["db"] is db
    assert revoke.await_args.kwargs["lock_rows"] is True
    whereclause = revoke.await_args.kwargs["whereclause"]
    compiled = whereclause.compile()
    assert str(compiled) == (
        "active_sessions.user_id = :user_id_1 AND active_sessions.revoked_at IS NULL"
    )
    assert compiled.params == {"user_id_1": user_id}

    service.auth_repo.mark_password_reset_token_used.assert_awaited_once_with(7)
    service.auth_repo.invalidate_all_user_password_reset_tokens.assert_awaited_once_with(
        user_id
    )
    service.audit.log.assert_called_once_with(
        "password.reset.completed",
        request,
        user_id=user_id,
        reason="completed",
        extra={"revoked_sessions": 5, "mfa_epoch": 4},
    )


async def test_reset_without_epoch_attribute_starts_from_zero(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A user lacking ``mfa_epoch`` rotates to 1."""

    user_id = uuid.uuid4()
    service = _service()
    record = _record(user_id)
    service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[record, record]
    )
    service.user_repo.get = AsyncMock(return_value=_user(user_id))
    monkeypatch.setattr(
        auth_module, "revoke_sessions_matching", AsyncMock(return_value=0)
    )
    request = _request()

    await service.perform_password_reset("opaque-token", _NEW_PASSWORD, request)

    service.user_repo.update.assert_awaited_once_with(
        user_id, {"hashed_password": "new-hash", "mfa_epoch": 1}
    )
    service.audit.log.assert_called_once_with(
        "password.reset.completed",
        request,
        user_id=user_id,
        reason="completed",
        extra={"revoked_sessions": 0, "mfa_epoch": 1},
    )


async def test_reset_hibp_value_error_is_reported_with_locale_and_reason(
    _reset_environment: list[tuple[str, dict[str, Any]]],
) -> None:
    """A rejected password surfaces a localized 400 that carries the reason."""

    user_id = uuid.uuid4()
    service = _service()
    record = _record(user_id)
    service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[record, record]
    )
    service.user_repo.get = AsyncMock(return_value=_user(user_id, mfa_epoch=0))
    service.uow.rollback = AsyncMock()
    security_module.validate_password_hibp.side_effect = ValueError("pwned-password")

    with pytest.raises(HTTPException) as exc:
        await service.perform_password_reset("opaque-token", _NEW_PASSWORD, _request())

    assert exc.value.status_code == 400
    assert _reset_environment == [
        (
            "errors.common.bad_request",
            {"locale": _LOCALE, "reason": "pwned-password"},
        )
    ]
    # The localized template carries the reason, with no unfilled slot left.
    assert exc.value.detail == translate(
        "errors.common.bad_request", locale=_LOCALE, reason="pwned-password"
    )
    assert exc.value.detail.endswith(": pwned-password")
    assert "{" not in exc.value.detail
    service.user_repo.update.assert_not_awaited()
    service.uow.rollback.assert_called_once_with()


async def _reset_and_capture(service: AuthService) -> HTTPException:
    with pytest.raises(HTTPException) as exc:
        await service.perform_password_reset("opaque-token", _NEW_PASSWORD, _request())
    return exc.value


async def test_reset_unknown_token_is_reported_in_request_locale(
    _reset_environment: list[tuple[str, dict[str, Any]]],
) -> None:
    service = _service()
    service.auth_repo.get_valid_password_reset_token = AsyncMock(return_value=None)

    error = await _reset_and_capture(service)

    assert error.status_code == 400
    assert _reset_environment == [(_EXPIRED_KEY, {"locale": _LOCALE})]
    assert error.detail == translate(_EXPIRED_KEY, locale=_LOCALE)


async def test_reset_token_expired_at_discovery_is_reported_in_request_locale(
    _reset_environment: list[tuple[str, dict[str, Any]]],
) -> None:
    user_id = uuid.uuid4()
    service = _service()
    service.auth_repo.get_valid_password_reset_token = AsyncMock(
        return_value=_record(user_id, expires_in=timedelta(minutes=-1))
    )

    error = await _reset_and_capture(service)

    assert error.status_code == 400
    assert _reset_environment == [(_EXPIRED_KEY, {"locale": _LOCALE})]
    assert error.detail == translate(_EXPIRED_KEY, locale=_LOCALE)


async def test_reset_token_consumed_while_waiting_for_lock_is_reported_in_locale(
    _reset_environment: list[tuple[str, dict[str, Any]]],
) -> None:
    user_id = uuid.uuid4()
    service = _service()
    service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[_record(user_id), None]
    )
    service.user_repo.get = AsyncMock(return_value=_user(user_id, mfa_epoch=0))

    error = await _reset_and_capture(service)

    assert error.status_code == 400
    assert _reset_environment == [(_EXPIRED_KEY, {"locale": _LOCALE})]
    assert error.detail == translate(_EXPIRED_KEY, locale=_LOCALE)


async def test_reset_token_expired_while_waiting_for_lock_is_reported_in_locale(
    _reset_environment: list[tuple[str, dict[str, Any]]],
) -> None:
    user_id = uuid.uuid4()
    service = _service()
    service.auth_repo.get_valid_password_reset_token = AsyncMock(
        side_effect=[
            _record(user_id),
            _record(user_id, expires_in=timedelta(minutes=-1)),
        ]
    )
    service.user_repo.get = AsyncMock(return_value=_user(user_id, mfa_epoch=0))

    error = await _reset_and_capture(service)

    assert error.status_code == 400
    assert _reset_environment == [(_EXPIRED_KEY, {"locale": _LOCALE})]
    assert error.detail == translate(_EXPIRED_KEY, locale=_LOCALE)


async def test_initiate_reset_rate_limits_the_canonical_address() -> None:
    """The limiter receives the HMAC bucket of the normalized email and the policy."""

    service = _service()
    service.user_repo.get_by_email = AsyncMock(return_value=None)
    strategy = object()
    limiter = AsyncMock()

    with (
        patch("app.core.ratelimit.enforce_rate_limit", new=limiter),
        patch("app.core.ratelimit.get_default_strategy", return_value=strategy) as pick,
        patch("asyncio.sleep", new=AsyncMock()),
    ):
        await service.initiate_password_reset(
            "  Person@Example.COM ", _request(), BackgroundTasks()
        )

    limiter.assert_awaited_once_with(
        identifier=_password_reset_rate_limit_identifier("person@example.com"),
        limit=3,
        window_seconds=3600,
        strategy=strategy,
    )
    pick.assert_called_once_with("email")
    service.user_repo.get_by_email.assert_awaited_once_with("person@example.com")


def test_rate_limit_identifier_is_a_domain_separated_hmac_of_the_canonical_email(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Pin the exact keyed digest so the bucket is stable across releases."""

    monkeypatch.setattr(auth_module, "_token_hmac_secret", lambda: "sécret")
    expected = hmac.new(
        "sécret".encode(),
        b"password-reset-rate-limit-v1\x1f" + "üser@example.com".encode(),
        hashlib.sha256,
    ).hexdigest()

    assert (
        _password_reset_rate_limit_identifier(" ÜSER@Example.com ")
        == f"password-reset:{expected}"
    )


async def test_reset_link_uses_configured_origin_not_request_host_headers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Host/forwarded-host input must not poison emailed password-reset links."""

    user_id = uuid.uuid4()
    service = _service()
    service.user_repo.get_by_email = AsyncMock(
        return_value=SimpleNamespace(
            id=user_id,
            email="student@example.edu",
            full_name="Student",
        )
    )
    service.auth_repo.create_password_reset_token = AsyncMock()
    request = _request()
    request.headers = {
        "accept-language": "en",
        "host": "attacker.example",
        "x-forwarded-host": "attacker.example",
        "forwarded": "host=attacker.example;proto=https",
    }
    background_tasks = MagicMock(spec=BackgroundTasks)

    # Per-test signing markers are ephemeral, test-local values.
    hmac_material = uuid.uuid4().hex
    app_material = uuid.uuid4().hex

    monkeypatch.setattr(
        auth_module,
        "settings",
        SimpleNamespace(
            token_hmac_secret=hmac_material,
            environment="testing",
            secret_key=app_material,
            app_base_url_clean="https://portal.example.edu/app",
        ),
    )
    monkeypatch.setattr("app.core.ratelimit.enforce_rate_limit", AsyncMock())
    monkeypatch.setattr("app.core.ratelimit.get_default_strategy", lambda _: object())
    reset_token = f"synthetic-{uuid.uuid4().hex}"
    monkeypatch.setattr(auth_module.secrets, "token_urlsafe", lambda _: reset_token)

    with patch("asyncio.sleep", new=AsyncMock()):
        await service.initiate_password_reset(
            "student@example.edu", request, background_tasks
        )

    from app.tasks.email import _open_auth_email_link

    sealed_link = background_tasks.add_task.call_args.args[2]
    assert background_tasks.add_task.call_args.kwargs["encrypted_link"] is True
    reset_link = _open_auth_email_link(sealed_link, hmac_material)
    parsed_link = urlsplit(reset_link)
    assert parsed_link.scheme == "https"
    assert parsed_link.netloc == "portal.example.edu"
    assert parsed_link.path == "/app/reset-password"
    assert parsed_link.query == ""
    assert parse_qs(parsed_link.fragment) == {"token": [reset_token]}


async def test_initiate_reset_seals_utc_expiry_queues_email_and_logs_initiation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import logging

    frozen_now = datetime(2030, 5, 10, 8, 30, tzinfo=UTC)

    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz: Any = None) -> datetime:
            return frozen_now if tz is None else frozen_now.astimezone(tz)

    expected_expiry = datetime(2030, 5, 10, 9, 15, tzinfo=UTC)
    user_id = uuid.uuid4()
    service = _service()
    service.user_repo.get_by_email = AsyncMock(
        return_value=SimpleNamespace(
            id=user_id,
            email="student@example.edu",
            full_name="Student Name",
        )
    )
    service.auth_repo.create_password_reset_token = AsyncMock()
    request = _request()
    background_tasks = MagicMock(spec=BackgroundTasks)
    hmac_material = "reset-signing-material-for-contract-test"
    unused_fallback = "unused-fallback-material"
    monkeypatch.setattr(auth_module, "datetime", FrozenDateTime)
    monkeypatch.setattr(
        auth_module,
        "settings",
        SimpleNamespace(
            token_hmac_secret=hmac_material,
            environment="testing",
            secret_key=unused_fallback,
            app_base_url_clean="https://portal.example.edu",
        ),
    )
    monkeypatch.setattr("app.core.ratelimit.enforce_rate_limit", AsyncMock())
    monkeypatch.setattr("app.core.ratelimit.get_default_strategy", lambda _: object())
    monkeypatch.setattr(auth_module.secrets, "token_urlsafe", lambda _: "part1/part2")
    seal_mock = MagicMock(return_value="sealed-payload")
    monkeypatch.setattr(auth_module, "seal_auth_email_link", seal_mock)

    with (
        patch("time.perf_counter", side_effect=[1.0, 1.2]),
        patch("asyncio.sleep", new=AsyncMock()),
    ):
        await service.initiate_password_reset(
            "student@example.edu", request, background_tasks
        )

    create_kwargs = service.auth_repo.create_password_reset_token.await_args.kwargs
    assert create_kwargs["expires_at"] == expected_expiry
    assert create_kwargs["expires_at"].tzinfo is UTC
    seal_mock.assert_called_once_with(
        "https://portal.example.edu/reset-password#token=part1%2Fpart2",
        expected_expiry,
        hmac_material,
    )
    background_tasks.add_task.assert_called_once_with(
        auth_module.send_auth_email.kick,
        "student@example.edu",
        "sealed-payload",
        "Student Name",
        _LOCALE,
        encrypted_link=True,
    )
    service.audit.log.assert_called_once_with(
        "password.reset.initiated",
        request,
        user_id=user_id,
        reason="initiated",
    )

    service.audit.log.reset_mock()
    background_tasks.add_task.reset_mock()
    service.user_repo.get_by_email = AsyncMock(return_value=None)
    with (
        patch("time.perf_counter", side_effect=[1.0, 1.2]),
        patch("asyncio.sleep", new=AsyncMock()),
    ):
        await service.initiate_password_reset(
            "nobody@example.edu", request, background_tasks
        )

    background_tasks.add_task.assert_not_called()
    service.audit.log.assert_called_once_with(
        "password.reset.initiated",
        request,
        level=logging.WARNING,
        reason="user_not_found",
    )


@pytest.mark.parametrize(
    ("environment", "ticks", "expected_sleep"),
    [
        ("testing", [10.0, 10.2], 0.3),
        ("testing", [10.0, 10.5], None),
        ("TESTING", [10.0, 10.2], 0.3),
        ("production", [10.0, 10.2], 0.3),
        ("production", [10.0, 10.5], None),
    ],
    ids=[
        "testing-budget",
        "testing-exact-zero",
        "uppercase-env",
        "prod-budget",
        "exact-zero",
    ],
)
async def test_initiate_reset_normalizes_timing_budget_in_finally(
    monkeypatch: pytest.MonkeyPatch,
    environment: str,
    ticks: list[float],
    expected_sleep: float | None,
) -> None:
    service = _service()
    service.user_repo.get_by_email = AsyncMock(return_value=None)
    monkeypatch.setenv("ENVIRONMENT", environment)
    sleep_mock = AsyncMock()

    with (
        patch("app.core.ratelimit.enforce_rate_limit", new=AsyncMock()),
        patch("app.core.ratelimit.get_default_strategy", return_value="email"),
        patch("time.perf_counter", side_effect=ticks),
        patch("asyncio.sleep", new=sleep_mock),
    ):
        await service.initiate_password_reset(
            "missing@example.com", _request(), BackgroundTasks()
        )

    if expected_sleep is None:
        sleep_mock.assert_not_awaited()
    else:
        sleep_mock.assert_awaited_once()
        assert sleep_mock.await_args.args[0] == pytest.approx(expected_sleep)


async def test_initiate_reset_applies_timing_budget_even_when_rate_limited(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = _service()
    monkeypatch.setenv("ENVIRONMENT", "production")
    sleep_mock = AsyncMock()

    with (
        patch(
            "app.core.ratelimit.enforce_rate_limit",
            new=AsyncMock(side_effect=RuntimeError("limit hit")),
        ),
        patch("app.core.ratelimit.get_default_strategy", return_value="email"),
        patch("time.perf_counter", side_effect=[5.0, 5.1]),
        patch("asyncio.sleep", new=sleep_mock),
        pytest.raises(RuntimeError, match="limit hit"),
    ):
        await service.initiate_password_reset(
            "limited@example.com", _request(), BackgroundTasks()
        )

    sleep_mock.assert_awaited_once()
    assert sleep_mock.await_args.args[0] == pytest.approx(0.4)
