from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api.validation import (
    raise_conflict,
    raise_unauthorized,
    require_teacher_or_admin,
)
from app.models.enums import UserRole


@pytest.mark.parametrize("role", [UserRole.TEACHER, UserRole.ADMIN])
@pytest.mark.parametrize("locale", ["en", "ru"])
def test_require_teacher_or_admin_allows_teacher_and_admin(
    role: UserRole, locale: str
) -> None:
    user = SimpleNamespace(role=role)

    assert require_teacher_or_admin(user, locale) is None


@pytest.mark.parametrize(
    "role", [UserRole.STUDENT, UserRole.SUPERUSER, UserRole.ANONYMOUS]
)
@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("en", "Access denied"),
        ("ru", "Доступ запрещён"),
    ],
)
def test_require_teacher_or_admin_rejects_other_roles_with_localized_403(
    role: UserRole, locale: str, expected_detail: str
) -> None:
    user = SimpleNamespace(role=role)

    with pytest.raises(HTTPException) as exc_info:
        require_teacher_or_admin(user, locale)

    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None


@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("en", "Event registration is closed"),
        ("ru", "Регистрация на событие закрыта"),
    ],
)
def test_raise_conflict_returns_localized_409_without_interpolation(
    locale: str, expected_detail: str
) -> None:
    with pytest.raises(HTTPException) as exc_info:
        raise_conflict("errors.events.registration_closed", locale)

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None


@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("en", "Record already exists: group-101"),
        ("ru", "Запись уже существует: group-101"),
    ],
)
def test_raise_conflict_interpolates_kwargs_in_localized_409(
    locale: str, expected_detail: str
) -> None:
    with pytest.raises(HTTPException) as exc_info:
        raise_conflict("errors.already_exists", locale, identifier="group-101")

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None


@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("en", "Record already exists: {identifier}"),
        ("ru", "Запись уже существует: {identifier}"),
    ],
)
def test_raise_conflict_keeps_placeholder_when_kwarg_missing(
    locale: str, expected_detail: str
) -> None:
    with pytest.raises(HTTPException) as exc_info:
        raise_conflict("errors.already_exists", locale)

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None


def test_raise_conflict_falls_back_to_raw_key_when_missing() -> None:
    with pytest.raises(HTTPException) as exc_info:
        raise_conflict("errors.example.missing_conflict", "ru")

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == "errors.example.missing_conflict"
    assert exc_info.value.headers is None


@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("en", "Authentication required"),
        ("ru", "Требуется авторизация"),
    ],
)
def test_raise_unauthorized_uses_default_message_key(
    locale: str, expected_detail: str
) -> None:
    with pytest.raises(HTTPException) as exc_info:
        raise_unauthorized(locale)

    assert exc_info.value.status_code == 401
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None


@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("en", "Could not validate credentials"),
        ("ru", "Не удалось подтвердить учётные данные"),
    ],
)
def test_raise_unauthorized_supports_custom_message_key(
    locale: str, expected_detail: str
) -> None:
    with pytest.raises(HTTPException) as exc_info:
        raise_unauthorized(locale, message_key="errors.auth.credentials_invalid")

    assert exc_info.value.status_code == 401
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None


@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("en", "Authentication required"),
        ("ru", "Требуется авторизация"),
    ],
)
def test_raise_unauthorized_preserves_headers_with_default_message(
    locale: str, expected_detail: str
) -> None:
    headers = {"WWW-Authenticate": "Bearer"}

    with pytest.raises(HTTPException) as exc_info:
        raise_unauthorized(locale, headers=headers)

    assert exc_info.value.status_code == 401
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers == {"WWW-Authenticate": "Bearer"}


def test_raise_unauthorized_preserves_headers_with_custom_message_key() -> None:
    headers = {"WWW-Authenticate": "Bearer", "X-Error-Scope": "campus"}

    with pytest.raises(HTTPException) as exc_info:
        raise_unauthorized("ru", "errors.auth.credentials_invalid", headers)

    assert exc_info.value.status_code == 401
    assert exc_info.value.detail == "Не удалось подтвердить учётные данные"
    assert exc_info.value.headers == {
        "WWW-Authenticate": "Bearer",
        "X-Error-Scope": "campus",
    }
