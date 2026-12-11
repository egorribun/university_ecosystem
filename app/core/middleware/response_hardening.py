"""Custom HTTP Response Hardening."""

from __future__ import annotations

from collections.abc import Callable, Coroutine
from typing import TYPE_CHECKING, Any

from fastapi import Request
from starlette.datastructures import MutableHeaders
from starlette.responses import Response

if TYPE_CHECKING:
    from starlette.types import ASGIApp, Message, Receive, Scope, Send


def _ensure_vary_on_headers(headers: MutableHeaders, header_name: str) -> None:
    # PERF-14-02 (audit Wave 14): Use a set for O(1) membership check instead
    # of the previous list + linear scan.  Called 1-3 times per response with
    # CORS, so the micro-optimisation accumulates across all HTTP traffic.
    existing = headers.get("Vary")
    if not existing:
        headers["Vary"] = header_name
        return
    values = {v.strip() for v in existing.split(",")}
    if header_name not in values:
        values.add(header_name)
        headers["Vary"] = ", ".join(sorted(values))


def _ensure_vary_header(response: Response, header_name: str) -> None:
    _ensure_vary_on_headers(response.headers, header_name)


def _apply_response_hardening_headers(
    headers: MutableHeaders,
    *,
    path: str,
    method: str,
    status_code: int,
    has_acrh: bool,
) -> None:
    if path.startswith("/static/") and status_code == 200:
        # Encourage browsers to keep avatars locally without marking them immutable.
        headers.setdefault("Cache-Control", "public, max-age=86400")
    # TD-21-07 (audit 2026-03-25 Wave 21): Signal API v1 sunset to consumers.
    # The Deprecation/Sunset headers follow RFC 8594 and RFC 8288.
    # Clients that parse these headers can warn operators and start migration.
    if path.startswith("/api/v1"):
        headers.setdefault("Deprecation", "true")
        headers.setdefault("Sunset", "2026-12-31T00:00:00Z")
        headers.setdefault("Link", '</api/v2>; rel="successor-version"')

    acao = headers.get("access-control-allow-origin")
    if acao and acao != "*":
        _ensure_vary_on_headers(headers, "Origin")
        if method == "OPTIONS":
            _ensure_vary_on_headers(headers, "Access-Control-Request-Method")
            if has_acrh:
                _ensure_vary_on_headers(headers, "Access-Control-Request-Headers")


class ResponseHardeningMiddleware:
    """Pure ASGI response hardening middleware (PERF-012: zero body buffering)."""

    def __init__(self, app: ASGIApp) -> None:
        self._app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return

        path = str(scope.get("path", ""))
        method = str(scope.get("method", "GET")).upper()
        has_acrh = any(
            name.lower() == b"access-control-request-headers" and bool(value)
            for name, value in scope.get("headers", ())
        )

        async def _send_hardened(message: Message) -> None:
            if message["type"] == "http.response.start":
                message_out: dict[str, Any] = {
                    **message,
                    "headers": list(message.get("headers", ())),
                }
                headers = MutableHeaders(scope=message_out)
                _apply_response_hardening_headers(
                    headers,
                    path=path,
                    method=method,
                    status_code=int(message["status"]),
                    has_acrh=has_acrh,
                )
                await send(message_out)
                return
            await send(message)

        await self._app(scope, receive, _send_hardened)


async def http_response_hardening(
    request: Request, call_next: Callable[[Request], Coroutine[Any, Any, Response]]
) -> Response:
    response = await call_next(request)
    _apply_response_hardening_headers(
        response.headers,
        path=request.url.path,
        method=request.method.upper(),
        status_code=response.status_code,
        has_acrh=bool(request.headers.get("access-control-request-headers")),
    )
    return response
