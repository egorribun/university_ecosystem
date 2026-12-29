from __future__ import annotations

import json

import pytest
from fastapi import HTTPException, status
from starlette.requests import Request

from app.core.exceptions.handlers import http_exception_handler

_STANDARD_PROBLEM_KEYS = frozenset(
    {"type", "title", "status", "detail", "instance", "trace_id"}
)


def _make_request(
    path: str = "/api/v1/items",
    *,
    query_string: str = "",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> Request:
    return Request(
        scope={
            "type": "http",
            "method": "GET",
            "scheme": "https",
            "server": ("example.test", 443),
            "path": path,
            "query_string": query_string.encode("latin-1"),
            "headers": headers or [],
        }
    )


def _decode_body(raw_body: bytes | memoryview[int]) -> dict[str, object]:
    decoded = json.loads(bytes(raw_body).decode("utf-8"))
    assert isinstance(decoded, dict)
    return decoded


async def test_structured_detail_keeps_message_code_and_extensions() -> None:
    request = _make_request(
        path="/api/v1/uploads",
        query_string="debug=1&sample=example-value",
        headers=[(b"host", b"untrusted.invalid")],
    )
    exc = HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail={
            "error": "upload_rejected",
            "message": "File exceeds the allowed size",
            "limit_mb": 10,
            "allowed_types": ["pdf", "png"],
            "retryable": False,
            "details": {"field": "avatar"},
            "note": None,
            "type": "https://override.invalid/problem",
            "title": "Override Title",
            "status": 500,
            "detail": "Override Detail",
            "instance": "/override",
            "trace_id": "override-trace",
        },
        headers={"Retry-After": "60", "X-Error-Scope": "uploads"},
    )

    response = await http_exception_handler(request, exc)
    raw_text = bytes(response.body).decode("utf-8")
    body = _decode_body(response.body)

    assert response.status_code == 400
    assert response.media_type == "application/problem+json"
    assert response.headers["content-type"] == "application/problem+json"
    assert response.headers["retry-after"] == "60"
    assert response.headers["x-error-scope"] == "uploads"
    assert body["type"] == "about:blank"
    assert body["title"] == "Bad Request"
    assert body["status"] == 400
    assert body["detail"] == "File exceeds the allowed size"
    assert body["instance"] == "/api/v1/uploads"
    assert "trace_id" in body
    assert body["trace_id"] != "override-trace"
    assert body["code"] == "upload_rejected"
    assert body["limit_mb"] == 10
    assert body["allowed_types"] == ["pdf", "png"]
    assert body["retryable"] is False
    assert body["details"] == {"field": "avatar"}
    assert "note" in body
    assert body["note"] is None
    assert "error" not in body
    assert "message" not in body
    assert "untrusted.invalid" not in raw_text
    assert "example-value" not in raw_text
    assert "override.invalid" not in raw_text


async def test_structured_detail_message_without_error_omits_code() -> None:
    request = _make_request(path="/api/v1/orders")
    exc = HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={"message": "Order is already closed", "step": 2},
    )

    response = await http_exception_handler(request, exc)
    body = _decode_body(response.body)

    assert response.status_code == 409
    assert response.media_type == "application/problem+json"
    assert body["title"] == "Resource Conflict"
    assert body["detail"] == "Order is already closed"
    assert body["step"] == 2
    assert "code" not in body
    assert "error" not in body
    assert "message" not in body


@pytest.mark.parametrize(
    "invalid_message",
    ["", 123, ["x"], {"k": "v"}, True, None, 0, False, []],
)
async def test_structured_detail_invalid_message_uses_error_code(
    invalid_message: object,
) -> None:
    request = _make_request(path="/api/v1/items")
    exc = HTTPException(
        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
        detail={
            "error": "quota_exceeded",
            "message": invalid_message,
            "remaining": 0,
            "type": "https://override.invalid/rate-limit",
        },
    )

    response = await http_exception_handler(request, exc)
    body = _decode_body(response.body)

    assert response.status_code == 429
    assert response.media_type == "application/problem+json"
    assert body["type"] == "about:blank"
    assert body["title"] == "Rate Limit Exceeded"
    assert body["detail"] == "quota_exceeded"
    assert body["code"] == "quota_exceeded"
    assert body["remaining"] == 0
    assert "error" not in body
    assert "message" not in body


@pytest.mark.parametrize(
    "invalid_message",
    ["", 123, ["x"], {"k": "v"}, True, None, 0, False, []],
)
async def test_structured_detail_invalid_message_without_error_uses_title(
    invalid_message: object,
) -> None:
    request = _make_request(path="/api/v1/items")
    exc = HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail={
            "message": invalid_message,
            "hint": "retry",
            "detail": "Override Detail",
        },
    )

    response = await http_exception_handler(request, exc)
    body = _decode_body(response.body)

    assert response.status_code == 404
    assert body["title"] == "Resource Not Found"
    assert body["detail"] == "Resource Not Found"
    assert body["hint"] == "retry"
    assert "code" not in body
    assert "message" not in body


@pytest.mark.parametrize(
    "invalid_error",
    ["", 404, ["err"], {"nested": 1}, True, None, 0, False],
)
async def test_structured_detail_invalid_error_falls_back_to_title(
    invalid_error: object,
) -> None:
    request = _make_request(path="/api/v1/items")
    exc = HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail={"error": invalid_error, "message": "", "extra": "kept"},
    )

    response = await http_exception_handler(request, exc)
    body = _decode_body(response.body)

    assert response.status_code == 400
    assert body["title"] == "Bad Request"
    assert body["detail"] == "Bad Request"
    assert body["extra"] == "kept"
    assert "code" not in body
    assert "error" not in body
    assert "message" not in body


async def test_structured_detail_missing_message_uses_error_or_title() -> None:
    request = _make_request(path="/api/v1/items")
    with_error = HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={"error": "duplicate_item", "item_id": "item-1"},
    )
    without_error = HTTPException(
        status_code=status.HTTP_405_METHOD_NOT_ALLOWED,
        detail={"detail": "Override Detail"},
    )

    resp_with_error = await http_exception_handler(request, with_error)
    body_with_error = _decode_body(resp_with_error.body)
    assert resp_with_error.status_code == 409
    assert body_with_error["title"] == "Resource Conflict"
    assert body_with_error["detail"] == "duplicate_item"
    assert body_with_error["code"] == "duplicate_item"
    assert body_with_error["item_id"] == "item-1"

    resp_without_error = await http_exception_handler(request, without_error)
    body_without_error = _decode_body(resp_without_error.body)
    assert resp_without_error.status_code == 405
    assert body_without_error["title"] == "Method Not Allowed"
    assert body_without_error["detail"] == "Method Not Allowed"
    assert "code" not in body_without_error


async def test_structured_detail_error_overrides_or_retains_code_extension() -> None:
    request = _make_request(path="/api/v1/items")
    with_both = HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail={"error": "primary_code", "code": "secondary_code", "message": "ok"},
    )
    with_empty_error = HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail={"error": "", "code": "retained_code", "message": "ok"},
    )

    body_with_both = _decode_body(
        (await http_exception_handler(request, with_both)).body
    )
    assert body_with_both["code"] == "primary_code"
    assert body_with_both["detail"] == "ok"

    body_with_empty = _decode_body(
        (await http_exception_handler(request, with_empty_error)).body
    )
    assert body_with_empty["code"] == "retained_code"
    assert body_with_empty["detail"] == "ok"


@pytest.mark.parametrize("plain_detail", ["Item is archived", ""])
async def test_plain_string_detail_is_returned_verbatim(plain_detail: str) -> None:
    request = _make_request(path="/api/v1/archive")
    exc = HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=plain_detail)

    response = await http_exception_handler(request, exc)
    body = _decode_body(response.body)

    assert response.status_code == 404
    assert response.media_type == "application/problem+json"
    assert body["title"] == "Resource Not Found"
    assert body["detail"] == plain_detail
    assert body["instance"] == "/api/v1/archive"
    assert set(body) == _STANDARD_PROBLEM_KEYS


@pytest.mark.parametrize("raw_detail", [42, 0, False, ["first", "second"], []])
async def test_non_string_non_dict_detail_uses_title_fallback(
    raw_detail: object,
) -> None:
    request = _make_request(path="/api/v1/forms")
    exc = HTTPException(
        status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        detail=raw_detail,
    )

    response = await http_exception_handler(request, exc)
    body = _decode_body(response.body)

    assert response.status_code == 422
    assert response.media_type == "application/problem+json"
    assert body["title"] == "Validation Error"
    assert body["detail"] == "Validation Error"
    assert set(body) == _STANDARD_PROBLEM_KEYS


async def test_localized_fallback_uses_accept_language_and_query_param() -> None:
    header_request = _make_request(
        path="/api/v1/admin",
        headers=[(b"accept-language", b"ru")],
    )
    query_request = _make_request(
        path="/api/v1/schedule",
        query_string="lang=ru&view=week",
    )

    header_resp = await http_exception_handler(
        header_request,
        HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"message": "", "reason": "policy"},
        ),
    )
    header_body = _decode_body(header_resp.body)
    assert header_resp.status_code == 403
    assert header_body["title"] == "Доступ запрещён"
    assert header_body["detail"] == "Доступ запрещён"
    assert header_body["reason"] == "policy"
    assert "code" not in header_body

    query_resp = await http_exception_handler(
        query_request,
        HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"message": 99, "error": ""},
        ),
    )
    query_body = _decode_body(query_resp.body)
    assert query_resp.status_code == 404
    assert query_body["title"] == "Ресурс не найден"
    assert query_body["detail"] == "Ресурс не найден"
    assert query_body["instance"] == "/api/v1/schedule"
    assert "view=week" not in bytes(query_resp.body).decode("utf-8")


async def test_custom_headers_preserved_for_plain_detail() -> None:
    request = _make_request(path="/api/v1/profile")
    exc = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Auth required",
        headers={"WWW-Authenticate": "Bearer", "X-Request-Scope": "api"},
    )

    response = await http_exception_handler(request, exc)
    body = _decode_body(response.body)

    assert response.status_code == 401
    assert response.media_type == "application/problem+json"
    assert response.headers["www-authenticate"] == "Bearer"
    assert response.headers["x-request-scope"] == "api"
    assert body["title"] == "Unauthorized"
    assert body["detail"] == "Auth required"


@pytest.mark.parametrize(
    ("status_code", "expected_title"),
    [
        (status.HTTP_400_BAD_REQUEST, "Bad Request"),
        (status.HTTP_401_UNAUTHORIZED, "Unauthorized"),
        (status.HTTP_403_FORBIDDEN, "Access Denied"),
        (status.HTTP_404_NOT_FOUND, "Resource Not Found"),
        (status.HTTP_405_METHOD_NOT_ALLOWED, "Method Not Allowed"),
        (status.HTTP_409_CONFLICT, "Resource Conflict"),
        (status.HTTP_422_UNPROCESSABLE_CONTENT, "Validation Error"),
        (status.HTTP_429_TOO_MANY_REQUESTS, "Rate Limit Exceeded"),
        (status.HTTP_500_INTERNAL_SERVER_ERROR, "Internal Server Error"),
        (status.HTTP_418_IM_A_TEAPOT, "HTTP Error"),
    ],
)
async def test_status_code_maps_to_expected_title_and_fallback(
    status_code: int,
    expected_title: str,
) -> None:
    request = _make_request(path="/api/v1/status")
    exc = HTTPException(status_code=status_code, detail={})

    response = await http_exception_handler(request, exc)
    body = _decode_body(response.body)

    assert response.status_code == status_code
    assert body["title"] == expected_title
    assert body["detail"] == expected_title
    assert body["status"] == status_code
