"""NUL characters in query and urlencoded form text are refused before PostgreSQL."""

from __future__ import annotations

import json
import uuid
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import pytest
from httpx import AsyncClient

import app.models as models
from app.api.deps import get_current_user
from app.core.localization import translate
from app.core.middleware.input_guard import NulCharacterGuardMiddleware, contains_nul
from app.main import app
from app.schemas.validators import NulFreeStr
from tests.conftest import install_dishka_override
from tests.helpers.synthetic_credentials import make_test_password

_FORM = (b"content-type", b"application/x-www-form-urlencoded")


class _Outcome:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []
        self.reached: bool = False
        self.delivered: bytes = b""
        self.after_body: str = ""


async def _run(
    scope: dict[str, Any], messages: list[dict[str, Any]] | None = None
) -> _Outcome:
    outcome = _Outcome()
    queue = list(messages or [])
    expected = len(queue)

    async def downstream(scope: Any, receive: Any, send: Any) -> None:
        outcome.reached = True
        if scope["type"] != "http":
            return
        received = [await receive() for _ in range(expected)]
        outcome.delivered = b"".join(m.get("body", b"") for m in received)
        outcome.after_body = (await receive())["type"]

    async def send(message: dict[str, Any]) -> None:
        outcome.sent.append(message)

    async def receive() -> dict[str, Any]:
        return queue.pop(0) if queue else {"type": "http.disconnect"}

    await NulCharacterGuardMiddleware(downstream)(scope, receive, send)
    return outcome


def _http_scope(
    query: bytes = b"",
    *,
    method: str = "GET",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> dict[str, Any]:
    return {
        "type": "http",
        "method": method,
        "scheme": "http",
        "path": "/api/v1/events",
        "raw_path": b"/api/v1/events",
        "query_string": query,
        "headers": [(b"host", b"testserver"), *(headers or [])],
        "server": ("testserver", 80),
        "client": ("127.0.0.1", 1234),
    }


def _body(chunk: bytes, *, more: bool = False) -> dict[str, Any]:
    return {"type": "http.request", "body": chunk, "more_body": more}


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (b"search=%00", True),
        (b"search=a%00b", True),
        (b"search=%2500", False),
        (b"search=a\x00b", True),
        (b"search=%0a%0D", False),
        (b"type=%e4%bd%a0", False),
        (b"", False),
    ],
)
def test_contains_nul(value: bytes, expected: bool) -> None:
    assert contains_nul(value) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize("query", [b"search=%00", b"limit=5&location=x%00y"])
async def test_query_with_nul_is_answered_with_422_problem(query: bytes) -> None:
    outcome = await _run(_http_scope(query))

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422
    content_type = dict(outcome.sent[0]["headers"])[b"content-type"]
    assert content_type == b"application/problem+json"
    problem = json.loads(outcome.sent[1]["body"])
    assert problem["status"] == 422
    assert problem["detail"] == "The request contains invalid characters"
    assert problem["instance"] == "/api/v1/events"


@pytest.mark.asyncio
@pytest.mark.parametrize("query", [b"", b"search=seminar", b"search=%2500"])
async def test_clean_query_reaches_the_application(query: bytes) -> None:
    outcome = await _run(_http_scope(query))

    assert outcome.reached is True
    assert outcome.sent == []


@pytest.mark.asyncio
@pytest.mark.parametrize("scope_type", ["websocket", "lifespan"])
async def test_non_http_scopes_are_not_inspected(scope_type: str) -> None:
    outcome = await _run({"type": scope_type, "query_string": b"search=%00"})

    assert outcome.reached is True
    assert outcome.sent == []


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
async def test_urlencoded_body_with_nul_is_refused(method: str) -> None:
    outcome = await _run(
        _http_scope(method=method, headers=[_FORM]),
        [_body(b"username=a%40b.c&password=x%00y")],
    )

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422


@pytest.mark.asyncio
async def test_nul_in_a_later_chunk_of_a_urlencoded_body_is_refused() -> None:
    content_type = b"Application/X-WWW-Form-Urlencoded; charset=utf-8"
    outcome = await _run(
        _http_scope(method="POST", headers=[(b"content-type", content_type)]),
        [_body(b"a=1&b=", more=True), _body(b"%00")],
    )

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422


@pytest.mark.asyncio
async def test_clean_urlencoded_body_is_replayed_to_the_application() -> None:
    chunks = [_body(b"username=a%40b.c&", more=True), _body(b"password=x%2500y")]

    outcome = await _run(_http_scope(method="POST", headers=[_FORM]), chunks)

    assert outcome.reached is True
    assert outcome.sent == []
    assert outcome.delivered == b"username=a%40b.c&password=x%2500y"
    # After the replay the original receive channel still reports the disconnect.
    assert outcome.after_body == "http.disconnect"


@pytest.mark.asyncio
async def test_disconnect_before_the_urlencoded_body_is_passed_on() -> None:
    outcome = await _run(
        _http_scope(method="POST", headers=[_FORM]), [{"type": "http.disconnect"}]
    )

    assert outcome.reached is True
    assert outcome.sent == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "content_type",
    [
        b"Application/X-WWW-Form-Urlencoded",
        b" application/x-www-form-urlencoded ; charset=UTF-8",
        b"application/x-www-form-urlencoded; charset=UTF-8; boundary=none",
    ],
    ids=["any-case", "parameter", "two-parameters"],
)
async def test_a_form_is_recognised_by_its_media_type(content_type: bytes) -> None:
    headers = [(b"content-type", content_type)]

    outcome = await _run(_http_scope(method="POST", headers=headers), [_body(b"a=%00")])

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "end",
    [{"type": "http.request"}, {"type": "http.disconnect"}],
    ids=["last-chunk", "disconnect"],
)
async def test_an_escape_split_around_a_bodyless_message_is_refused(
    end: dict[str, Any],
) -> None:
    messages = [
        _body(b"a=%0", more=True),
        {"type": "http.request", "more_body": True},
        _body(b"0", more=True),
        end,
    ]

    outcome = await _run(_http_scope(method="POST", headers=[_FORM]), messages)

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422


@pytest.mark.asyncio
async def test_a_message_without_more_body_ends_the_form() -> None:
    last = {"type": "http.request", "body": b"a=1"}

    outcome = await _run(
        _http_scope(method="POST", headers=[_FORM]), [last, _body(b"b=%00")]
    )

    assert outcome.reached is True
    assert outcome.sent == []


@pytest.mark.asyncio
async def test_the_refusal_names_the_url_in_the_language_of_the_request() -> None:
    headers = [(b"accept-language", b"ru")]

    outcome = await _run(_http_scope(b"q=%00", headers=headers))

    problem = json.loads(outcome.sent[1]["body"])
    assert problem["instance"] == "/api/v1/events"
    assert problem["title"] == translate("titles.validation_error", locale="ru")
    assert problem["detail"] == translate(
        "errors.common.invalid_characters", locale="ru"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "headers"),
    [
        ("GET", [_FORM]),
        ("POST", [(b"content-type", b"application/json")]),
        ("POST", [(b"content-type", b"multipart/form-data; boundary=x")]),
        ("POST", []),
    ],
    ids=["get", "json", "multipart", "no-content-type"],
)
async def test_other_bodies_are_not_buffered_or_scanned(
    method: str, headers: list[tuple[bytes, bytes]]
) -> None:
    outcome = await _run(_http_scope(method=method, headers=headers), [_body(b"%00")])

    assert outcome.reached is True
    assert outcome.sent == []
    assert outcome.delivered == b"%00"


@pytest.mark.asyncio
async def test_split_percent_encoded_nul_across_chunks_is_refused() -> None:
    outcome = await _run(
        _http_scope(method="POST", headers=[_FORM]),
        [_body(b"a=%0", more=True), _body(b"0", more=False)],
    )

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422


@pytest.mark.asyncio
async def test_split_percent_encoded_nul_before_disconnect_is_refused() -> None:
    outcome = await _run(
        _http_scope(method="POST", headers=[_FORM]),
        [
            _body(b"a=%0", more=True),
            _body(b"0", more=True),
            {"type": "http.disconnect"},
        ],
    )

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422


@pytest.mark.asyncio
async def test_chunk_without_body_key_is_treated_as_empty_bytes() -> None:
    outcome = await _run(
        _http_scope(method="POST", headers=[_FORM]),
        [
            _body(b"a=%0", more=True),
            {"type": "http.request", "more_body": True},
            _body(b"0", more=False),
        ],
    )

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422


@pytest.mark.asyncio
async def test_request_chunk_omitting_more_body_ends_body_read() -> None:
    queue = [{"type": "http.request", "body": b"a=1"}, _body(b"%00")]
    received_messages: list[dict[str, Any]] = []
    sent: list[dict[str, Any]] = []
    reached = False

    async def downstream(scope: Any, receive: Any, send: Any) -> None:
        nonlocal reached
        reached = True
        received_messages.append(await receive())
        received_messages.append(await receive())

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    async def receive() -> dict[str, Any]:
        return queue.pop(0) if queue else {"type": "http.disconnect"}

    await NulCharacterGuardMiddleware(downstream)(
        _http_scope(method="POST", headers=[_FORM]), receive, send
    )

    assert reached is True
    assert sent == []
    assert received_messages == [
        {"type": "http.request", "body": b"a=1"},
        {"type": "http.request", "body": b"%00", "more_body": False},
    ]


@pytest.mark.asyncio
async def test_urlencoded_form_content_type_with_spaces_and_multiple_params_is_refused() -> (
    None
):
    content_type = b"  Application/X-WWW-Form-Urlencoded ; charset=utf-8; boundary=x"
    outcome = await _run(
        _http_scope(method="POST", headers=[(b"content-type", content_type)]),
        [_body(b"a=%00")],
    )

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422


@pytest.mark.asyncio
async def test_scope_without_query_string_key_reaches_application() -> None:
    scope = _http_scope()
    scope.pop("query_string")
    outcome = await _run(scope)

    assert outcome.reached is True
    assert outcome.sent == []


@pytest.mark.asyncio
async def test_nul_rejection_localizes_problem_response() -> None:
    outcome = await _run(
        _http_scope(b"search=%00", headers=[(b"accept-language", b"ru")])
    )

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422
    problem = json.loads(outcome.sent[1]["body"])
    assert problem["title"] == "Ошибка валидации"
    assert problem["detail"] == "Запрос содержит недопустимые символы"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "/events?search=%00",
        "/events?type=%00",
        "/events?location=a%00b",
        "/users?search=%00%00",
        "/chats/0198a000-0000-7000-8000-000000000001/messages/"
        "0198a000-0000-7000-8000-000000000002/reactions?emoji=%00",
    ],
)
async def test_application_rejects_nul_query_text_before_authentication(
    async_client: AsyncClient, path: str
) -> None:
    response = await async_client.request(
        "DELETE" if "reactions" in path else "GET", path
    )

    assert response.status_code == 422, response.text
    assert response.headers["content-type"].startswith("application/problem+json")


@pytest.mark.asyncio
async def test_application_rejects_nul_in_a_login_form(
    async_client: AsyncClient,
) -> None:
    response = await async_client.post(
        "/auth/login",
        data={"username": "student@example.com\x00", "password": make_test_password()},
    )

    assert response.status_code == 422, response.text


@pytest.mark.asyncio
async def test_application_lets_encoded_percent_sequences_through(
    async_client: AsyncClient,
) -> None:
    response = await async_client.get("/events?search=%2500")

    assert response.status_code == 401


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["POST", "PATCH"])
async def test_chat_message_text_with_nul_is_refused_in_a_multipart_form(
    async_client: AsyncClient, method: str
) -> None:
    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.preferred_locale = "en"
    service = AsyncMock()
    install_dishka_override(
        app, ChatMessageDispatcher=service, ChatMaintenanceService=service
    )
    app.dependency_overrides[get_current_user] = lambda: user
    path = f"/chats/{uuid.uuid4()}/messages"
    if method == "PATCH":
        path += f"/{uuid.uuid4()}"

    response = await async_client.request(
        method, path, files={"content": (None, "a\x00b")}
    )

    assert response.status_code == 422, response.text
    service.send_message.assert_not_awaited()
    service.edit_message.assert_not_awaited()


@pytest.mark.asyncio
async def test_chat_message_text_without_nul_still_reaches_the_dispatcher(
    async_client: AsyncClient,
) -> None:
    user = MagicMock(spec=models.User)
    user.id = uuid.uuid4()
    user.preferred_locale = "en"
    service = AsyncMock()
    service.edit_message.return_value = None
    install_dishka_override(app, ChatMaintenanceService=service)
    app.dependency_overrides[get_current_user] = lambda: user

    response = await async_client.patch(
        f"/chats/{uuid.uuid4()}/messages/{uuid.uuid4()}",
        files={"content": (None, "edited")},
    )

    assert response.status_code == 200, response.text
    service.edit_message.assert_awaited_once()


def test_nul_free_str_accepts_text_and_rejects_nul() -> None:
    from pydantic import TypeAdapter, ValidationError

    adapter = TypeAdapter(NulFreeStr)

    assert adapter.validate_python("привет\n\t😀") == "привет\n\t😀"
    with pytest.raises(ValidationError, match="invalid characters"):
        adapter.validate_python("a\x00b")


@pytest.mark.asyncio
async def test_nul_rejection_problem_instance_omits_origin_and_query_string() -> None:
    marker = uuid.uuid4().hex
    query = f"token={marker}&search=%00".encode("ascii")

    outcome = await _run(_http_scope(query))

    assert outcome.reached is False
    assert outcome.sent[0]["status"] == 422
    problem = json.loads(outcome.sent[1]["body"])
    assert problem["instance"] == "/api/v1/events"
    assert marker not in problem["instance"]
