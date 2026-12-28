from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from app.api import events as events_api
from app.auth.rbac import SpiceDBUnavailableError
from tests.conftest import call_injected

_INTEGER_ID_RU = (
    "Целочисленные идентификаторы событий не поддерживаются; используйте UUID"
)
_INTEGER_ID_EN = "Integer event identifiers are not supported; use a UUID"
_FORBIDDEN_RU = "Доступ запрещён"
_FORBIDDEN_EN = "Access denied"


def _make_request(
    *,
    method: str = "GET",
    path: str = "/events/1",
    accept_language: str | None = None,
    query_string: bytes = b"",
) -> Request:
    headers: list[tuple[bytes, bytes]] = []
    if accept_language is not None:
        headers.append((b"accept-language", accept_language.encode("latin-1")))
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": query_string,
        "headers": headers,
    }
    return Request(scope)


def test_validate_id_type_returns_uuid_unchanged() -> None:
    event_id = uuid.uuid4()
    request = _make_request(path=f"/events/{event_id}", accept_language="ru")

    result = events_api._validate_id_type(event_id, request)

    assert result is event_id
    assert result == event_id


@pytest.mark.parametrize("integer_id", [0, 1, -(2**63), 2**63])
@pytest.mark.parametrize(
    ("accept_language", "expected_detail"),
    [
        ("ru", _INTEGER_ID_RU),
        ("ru-RU,en;q=0.5", _INTEGER_ID_RU),
        ("en", _INTEGER_ID_EN),
        (None, _INTEGER_ID_EN),
    ],
)
def test_validate_id_type_rejects_integer_with_localized_detail(
    integer_id: int,
    accept_language: str | None,
    expected_detail: str,
) -> None:
    request = _make_request(
        path=f"/events/{integer_id}",
        accept_language=accept_language,
    )

    with pytest.raises(HTTPException) as exc_info:
        events_api._validate_id_type(integer_id, request)

    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None


@pytest.mark.parametrize(
    ("accept_language", "query_string", "expected_detail"),
    [
        ("en", b"lang=ru", _INTEGER_ID_RU),
        ("ru", b"lang=en", _INTEGER_ID_EN),
    ],
)
def test_validate_id_type_prefers_lang_query_param_over_header(
    accept_language: str,
    query_string: bytes,
    expected_detail: str,
) -> None:
    request = _make_request(
        accept_language=accept_language,
        query_string=query_string,
    )

    with pytest.raises(HTTPException) as exc_info:
        events_api._validate_id_type(1, request)

    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None


@pytest.mark.asyncio
async def test_require_event_permission_allows_with_consistent_check() -> None:
    event_id = uuid.uuid4()
    user_id = uuid.uuid4()
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)

    result = await events_api._require_event_permission(
        checker,
        event_id=event_id,
        permission="edit",
        user_id=user_id,
        locale="ru",
    )

    assert result is None
    checker.check_permission.assert_awaited_once_with(
        resource_type="event",
        resource_id=str(event_id),
        permission="edit",
        user_id=str(user_id),
        fully_consistent=True,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("ru", _FORBIDDEN_RU),
        ("en", _FORBIDDEN_EN),
    ],
)
async def test_require_event_permission_denied_raises_localized_forbidden(
    locale: str,
    expected_detail: str,
) -> None:
    event_id = uuid.uuid4()
    user_id = uuid.uuid4()
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=False)

    with pytest.raises(HTTPException) as exc_info:
        await events_api._require_event_permission(
            checker,
            event_id=event_id,
            permission="delete",
            user_id=user_id,
            locale=locale,
        )

    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None
    checker.check_permission.assert_awaited_once_with(
        resource_type="event",
        resource_id=str(event_id),
        permission="delete",
        user_id=str(user_id),
        fully_consistent=True,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["ru", "en"])
async def test_require_event_permission_spicedb_outage_raises_503(
    locale: str,
) -> None:
    event_id = uuid.uuid4()
    user_id = uuid.uuid4()
    checker = MagicMock()
    checker.check_permission = AsyncMock(
        side_effect=SpiceDBUnavailableError("upstream node down")
    )

    with pytest.raises(HTTPException) as exc_info:
        await events_api._require_event_permission(
            checker,
            event_id=event_id,
            permission="edit",
            user_id=user_id,
            locale=locale,
        )

    assert exc_info.value.status_code == 503
    assert exc_info.value.detail == {
        "error": "authz_unavailable",
        "message": "Authorization service temporarily unavailable",
    }
    assert exc_info.value.__cause__ is None
    assert exc_info.value.__suppress_context__ is True
    checker.check_permission.assert_awaited_once_with(
        resource_type="event",
        resource_id=str(event_id),
        permission="edit",
        user_id=str(user_id),
        fully_consistent=True,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("accept_language", "expected_detail"),
    [
        ("ru", _FORBIDDEN_RU),
        ("en", _FORBIDDEN_EN),
    ],
)
async def test_delete_event_uses_request_locale_for_forbidden_and_stops_delete(
    accept_language: str,
    expected_detail: str,
) -> None:
    event_id = uuid.uuid4()
    user = SimpleNamespace(id=uuid.uuid4(), role="teacher")
    request = _make_request(
        method="DELETE",
        path=f"/events/{event_id}",
        accept_language=accept_language,
    )
    service = MagicMock()
    service.get_event_by_id = AsyncMock(
        return_value=SimpleNamespace(id=event_id, is_active=True)
    )
    service.delete_event = AsyncMock()
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=False)

    with pytest.raises(HTTPException) as exc_info:
        await call_injected(
            events_api.delete_event,
            event_id=event_id,
            request=request,
            user=user,
            checker=checker,
            provides={"EventService": service},
        )

    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == expected_detail
    assert exc_info.value.headers is None
    service.get_event_by_id.assert_awaited_once_with(event_id)
    checker.check_permission.assert_awaited_once_with(
        resource_type="event",
        resource_id=str(event_id),
        permission="delete",
        user_id=str(user.id),
        fully_consistent=True,
    )
    service.delete_event.assert_not_awaited()


@pytest.mark.asyncio
async def test_delete_event_rejects_integer_id_before_loading_or_authorizing() -> None:
    user = SimpleNamespace(id=uuid.uuid4(), role="teacher")
    request = _make_request(
        method="DELETE",
        path="/events/7",
        accept_language="ru",
    )
    service = MagicMock()
    service.get_event_by_id = AsyncMock()
    service.delete_event = AsyncMock()
    checker = MagicMock()
    checker.check_permission = AsyncMock()

    with pytest.raises(HTTPException) as exc_info:
        await call_injected(
            events_api.delete_event,
            event_id=7,
            request=request,
            user=user,
            checker=checker,
            provides={"EventService": service},
        )

    assert exc_info.value.status_code == 422
    assert exc_info.value.detail == _INTEGER_ID_RU
    assert exc_info.value.headers is None
    service.get_event_by_id.assert_not_awaited()
    checker.check_permission.assert_not_awaited()
    service.delete_event.assert_not_awaited()
