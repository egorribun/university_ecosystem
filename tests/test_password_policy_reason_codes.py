"""Each password-policy and breach-check rejection names its rule.

The rejection stays a ``ValueError`` with the localized text, so the pinned
auth and compliance services keep handling it, and its ``code`` lets the API
send a stable ``reason`` that clients localize next to ``password_rejected``.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from fastapi import HTTPException, Request, status
from starlette.types import Scope

import app.services.auth_service as auth_module
from app.api import users as users_api
from app.api.auth.password_rejection import (
    coded_password_rejection,
    password_rejected_detail,
)
from app.api.validation import raise_validation_error
from app.auth import security
from app.auth.security import PasswordPolicyError
from app.core.config import settings
from app.core.localization import translate
from app.schemas import schemas
from app.services.auth_service import AuthService
from tests.conftest import call_injected
from tests.helpers.log_events import captured_log_events

# Each fixture breaks exactly one rule of the default policy.
STRONG = "Qw8!zXc4Vb7@"  # 12 characters, every class, zxcvbn score 4
ELEVEN = "Xk9#pLq2!Zm"  # one character short
NO_UPPERCASE = "qw8!zxc4vb7@"  # no uppercase letter
WEAK = "Password1234!"  # zxcvbn score 1
TOO_LONG = STRONG + "x" * 189  # 201 characters
# The strength estimator took a line break after digits for the end of a date.
LINE_BREAK_INSIDE = "MapleRiver!12345\nOak"
LINE_BREAK_AT_END = "Xk9#pLq2!Zm12345\n"
WEAK_WITH_LINE_BREAK = "Password!12345\n"  # zxcvbn score 3 with any separator


def _policy_error(candidate: str) -> PasswordPolicyError:
    with pytest.raises(PasswordPolicyError) as caught:
        security._validate_password_policy(candidate, locale="ru")
    return caught.value


@pytest.mark.parametrize(
    ("candidate", "code", "key"),
    [
        (ELEVEN, "password_too_short", "errors.auth.password_policy_length"),
        (TOO_LONG, "password_too_long", "errors.auth.password_policy_length"),
        (WEAK, "password_too_weak", "errors.auth.password_policy_strength"),
    ],
)
def test_policy_rejections_name_their_rule(candidate: str, code: str, key: str) -> None:
    error = _policy_error(candidate)

    assert error.code == code
    assert isinstance(error, ValueError)
    # The text is unchanged: the same localized message the services relay.
    assert str(error) == translate(
        key,
        locale="ru",
        min_length=settings.password_min_length,
        max_length=settings.password_max_length,
    )


def test_a_missing_required_class_names_the_class_rule() -> None:
    error = _policy_error(NO_UPPERCASE)

    assert error.code == "password_missing_classes"
    assert str(error) == translate(
        "errors.auth.password_policy_required_classes",
        locale="ru",
        classes=security._format_password_class_labels(["uppercase"], locale="ru"),
    )


def test_too_few_classes_name_the_class_rule(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("uppercase", "lowercase", "digit", "special"):
        monkeypatch.setattr(settings, f"password_require_{name}", False)
    monkeypatch.setattr(settings, "password_min_character_classes", 4)

    error = _policy_error(NO_UPPERCASE)

    assert error.code == "password_missing_classes"
    assert str(error) == translate(
        "errors.auth.password_policy_min_classes",
        locale="ru",
        min_classes=4,
        classes=security._format_password_class_labels(
            ["uppercase", "lowercase", "digit", "symbol"], locale="ru"
        ),
    )


@pytest.mark.parametrize(
    "candidate",
    [STRONG, STRONG + "x" * 188],
    ids=["shortest", "longest-and-past-the-strength-estimator-limit"],
)
def test_a_compliant_password_passes(candidate: str) -> None:
    assert security._validate_password_policy(candidate) is None


@pytest.mark.parametrize(
    ("overrides", "candidate", "code"),
    [
        (
            {"min_character_classes": 1},
            "汉字汉字汉字汉字汉字汉字",
            "password_missing_classes",
        ),
        ({"min_character_classes": 3}, "lowercase-only-4", None),
        ({"zxcvbn_min_score": 1}, "aaaaaaaaaaaa", "password_too_weak"),
        ({"zxcvbn_min_score": 4}, STRONG, None),
    ],
    ids=[
        "no-class-at-all",
        "exactly-enough-classes",
        "lowest-strength-floor",
        "exactly-enough-strength",
    ],
)
def test_class_and_strength_floors_are_inclusive(
    monkeypatch: pytest.MonkeyPatch,
    overrides: dict[str, int],
    candidate: str,
    code: str | None,
) -> None:
    for name in ("uppercase", "lowercase", "digit", "special"):
        monkeypatch.setattr(settings, f"password_require_{name}", False)
    monkeypatch.setattr(settings, "password_min_character_classes", 0)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 0)
    for name, value in overrides.items():
        monkeypatch.setattr(settings, f"password_{name}", value)

    if code is None:
        assert security._validate_password_policy(candidate) is None
    else:
        assert _policy_error(candidate).code == code


@pytest.mark.parametrize(
    "candidate", [LINE_BREAK_INSIDE, LINE_BREAK_AT_END], ids=["inside", "at-the-end"]
)
def test_a_line_break_after_digits_does_not_fail_the_policy(candidate: str) -> None:
    assert security._validate_password_policy(candidate) is None


def test_the_policy_still_decides_about_a_password_with_a_line_break(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 4)

    assert _policy_error(WEAK_WITH_LINE_BREAK).code == "password_too_weak"


@pytest.mark.parametrize(
    ("locale", "message"),
    [
        (
            "ru",
            "Не удалось проверить надёжность пароля. Попробуйте другой пароль.",
        ),
        (
            "en",
            "The password strength could not be checked. Please try another password.",
        ),
    ],
)
def test_a_failing_strength_estimator_rejects_the_password(
    monkeypatch: pytest.MonkeyPatch, locale: str, message: str
) -> None:
    def fail(candidate: str) -> dict[str, int]:
        raise ValueError(f"library text that quotes {candidate}")

    monkeypatch.setattr(security, "zxcvbn", fail)

    with captured_log_events(security, "_logger") as events:
        with pytest.raises(PasswordPolicyError) as caught:
            security._validate_password_policy(STRONG, locale=locale)

    assert caught.value.code == "password_check_unavailable"
    assert str(caught.value) == message
    # Neither a traceback nor the log may quote the library: it quotes the password.
    assert caught.value.__cause__ is None
    assert caught.value.__suppress_context__
    assert [event["log_level"] for event in events] == ["error"]
    assert events[0]["event"] == "zxcvbn could not score the input: %s"
    assert events[0]["positional_args"] == ("ValueError",)
    assert STRONG not in repr(events)


def _unreachable(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("unreachable", request=request)


def _breached(_: httpx.Request) -> httpx.Response:
    suffix = security._calculate_lookup_hash(STRONG)[5:]
    return httpx.Response(200, text=f"{suffix}:3\n")


@pytest.mark.asyncio(loop_scope="session")
@pytest.mark.parametrize(
    ("handler", "code", "key"),
    [
        (_breached, "password_breached", "errors.auth.password_policy_compromised"),
        (
            _unreachable,
            "password_check_unavailable",
            "errors.auth.password_policy_hibp_unavailable",
        ),
        (
            lambda _: httpx.Response(503),
            "password_check_unavailable",
            "errors.auth.password_policy_hibp_unavailable",
        ),
        (
            lambda _: httpx.Response(200, text="not a range record"),
            "password_check_unavailable",
            "errors.auth.password_policy_hibp_unavailable",
        ),
        (
            lambda _: httpx.Response(200, text=""),
            "password_check_unavailable",
            "errors.auth.password_policy_hibp_unavailable",
        ),
    ],
    ids=["breached", "unreachable", "status", "malformed", "empty"],
)
async def test_breach_check_rejections_name_their_rule(
    monkeypatch: pytest.MonkeyPatch,
    handler: Callable[[httpx.Request], httpx.Response],
    code: str,
    key: str,
) -> None:
    monkeypatch.setattr(settings, "password_hibp_fail_open", False)
    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport, trust_env=False) as client:

        async def get_client() -> httpx.AsyncClient:
            return client

        monkeypatch.setattr(security, "_get_hibp_client", get_client)
        with pytest.raises(PasswordPolicyError) as caught:
            await security.validate_password_hibp(STRONG, locale="ru")

    assert caught.value.code == code
    assert str(caught.value) == translate(key, locale="ru")


@pytest.mark.asyncio(loop_scope="session")
@pytest.mark.parametrize("fail_open", [False, True], ids=["closed", "open"])
@pytest.mark.parametrize(
    ("handler", "logged"),
    [
        (
            _unreachable,
            ("External breach lookup failed (fail-%s): %s", "{mode}", "unreachable"),
        ),
        (
            lambda _: httpx.Response(503),
            ("External breach lookup returned status %s", "503"),
        ),
        (
            lambda _: httpx.Response(200, text="not a range record"),
            ("External breach lookup returned a malformed response",),
        ),
    ],
    ids=["unreachable", "status", "malformed"],
)
async def test_an_unavailable_breach_check_is_logged_and_follows_the_policy(
    monkeypatch: pytest.MonkeyPatch,
    handler: Callable[[httpx.Request], httpx.Response],
    logged: tuple[str, ...],
    fail_open: bool,
) -> None:
    log = MagicMock()
    monkeypatch.setattr(security, "_logger", log)
    monkeypatch.setattr(settings, "password_hibp_fail_open", fail_open)
    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport, trust_env=False) as client:

        async def get_client() -> httpx.AsyncClient:
            return client

        monkeypatch.setattr(security, "_get_hibp_client", get_client)
        if fail_open:
            assert await security.validate_password_hibp(STRONG) is None
        else:
            with pytest.raises(PasswordPolicyError):
                await security.validate_password_hibp(STRONG)

    log.warning.assert_called_once()
    mode = "open" if fail_open else "closed"
    assert [str(value) for value in log.warning.call_args.args] == [
        value.format(mode=mode) if value == "{mode}" else value for value in logged
    ]


def test_the_detail_carries_the_reason_only_for_a_policy_error() -> None:
    message = "Bad request: rejected"
    policy = PasswordPolicyError("rejected", code="password_too_weak")

    assert password_rejected_detail(message, policy) == {
        "error": "password_rejected",
        "message": message,
        "reason": "password_too_weak",
    }
    assert password_rejected_detail(message, ValueError("rejected")) == {
        "error": "password_rejected",
        "message": message,
    }


def _service_rejection(cause: ValueError, *, status_code: int = 400) -> HTTPException:
    """Raise a 400 the way the pinned services do: while handling ``cause``."""
    try:
        try:
            raise cause
        except ValueError as exc:
            if status_code == status.HTTP_400_BAD_REQUEST:
                raise_validation_error(
                    "errors.common.bad_request", "en", reason=str(exc)
                )
            raise HTTPException(status_code, detail=str(exc)) from exc
    except HTTPException as raised:
        return raised


def test_a_service_rejection_of_the_new_password_is_coded() -> None:
    service_error = _service_rejection(
        PasswordPolicyError("too weak", code="password_too_weak")
    )
    service_error.headers = {"X-Trace": "kept"}

    coded = coded_password_rejection(service_error)

    assert coded is not None
    assert coded.status_code == status.HTTP_400_BAD_REQUEST
    assert coded.detail == {
        "error": "password_rejected",
        "message": translate(
            "errors.common.bad_request", locale="en", reason="too weak"
        ),
        "reason": "password_too_weak",
    }
    assert coded.headers == {"X-Trace": "kept"}


@pytest.mark.parametrize(
    "build",
    [
        lambda: HTTPException(400, detail="invalid link"),
        lambda: _service_rejection(ValueError("other")),
        lambda: _service_rejection(
            PasswordPolicyError("weak", code="password_too_weak"), status_code=401
        ),
    ],
    ids=["no_context", "plain_value_error", "other_status"],
)
def test_other_service_errors_are_left_alone(
    build: Callable[[], HTTPException],
) -> None:
    assert coded_password_rejection(build()) is None


def test_a_structured_detail_is_left_alone() -> None:
    service_error = HTTPException(400, detail={"error": "other"})
    service_error.__context__ = PasswordPolicyError("weak", code="password_too_weak")

    assert coded_password_rejection(service_error) is None


def _request(language: str) -> Request:
    scope: Scope = {
        "type": "http",
        "method": "POST",
        "path": "/users/me/password",
        "query_string": b"",
        "headers": [(b"accept-language", language.encode("latin-1"))],
        "state": {"active_session": None},
    }
    return Request(scope)


def _auth_service() -> AuthService:
    uow = MagicMock()
    uow.__aenter__.return_value = uow
    uow.__aexit__.return_value = None
    return AuthService(
        audit=MagicMock(),
        auth_repo=MagicMock(),
        user_repo=MagicMock(),
        session_repo=MagicMock(),
        uow=uow,
    )


@pytest.mark.asyncio(loop_scope="session")
async def test_a_password_change_names_the_rule_the_new_password_broke(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The real change service, real policy check and the endpoint together."""
    monkeypatch.setattr(
        auth_module, "verify_password", AsyncMock(side_effect=[True, False])
    )
    monkeypatch.setattr(auth_module, "validate_password_hibp", AsyncMock())
    user = SimpleNamespace(id=uuid.uuid4(), hashed_password="stored")
    payload = schemas.UserPasswordChangeIn(
        current_password=STRONG, new_password=NO_UPPERCASE
    )

    with pytest.raises(HTTPException) as caught:
        await call_injected(
            users_api.change_password,
            payload,
            request=_request("ru"),
            user=user,
            provides={"AuthService": _auth_service()},
        )

    assert caught.value.status_code == status.HTTP_400_BAD_REQUEST
    assert caught.value.detail == {
        "error": "password_rejected",
        "message": translate(
            "errors.common.bad_request",
            locale="ru",
            reason=str(_policy_error(NO_UPPERCASE)),
        ),
        "reason": "password_missing_classes",
    }


@pytest.mark.asyncio(loop_scope="session")
async def test_a_password_change_with_a_line_break_answers_by_the_policy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The person gets the localized rule, not the text of a failing library."""
    monkeypatch.setattr(
        auth_module, "verify_password", AsyncMock(side_effect=[True, False])
    )
    monkeypatch.setattr(auth_module, "validate_password_hibp", AsyncMock())
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 4)
    user = SimpleNamespace(id=uuid.uuid4(), hashed_password="stored")
    payload = schemas.UserPasswordChangeIn(
        current_password=STRONG, new_password=WEAK_WITH_LINE_BREAK
    )

    with pytest.raises(HTTPException) as caught:
        await call_injected(
            users_api.change_password,
            payload,
            request=_request("ru"),
            user=user,
            provides={"AuthService": _auth_service()},
        )

    assert caught.value.detail == {
        "error": "password_rejected",
        "message": translate(
            "errors.common.bad_request",
            locale="ru",
            reason=translate("errors.auth.password_policy_strength", locale="ru"),
        ),
        "reason": "password_too_weak",
    }


@pytest.mark.asyncio(loop_scope="session")
async def test_a_password_reset_names_the_rule_the_new_password_broke() -> None:
    auth = MagicMock()
    auth.perform_password_reset = AsyncMock(
        side_effect=_service_rejection(
            PasswordPolicyError("breached", code="password_breached")
        )
    )

    with pytest.raises(HTTPException) as caught:
        await call_injected(
            users_api.reset_password,
            schemas.ResetPasswordIn(token=uuid.uuid4().hex, password=STRONG),
            request=_request("en"),
            provides={"AuthService": auth},
        )

    assert caught.value.detail == {
        "error": "password_rejected",
        "message": translate(
            "errors.common.bad_request", locale="en", reason="breached"
        ),
        "reason": "password_breached",
    }
    assert isinstance(caught.value.__cause__, HTTPException)


@pytest.mark.asyncio(loop_scope="session")
@pytest.mark.parametrize("endpoint", ["reset_password", "change_password"])
async def test_other_reset_and_change_errors_pass_through(endpoint: str) -> None:
    unchanged = HTTPException(400, detail="invalid link")
    auth = MagicMock()
    auth.perform_password_reset = AsyncMock(side_effect=unchanged)
    auth.change_password = AsyncMock(side_effect=unchanged)
    payload = (
        schemas.ResetPasswordIn(token=uuid.uuid4().hex, password=STRONG)
        if endpoint == "reset_password"
        else schemas.UserPasswordChangeIn(
            current_password=STRONG, new_password=STRONG[::-1]
        )
    )
    extra = {} if endpoint == "reset_password" else {"user": SimpleNamespace()}

    with pytest.raises(HTTPException) as caught:
        await call_injected(
            getattr(users_api, endpoint),
            payload,
            request=_request("en"),
            provides={"AuthService": auth},
            **extra,
        )

    assert caught.value is unchanged
