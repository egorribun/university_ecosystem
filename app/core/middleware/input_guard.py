"""Reject NUL characters in request text before they reach a handler."""

from __future__ import annotations

from urllib.parse import unquote_to_bytes

from starlette.requests import Request
from starlette.status import HTTP_422_UNPROCESSABLE_CONTENT
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.exceptions.handlers import asgi_json_problem
from app.core.localization import resolve_locale

_FORM_CONTENT_TYPE = b"application/x-www-form-urlencoded"
_BODY_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})


def contains_nul(value: bytes) -> bool:
    """Return True when *value* holds a NUL byte, literally or percent-encoded."""
    return b"\x00" in unquote_to_bytes(value)


def _is_urlencoded_form(scope: Scope) -> bool:
    if scope["method"] not in _BODY_METHODS:
        return False
    for name, value in scope["headers"]:
        if name == b"content-type":
            media_type: bytes = value.split(b";", 1)[0].strip().lower()
            return media_type == _FORM_CONTENT_TYPE
    return False


class NulCharacterGuardMiddleware:
    """Answer 422 for a query string or form body that carries a NUL character.

    PostgreSQL rejects NUL in text parameters (SQLSTATE 22021), so a ``%00`` in
    a free-text query parameter or urlencoded form field would otherwise surface
    as a 500. These inputs are untyped text for most routes, so the guard sits at
    the boundary instead of in each handler. A urlencoded body is small (the size
    guard in front of this middleware caps it) and is replayed to the handler.
    Multipart text fields are validated per route with ``NulFreeStr``, because
    a multipart body can carry large uploads that must stay streamed.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        if contains_nul(scope.get("query_string", b"")):
            await self._reject(scope, receive, send)
            return

        if _is_urlencoded_form(scope):
            messages, body = await self._read_body(receive)
            if contains_nul(body):
                await self._reject(scope, receive, send)
                return
            receive = self._replay(messages, receive)

        await self.app(scope, receive, send)

    @staticmethod
    async def _read_body(receive: Receive) -> tuple[list[Message], bytes]:
        messages: list[Message] = []
        chunks: list[bytes] = []
        while True:
            message = await receive()
            messages.append(message)
            if message["type"] != "http.request":
                return messages, b"".join(chunks)
            chunks.append(message.get("body", b""))
            if not message.get("more_body", False):
                return messages, b"".join(chunks)

    @staticmethod
    def _replay(messages: list[Message], receive: Receive) -> Receive:
        pending = list(messages)

        async def replay() -> Message:
            if pending:
                return pending.pop(0)
            return await receive()

        return replay

    @staticmethod
    async def _reject(scope: Scope, receive: Receive, send: Send) -> None:
        request = Request(scope, receive)
        await asgi_json_problem(
            send,
            status_code=HTTP_422_UNPROCESSABLE_CONTENT,
            title_key="titles.validation_error",
            detail_key="errors.common.invalid_characters",
            locale=resolve_locale(request=request),
            instance=str(request.url),
        )
