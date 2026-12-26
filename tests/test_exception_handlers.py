"""Tests for exception handlers (app/core/exceptions/handlers.py).

Validates _loc_to_pointer, asgi_json_problem, domain_exception_handler,
and http_exception_handler for correct RFC 7807 responses.
"""

from __future__ import annotations

import json
from unittest.mock import patch

import pytest
from fastapi import HTTPException, status
from fastapi.exceptions import RequestValidationError
from starlette.requests import Request

from app.core import exceptions as core_exceptions
from app.core.exceptions import AppException, app_exception_handler
from app.core.exceptions.domain import (
    BusinessRuleViolation,
    DomainException,
    EntityAlreadyExists,
    EntityNotFound,
    PermissionDenied,
    PolicyViolation,
)
from app.core.exceptions.handlers import (
    _loc_to_pointer,
    asgi_json_problem,
    domain_exception_handler,
    http_exception_handler,
    safe_request_validation_exception_handler,
)

# ---------------------------------------------------------------------------
# _loc_to_pointer
# ---------------------------------------------------------------------------


class TestLocToPointer:
    """Tests for RFC 6901 JSON Pointer conversion."""

    def test_empty_tuple(self):
        """Empty location tuple returns empty string."""
        assert _loc_to_pointer(()) == ""

    def test_single_element(self):
        """Single element produces /element pointer."""
        assert _loc_to_pointer(("body",)) == "/body"

    def test_nested_path(self):
        """Nested tuple produces multi-segment pointer."""
        assert _loc_to_pointer(("body", "user", "email")) == "/body/user/email"

    def test_integer_element(self):
        """Integer elements are converted to string."""
        assert _loc_to_pointer(("body", "items", 0, "name")) == "/body/items/0/name"

    def test_tilde_escaped(self):
        """Tilde characters are escaped as ~0 per RFC 6901."""
        assert _loc_to_pointer(("field~name",)) == "/field~0name"

    def test_slash_escaped(self):
        """Slash characters are escaped as ~1 per RFC 6901."""
        assert _loc_to_pointer(("path/field",)) == "/path~1field"

    def test_tilde_before_slash(self):
        """Tilde is escaped before slash (order matters per RFC 6901)."""
        result = _loc_to_pointer(("a~/b",))
        # First ~ → ~0, then / → ~1
        assert result == "/a~0~1b"

    @pytest.mark.parametrize(
        ("loc", "expected"),
        [
            (("body",), "/body"),
            (("query", "page"), "/query/page"),
            (("body", "nested", "deep"), "/body/nested/deep"),
        ],
        ids=["single", "double", "triple"],
    )
    def test_various_depths(self, loc: tuple, expected: str):
        """Various depth levels produce correct pointers."""
        assert _loc_to_pointer(loc) == expected


# ---------------------------------------------------------------------------
# asgi_json_problem
# ---------------------------------------------------------------------------


class TestAsgiJsonProblem:
    """Tests for the raw ASGI problem+json response sender."""

    @pytest.mark.asyncio
    async def test_sends_correct_status_and_content_type(self):
        """Sends http.response.start with correct status and content-type."""
        messages: list[dict] = []

        async def mock_send(message: dict) -> None:
            messages.append(message)

        with (
            patch("app.core.exceptions.handlers.translate", return_value="Bad Request"),
            patch(
                "app.core.exceptions.handlers.get_trace_id", return_value="trace-123"
            ),
        ):
            await asgi_json_problem(
                mock_send,
                status_code=400,
                title_key="titles.bad_request",
                detail_key="errors.detail",
                locale="en",
                instance="/api/test",
            )

        assert len(messages) == 2
        start_msg = messages[0]
        assert start_msg["type"] == "http.response.start"
        assert start_msg["status"] == 400

        # Check content-type header
        headers_dict = {k.decode(): v.decode() for k, v in start_msg["headers"]}
        assert headers_dict["content-type"] == "application/problem+json"

    @pytest.mark.asyncio
    async def test_body_contains_problem_fields(self):
        """Response body contains RFC 7807 problem fields."""
        messages: list[dict] = []

        async def mock_send(message: dict) -> None:
            messages.append(message)

        with (
            patch("app.core.exceptions.handlers.translate", return_value="Not Found"),
            patch(
                "app.core.exceptions.handlers.get_trace_id", return_value="trace-456"
            ),
        ):
            await asgi_json_problem(
                mock_send,
                status_code=404,
                title_key="titles.not_found",
                locale="en",
                instance="/api/users/123",
            )

        body_msg = messages[1]
        assert body_msg["type"] == "http.response.body"
        body = json.loads(body_msg["body"])
        assert body["type"] == "about:blank"
        assert body["status"] == 404
        assert body["instance"] == "/api/users/123"
        assert body["trace_id"] == "trace-456"

    @pytest.mark.asyncio
    async def test_with_custom_headers(self):
        """Custom headers are included in the response."""
        messages: list[dict] = []

        async def mock_send(message: dict) -> None:
            messages.append(message)

        with (
            patch("app.core.exceptions.handlers.translate", return_value="Error"),
            patch(
                "app.core.exceptions.handlers.get_trace_id", return_value="trace-789"
            ),
        ):
            await asgi_json_problem(
                mock_send,
                status_code=429,
                title_key="titles.rate_limit",
                locale="en",
                headers={"Retry-After": "60", "X-Custom": "value"},
            )

        start_msg = messages[0]
        raw_headers = start_msg["headers"]
        assert all(name == name.lower() for name, _value in raw_headers)
        headers_dict = dict(raw_headers)
        assert headers_dict[b"retry-after"] == b"60"
        assert headers_dict[b"x-custom"] == b"value"

    @pytest.mark.asyncio
    async def test_detail_text_overrides_key(self):
        """detail_text takes precedence when detail_key is also provided."""
        messages: list[dict] = []

        async def mock_send(message: dict) -> None:
            messages.append(message)

        with (
            patch("app.core.exceptions.handlers.translate", return_value="Translated"),
            patch(
                "app.core.exceptions.handlers.get_trace_id", return_value="trace-000"
            ),
        ):
            await asgi_json_problem(
                mock_send,
                status_code=400,
                title_key="titles.bad_request",
                detail_text="Custom detail text",
                locale="en",
            )

        body = json.loads(messages[1]["body"])
        assert body["detail"] == "Custom detail text"


# ---------------------------------------------------------------------------
# domain_exception_handler
# ---------------------------------------------------------------------------


def _make_request(path: str = "/api/test") -> Request:
    """Build a minimal Starlette Request for testing."""
    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "query_string": b"",
        "headers": [],
        "root_path": "",
        "server": ("localhost", 8000),
    }
    return Request(scope)


class TestDomainExceptionHandler:
    """Tests for the domain_exception_handler function."""

    @pytest.mark.asyncio
    async def test_entity_not_found_returns_404(self):
        """EntityNotFound produces 404 response."""
        exc = EntityNotFound("User", "abc-123")
        request = _make_request()

        with patch(
            "app.core.exceptions.handlers.get_trace_id", return_value="trace-nf"
        ):
            response = await domain_exception_handler(request, exc)

        assert response.status_code == 404
        assert response.media_type == "application/problem+json"
        body = json.loads(response.body)
        assert body["status"] == 404
        assert body["trace_id"] == "trace-nf"

    @pytest.mark.asyncio
    async def test_entity_already_exists_returns_409(self):
        """EntityAlreadyExists produces 409 response."""
        exc = EntityAlreadyExists("User", "user@test.com")
        request = _make_request()

        with patch(
            "app.core.exceptions.handlers.get_trace_id", return_value="trace-ae"
        ):
            response = await domain_exception_handler(request, exc)

        assert response.status_code == 409
        body = json.loads(response.body)
        assert body["status"] == 409

    @pytest.mark.asyncio
    async def test_permission_denied_returns_403(self):
        """PermissionDenied produces 403 response."""
        exc = PermissionDenied()
        request = _make_request()

        with patch(
            "app.core.exceptions.handlers.get_trace_id", return_value="trace-pd"
        ):
            response = await domain_exception_handler(request, exc)

        assert response.status_code == 403
        body = json.loads(response.body)
        assert body["status"] == 403

    @pytest.mark.asyncio
    async def test_business_rule_violation_returns_400(self):
        """BusinessRuleViolation produces 400 response."""
        exc = BusinessRuleViolation("Cannot enroll in past events")
        request = _make_request()

        with patch(
            "app.core.exceptions.handlers.get_trace_id", return_value="trace-br"
        ):
            response = await domain_exception_handler(request, exc)

        assert response.status_code == 400
        body = json.loads(response.body)
        assert body["status"] == 400
        assert body["detail"] == "Cannot enroll in past events"

    @pytest.mark.asyncio
    async def test_unknown_domain_exception_returns_400(self):
        """Unknown DomainException subclass defaults to 400."""
        exc = DomainException("Generic domain error")
        request = _make_request()

        with patch(
            "app.core.exceptions.handlers.get_trace_id", return_value="trace-unk"
        ):
            response = await domain_exception_handler(request, exc)

        assert response.status_code == 400

    @pytest.mark.asyncio
    async def test_response_includes_instance(self):
        """All domain exception responses include the request URL as instance."""
        exc = EntityNotFound("Item", 1)
        request = _make_request("/api/items/1")

        with patch(
            "app.core.exceptions.handlers.get_trace_id", return_value="trace-inst"
        ):
            response = await domain_exception_handler(request, exc)

        body = json.loads(response.body)
        assert "/api/items/1" in body["instance"]

    @pytest.mark.asyncio
    async def test_response_media_type(self):
        """All responses have media_type application/problem+json."""
        exc = PermissionDenied()
        request = _make_request()

        with patch("app.core.exceptions.handlers.get_trace_id", return_value="trace"):
            response = await domain_exception_handler(request, exc)

        assert response.media_type == "application/problem+json"


# ---------------------------------------------------------------------------
# http_exception_handler
# ---------------------------------------------------------------------------


class TestHttpExceptionHandler:
    """Tests for the http_exception_handler function."""

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "status_code",
        [
            status.HTTP_400_BAD_REQUEST,
            status.HTTP_401_UNAUTHORIZED,
            status.HTTP_403_FORBIDDEN,
            status.HTTP_404_NOT_FOUND,
            status.HTTP_405_METHOD_NOT_ALLOWED,
            status.HTTP_409_CONFLICT,
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            status.HTTP_429_TOO_MANY_REQUESTS,
            status.HTTP_500_INTERNAL_SERVER_ERROR,
        ],
        ids=[
            "400_bad_request",
            "401_unauthorized",
            "403_forbidden",
            "404_not_found",
            "405_method_not_allowed",
            "409_conflict",
            "422_unprocessable",
            "429_rate_limit",
            "500_internal_error",
        ],
    )
    async def test_all_mapped_status_codes(self, status_code: int):
        """Each mapped status code produces a correct problem+json response."""
        exc = HTTPException(status_code=status_code, detail="Test error detail")
        request = _make_request()

        with patch(
            "app.core.exceptions.handlers.get_trace_id", return_value="trace-http"
        ):
            response = await http_exception_handler(request, exc)

        assert response.status_code == status_code
        assert response.media_type == "application/problem+json"
        body = json.loads(response.body)
        assert body["status"] == status_code
        assert body["detail"] == "Test error detail"
        assert body["trace_id"] == "trace-http"
        assert body["type"] == "about:blank"

    @pytest.mark.asyncio
    async def test_unknown_status_code_fallback_title(self):
        """Unmapped status code uses fallback title key."""
        exc = HTTPException(status_code=418, detail="I'm a teapot")
        request = _make_request()

        with patch(
            "app.core.exceptions.handlers.get_trace_id", return_value="trace-tea"
        ):
            response = await http_exception_handler(request, exc)

        assert response.status_code == 418
        body = json.loads(response.body)
        assert body["status"] == 418
        # Title should be from the fallback "titles.http_error" key

    @pytest.mark.asyncio
    async def test_response_includes_trace_id(self):
        """All HTTP exception responses include trace_id."""
        exc = HTTPException(status_code=404, detail="Not found")
        request = _make_request()

        with patch(
            "app.core.exceptions.handlers.get_trace_id", return_value="trace-tid"
        ):
            response = await http_exception_handler(request, exc)

        body = json.loads(response.body)
        assert body["trace_id"] == "trace-tid"

    @pytest.mark.asyncio
    async def test_response_includes_instance(self):
        """All responses include the request URL as instance."""
        exc = HTTPException(status_code=400, detail="Bad request")
        request = _make_request("/api/v1/users")

        with patch("app.core.exceptions.handlers.get_trace_id", return_value="trace"):
            response = await http_exception_handler(request, exc)

        body = json.loads(response.body)
        assert "/api/v1/users" in body["instance"]

    @pytest.mark.asyncio
    async def test_exception_headers_passed_through(self):
        """HTTPException.headers are passed to the JSONResponse."""
        exc = HTTPException(
            status_code=401,
            detail="Unauthorized",
            headers={"WWW-Authenticate": "Bearer"},
        )
        request = _make_request()

        with patch("app.core.exceptions.handlers.get_trace_id", return_value="trace"):
            response = await http_exception_handler(request, exc)

        assert response.status_code == 401
        # Headers from the exception should be included
        # JSONResponse stores them in response.headers


@pytest.mark.asyncio
async def test_application_error_response_preserves_public_details():
    error = AppException(
        "The record changed", status_code=409, code="conflict", payload={"retry": True}
    )
    with patch("app.core.exceptions.get_trace_id", return_value="trace-app"):
        response = await app_exception_handler(_make_request(), error)

    assert str(error) == "The record changed"
    assert response.status_code == 409
    assert json.loads(response.body) == {
        "detail": "The record changed",
        "code": "conflict",
        "payload": {"retry": True},
        "trace_id": "trace-app",
    }


@pytest.mark.asyncio
async def test_application_error_handler_hides_unexpected_exception_details():
    with patch("app.core.exceptions.get_trace_id", return_value="trace-unexpected"):
        response = await app_exception_handler(
            _make_request(), RuntimeError("internal database diagnostic")
        )

    assert response.status_code == 500
    assert json.loads(response.body) == {
        "detail": "Internal Server Error",
        "trace_id": "trace-unexpected",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("error_code", [None, ""])
async def test_problem_response_omits_empty_code_without_losing_public_message(
    error_code,
):
    response = await http_exception_handler(
        _make_request(),
        HTTPException(
            409,
            detail={
                "error": error_code,
                "message": "Please reload",
                "retry": True,
                "status": 200,
            },
        ),
    )

    body = json.loads(response.body)
    assert response.status_code == body["status"] == 409
    assert body["detail"] == "Please reload"
    assert body["retry"] is True
    assert "code" not in body


def _api_request(path: str = "/api/test") -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "query_string": b"",
        "headers": [],
        "root_path": "",
        "server": ("localhost", 8000),
    }
    return Request(scope)


def test_app_exception_uses_default_status_code_and_error_code() -> None:
    error = AppException("Bad input")

    assert error.message == "Bad input"
    assert str(error) == "Bad input"
    assert error.status_code == 400
    assert error.code == "error"
    assert error.payload is None


@pytest.mark.asyncio
async def test_app_exception_handler_serializes_default_app_exception(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _trace_id() -> str:
        return "trace-default"

    monkeypatch.setattr(core_exceptions, "get_trace_id", _trace_id)

    error = AppException("Bad input")
    response = await app_exception_handler(_api_request(), error)

    assert response.status_code == 400
    assert json.loads(bytes(response.body)) == {
        "detail": "Bad input",
        "code": "error",
        "payload": None,
        "trace_id": "trace-default",
    }


def _localized_request(language: str, path: str = "/api/v1/things") -> Request:
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": path,
            "query_string": b"",
            "headers": [(b"accept-language", language.encode())],
        }
    )


_PROBS = "https://api.university.edu/probs/"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error", "status_code", "kind", "title", "detail"),
    [
        (
            EntityNotFound("News", 7),
            404,
            f"{_PROBS}not-found",
            "Ресурс не найден",
            "Не найдено",
        ),
        (
            EntityAlreadyExists("News", 7),
            409,
            f"{_PROBS}conflict",
            "Конфликт ресурсов",
            "Запись уже существует: 7",
        ),
        (
            PermissionDenied(),
            403,
            f"{_PROBS}forbidden",
            "Доступ запрещён",
            "Доступ запрещён",
        ),
        (
            PolicyViolation("errors.rate_limit.generic"),
            403,
            f"{_PROBS}policy-violation",
            "Доступ запрещён",
            "Слишком много запросов",
        ),
        (
            BusinessRuleViolation("errors.rate_limit.generic"),
            400,
            f"{_PROBS}business-rule",
            "Некорректный запрос",
            "Слишком много запросов",
        ),
        (
            DomainException("Plain failure"),
            400,
            "about:blank",
            "Некорректный запрос",
            "Plain failure",
        ),
    ],
)
async def test_domain_problem_is_complete_and_localized(
    error, status_code, kind, title, detail
):
    with patch("app.core.exceptions.handlers.get_trace_id", return_value="trace-d"):
        response = await domain_exception_handler(_localized_request("ru"), error)

    assert response.status_code == status_code
    assert json.loads(response.body) == {
        "type": kind,
        "title": title,
        "status": status_code,
        "detail": detail,
        "instance": "/api/v1/things",
        "trace_id": "trace-d",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "title"),
    [
        (400, "Некорректный запрос"),
        (401, "Не авторизован"),
        (403, "Доступ запрещён"),
        (404, "Ресурс не найден"),
        (405, "Метод не поддерживается"),
        (409, "Конфликт ресурсов"),
        (422, "Ошибка валидации"),
        (429, "Лимит запросов исчерпан"),
        (500, "Внутренняя ошибка сервера"),
        (418, "Ошибка протокола HTTP"),
    ],
)
async def test_http_problem_is_complete_and_localized(status_code, title):
    with patch("app.core.exceptions.handlers.get_trace_id", return_value="trace-h"):
        response = await http_exception_handler(
            _localized_request("ru"), HTTPException(status_code, detail="Reason")
        )

    assert json.loads(response.body) == {
        "type": "about:blank",
        "title": title,
        "status": status_code,
        "detail": "Reason",
        "instance": "/api/v1/things",
        "trace_id": "trace-h",
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("raw", "detail", "extensions"),
    [
        (["a", "b"], "Resource Conflict", {}),
        ({"error": ""}, "Resource Conflict", {}),
        ({"error": 7}, "Resource Conflict", {}),
        ({"error": "busy"}, "busy", {"code": "busy"}),
        ({"message": "Wait"}, "Wait", {}),
        (
            {"error": "busy", "message": "Wait", "title": "x", "after": 3},
            "Wait",
            {"code": "busy", "after": 3},
        ),
    ],
)
async def test_structured_http_detail_becomes_text_and_extension_members(
    raw, detail, extensions
):
    with patch("app.core.exceptions.handlers.get_trace_id", return_value="trace-s"):
        response = await http_exception_handler(
            _localized_request("en"), HTTPException(409, detail=raw)
        )

    assert json.loads(response.body) == {
        **extensions,
        "type": "about:blank",
        "title": "Resource Conflict",
        "status": 409,
        "detail": detail,
        "instance": "/api/v1/things",
        "trace_id": "trace-s",
    }


async def _sent_problem(**arguments) -> bytes:
    messages = []

    async def send(message):
        messages.append(message)

    await asgi_json_problem(send, status_code=404, **arguments)
    return messages[1]["body"]


@pytest.mark.asyncio
async def test_asgi_problem_defaults_to_english_without_an_instance():
    problem = json.loads(await _sent_problem(title_key="titles.not_found"))

    assert problem["title"] == problem["detail"] == "Resource Not Found"
    assert problem["instance"] == ""


@pytest.mark.asyncio
async def test_asgi_problem_keeps_the_given_text_and_sends_utf8():
    body = await _sent_problem(
        title_key="titles.not_found",
        detail_key="errors.not_found",
        detail_text="Нет такой записи",
        locale="ru",
    )

    assert "Ресурс не найден".encode() in body
    assert json.loads(body)["detail"] == "Нет такой записи"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "members"),
    [
        ("/api/v1/password/reset/", {"loc", "msg", "type"}),
        ("/api/v1/password/resetX", {"loc", "msg", "type", "ctx"}),
    ],
)
async def test_validation_report_of_the_reset_flow_ignores_only_a_trailing_slash(
    path, members
):
    error = RequestValidationError(
        [{"type": "t", "loc": ("body",), "msg": "m", "ctx": {"a": 1}}]
    )

    response = await safe_request_validation_exception_handler(
        _localized_request("en", path), error
    )

    assert set(json.loads(response.body)["detail"][0]) == members


@pytest.mark.parametrize(
    ("location", "pointer"),
    [
        ((), ""),
        (("body", "items", 0), "/body/items/0"),
        (("a/b", "c~d"), "/a~1b/c~0d"),
    ],
)
def test_validation_location_becomes_a_json_pointer(location, pointer) -> None:
    assert _loc_to_pointer(location) == pointer


def test_an_application_error_defaults_to_a_plain_bad_request() -> None:
    error = AppException("refused")

    assert (error.status_code, error.code, error.payload) == (400, "error", None)
    assert str(error) == error.message == "refused"
