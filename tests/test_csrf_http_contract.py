"""What a client and an operator see from the CSRF middleware."""

import asyncio
import contextvars
import hashlib
import hmac
import json
import re
import secrets
from collections.abc import Iterator
from contextlib import contextmanager
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from starlette.requests import Request

import app.auth.security as auth_security
from app.core import csrf as csrf_module
from app.core.config import settings
from app.core.csrf import CSRFMiddleware, signal_csrf_rotation
from app.core.middleware import request_id_ctx
from tests.helpers.log_events import captured_log_events

_SECRET = "k" * 32
_ANON = "0123456789abcdef" * 2
_NONCE = "n" * 43


def _signed(session_id: str, nonce: str = _NONCE, secret: str = _SECRET) -> str:
    mac = hmac.new(secret.encode(), (nonce + session_id).encode(), hashlib.sha256)
    return f"{nonce}.{mac.hexdigest()}"


class _App:
    """The application behind the middleware: records its call and answers."""

    def __init__(self, headers: list[tuple[bytes, bytes]] | None = None, act=None):
        self.headers, self.act = headers, act
        self.calls: list[tuple[Any, Any, Any]] = []

    async def __call__(self, scope, receive, send):
        self.calls.append((scope, receive, send))
        if scope["type"] != "http":
            return
        if self.act:
            self.act(scope)
        start: dict[str, Any] = {"type": "http.response.start", "status": 201}
        if self.headers is not None:
            start["headers"] = self.headers
        await send(start)
        await send({"type": "http.response.body", "body": b"done"})


def _scope(
    method: str = "POST",
    path: str = "/items",
    cookies: dict[str, str] | None = None,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    raw = [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]
    if cookies:
        value = "; ".join(f"{k}={v}" for k, v in cookies.items())
        raw.append((b"cookie", value.encode()))
    return {
        "type": "http",
        "method": method,
        "path": path,
        "query_string": b"",
        "headers": raw,
    }


async def _receive():
    return {"type": "http.request", "body": b"", "more_body": False}


async def _run(middleware, scope) -> list[dict[str, Any]]:
    sent: list[dict[str, Any]] = []

    async def send(message):
        sent.append(message)

    await middleware(scope, _receive, send)
    return sent


def _middleware(inner: _App, **options: Any) -> CSRFMiddleware:
    options.setdefault("csrf_hmac_secret", _SECRET)
    return CSRFMiddleware(inner, **options)


def _proof(session_id: str, **cookies: str) -> dict[str, Any]:
    token = _signed(session_id)
    return {
        "cookies": {"csrf_token": token, **cookies},
        "headers": {"X-CSRF-Token": token},
    }


def _cookies(sent: list[dict[str, Any]]) -> list[str]:
    return [
        value.decode("latin-1")
        for name, value in sent[0]["headers"]
        if name == b"set-cookie"
    ]


def _token(cookie: str) -> str:
    return cookie.split(";")[0].removeprefix("csrf_token=")


@contextmanager
def _events() -> Iterator[list[Any]]:
    holder = SimpleNamespace(logger=None)
    with (
        captured_log_events(holder) as events,
        patch.object(csrf_module, "_logger", holder.logger),
    ):
        yield events


@pytest.fixture
def jwt_session(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Access cookie ``good`` belongs to session ``jti-1``, once per entry."""
    answers = ["jti-1"] * 10

    def decode(token: str):
        if token != "good" or not answers:
            return None
        return {"jti": answers.pop()}

    monkeypatch.setattr(auth_security, "decode_token", decode)
    return answers


# Requests that pass through untouched


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "scope",
    [
        {"type": "lifespan"},
        _scope("OPTIONS"),
        _scope(headers={"Upgrade": "WebSocket"}),
        _scope(path="/internal/run"),
        _scope(headers={"Authorization": "Bearer abc"}),
    ],
    ids=["lifespan", "preflight", "websocket-upgrade", "exempt-path", "bearer"],
)
async def test_exempt_requests_reach_the_application_unchanged(scope) -> None:
    inner = _App()
    sent: list[dict[str, Any]] = []

    async def send(message):
        sent.append(message)

    middleware = _middleware(inner, exempt_prefixes=("/internal",))
    await middleware(scope, _receive, send)

    assert inner.calls == [(scope, _receive, send)]
    assert [m.get("headers") for m in sent] == [None] * len(sent)


@pytest.mark.asyncio
@pytest.mark.parametrize("cookie", ["access_token_v2", "access_token", "session_id"])
async def test_bearer_header_does_not_exempt_a_cookie_session(cookie: str) -> None:
    inner = _App()
    scope = _scope(headers={"Authorization": "Bearer abc"}, cookies={cookie: "v"})

    sent = await _run(_middleware(inner), scope)

    assert sent[0]["status"] == 403
    assert inner.calls == []


# Rejections


def _rejected(sent: list[dict[str, Any]]) -> None:
    body = sent[1]["body"]
    assert sent[0]["status"] == 403
    assert sent[0]["headers"] == [
        (b"content-type", b"application/problem+json"),
        (b"content-length", str(len(body)).encode()),
        (b"x-csrf-rejected", b"1"),
        (b"cache-control", b"private, no-store"),
    ]
    problem = json.loads(body)
    assert problem["title"] == "Access Denied"
    assert problem["detail"] == "CSRF token mismatch"
    assert problem["instance"] == "/items"


async def _run_without_request_id(middleware, scope) -> list[dict[str, Any]]:
    return await asyncio.create_task(
        _run(middleware, scope), context=contextvars.Context()
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("cookie", "header"), [(None, None), ("abc", None), (None, "abc")]
)
async def test_a_mutation_without_both_tokens_is_refused(cookie, header) -> None:
    scope = _scope(
        cookies={"csrf_token": cookie} if cookie else None,
        headers={"X-CSRF-Token": header} if header else None,
    )
    inner = _App()

    with _events() as events:
        sent = await _run_without_request_id(_middleware(inner), scope)

    _rejected(sent)
    assert inner.calls == []
    assert events == [
        {
            "event": "CSRF rejected (missing CSRF proof)",
            "log_level": "warning",
            "method": "POST",
            "path": "/items",
            "cookie_present": cookie is not None,
            "header_present": header is not None,
            "request_id": "",
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("cookie", "header", "event"),
    [
        (
            _signed(f"anon:{_ANON}"),
            "other",
            "CSRF rejected (CSRF proof mismatch)",
        ),
        (
            _signed("anon:someone-else"),
            _signed("anon:someone-else"),
            "CSRF rejected (invalid HMAC signature)",
        ),
    ],
    ids=["header-differs-from-cookie", "signed-for-another-session"],
)
@pytest.mark.parametrize("request_id", ["req-7", ""])
async def test_a_wrong_token_is_refused_and_reported(
    cookie: str, header: str, event: str, request_id: str
) -> None:
    scope = _scope(
        cookies={"csrf_token": cookie, "_csrf_anon_nonce": _ANON},
        headers={"X-CSRF-Token": header},
    )
    inner = _App()

    with _events() as events:
        if request_id:
            marker = request_id_ctx.set(request_id)
            try:
                sent = await _run(_middleware(inner), scope)
            finally:
                request_id_ctx.reset(marker)
        else:
            sent = await _run_without_request_id(_middleware(inner), scope)

    _rejected(sent)
    assert inner.calls == []
    assert events == [
        {
            "event": event,
            "log_level": "warning",
            "method": "POST",
            "path": "/items",
            "request_id": request_id,
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "token",
    [
        _signed(f"anon:{_ANON}", nonce="n" * 42),
        _signed(f"anon:{_ANON}", nonce="n" * 44),
        _NONCE,
        f"{_NONCE}.",
        f"{_signed(f'anon:{_ANON}')}.tail",
    ],
    ids=["short-nonce", "long-nonce", "no-mac", "empty-mac", "extra-part"],
)
async def test_a_malformed_signed_token_is_refused(token: str) -> None:
    scope = _scope(
        cookies={"csrf_token": token, "_csrf_anon_nonce": _ANON},
        headers={"X-CSRF-Token": token},
    )

    sent = await _run(_middleware(_App()), scope)

    assert sent[0]["status"] == 403


# Accepted requests and issued cookies


@pytest.mark.asyncio
async def test_a_valid_proof_reaches_the_application_and_keeps_the_cookie() -> None:
    inner = _App([(b"cache-control", b"public")])
    scope = _scope(**_proof(f"anon:{_ANON}", _csrf_anon_nonce=_ANON))

    sent = await _run(_middleware(inner), scope)

    assert inner.calls[0][:2] == (scope, _receive)
    assert sent == [
        {
            "type": "http.response.start",
            "status": 201,
            "headers": [(b"cache-control", b"public")],
        },
        {"type": "http.response.body", "body": b"done"},
    ]


@pytest.mark.asyncio
async def test_a_first_visit_gets_both_cookies_and_a_private_response() -> None:
    inner = _App([(b"Cache-Control", b"public"), (b"x-kept", b"1")])
    middleware = _middleware(
        inner, cookie_secure=False, cookie_samesite="lax", cookie_max_age=60
    )

    sent = await _run(middleware, _scope("GET"))

    assert sent[0]["status"] == 201
    assert sent[0]["headers"][:2] == [
        (b"x-kept", b"1"),
        (b"cache-control", b"private, no-store"),
    ]
    token_cookie, nonce_cookie = _cookies(sent)
    nonce = nonce_cookie.split(";")[0].removeprefix("_csrf_anon_nonce=")
    token = _token(token_cookie)
    assert token == _signed(f"anon:{nonce}", nonce=token.split(".")[0])
    assert token_cookie == f"csrf_token={token}; Path=/; Max-Age=60; SameSite=lax"
    assert nonce_cookie == (
        f"_csrf_anon_nonce={nonce}; Path=/; Max-Age=60; SameSite=lax; HttpOnly"
    )


@pytest.mark.asyncio
async def test_default_cookies_are_strict_secure_and_last_a_day() -> None:
    sent = await _run(_middleware(_App()), _scope("GET"))

    token_cookie, nonce_cookie = _cookies(sent)
    assert token_cookie.endswith("; Path=/; Max-Age=86400; SameSite=strict; Secure")
    assert nonce_cookie.endswith(
        "; Path=/; Max-Age=86400; SameSite=strict; HttpOnly; Secure"
    )


@pytest.mark.asyncio
async def test_the_nonce_keeps_its_size_whatever_the_library_default_is(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(secrets, "DEFAULT_ENTROPY", 16)

    signed = await _run(_middleware(_App()), _scope("GET"))
    monkeypatch.setattr(settings, "environment", "development")
    unsigned = await _run(CSRFMiddleware(_App()), _scope("GET"))

    assert len(_token(_cookies(signed)[0]).split(".")[0]) == 43
    assert len(_token(_cookies(unsigned)[0])) == 43


@pytest.mark.asyncio
async def test_a_signed_in_visitor_gets_a_token_bound_to_the_access_session(
    jwt_session: list[str],
) -> None:
    sent = await _run(
        _middleware(_App()), _scope("GET", cookies={"access_token_v2": "good"})
    )

    (token_cookie,) = _cookies(sent)
    token = _token(token_cookie)
    assert token == _signed("jti-1", nonce=token.split(".")[0])


@pytest.mark.asyncio
async def test_a_stale_cookie_is_replaced_on_a_read(jwt_session: list[str]) -> None:
    cookies = {"access_token_v2": "good", "csrf_token": _signed("jti-0")}

    sent = await _run(_middleware(_App()), _scope("GET", cookies=cookies))

    (token_cookie,) = _cookies(sent)
    token = _token(token_cookie)
    assert token == _signed("jti-1", nonce=token.split(".")[0])


@pytest.mark.asyncio
async def test_a_current_cookie_is_left_alone_on_a_read(
    jwt_session: list[str],
) -> None:
    cookies = {"access_token_v2": "good", "csrf_token": _signed("jti-1")}

    sent = await _run(_middleware(_App()), _scope("GET", cookies=cookies))

    assert sent[0].get("headers") is None


@pytest.mark.asyncio
async def test_a_mutation_does_not_replace_the_cookie_it_was_checked_with(
    jwt_session: list[str],
) -> None:
    """The session ending during the request does not change a plain response."""
    del jwt_session[1:]
    proof = _proof("jti-1", access_token_v2="good")

    sent = await _run(_middleware(_App()), _scope(**proof))

    assert sent[0].get("headers") is None


def _login(session_id: str | None):
    def act(scope):
        from starlette.requests import Request

        signal_csrf_rotation(Request(scope), session_id=session_id)

    return act


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["POST", "GET"])
async def test_login_binds_the_new_token_to_the_new_session(method: str) -> None:
    proof = _proof(f"anon:{_ANON}", _csrf_anon_nonce=_ANON)
    inner = _App(act=_login("jti-new"))

    sent = await _run(_middleware(inner, cookie_max_age=60), _scope(method, **proof))

    token_cookie, nonce_cookie = _cookies(sent)
    token = _token(token_cookie)
    assert token == _signed("jti-new", nonce=token.split(".")[0])
    assert token.split(".")[0] != _NONCE
    assert nonce_cookie == (
        f"_csrf_anon_nonce={_ANON}; Path=/; Max-Age=60; "
        "SameSite=strict; HttpOnly; Secure"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("anon", [None, "not-a-nonce"])
async def test_rotation_does_not_refresh_a_missing_or_invalid_anonymous_cookie(
    anon: str | None,
) -> None:
    cookies = {"_csrf_anon_nonce": anon} if anon else None
    inner = _App(act=_login("jti-new"))

    sent = await _run(_middleware(inner), _scope("GET", cookies=cookies))

    (token_cookie,) = _cookies(sent)
    assert token_cookie.startswith("csrf_token=")


@pytest.mark.asyncio
async def test_rotation_keeps_the_session_that_authorised_the_request(
    jwt_session: list[str],
) -> None:
    """The access token may expire while the request is being handled."""
    del jwt_session[1:]
    proof = _proof("jti-1", access_token_v2="good")
    inner = _App(act=_login(None))

    sent = await _run(_middleware(inner), _scope(**proof))

    (token_cookie,) = _cookies(sent)
    token = _token(token_cookie)
    assert token == _signed("jti-1", nonce=token.split(".")[0])


@pytest.mark.asyncio
async def test_a_malformed_anonymous_cookie_is_replaced_and_not_bound() -> None:
    scope = _scope("GET", cookies={"_csrf_anon_nonce": "chosen-by-someone"})

    sent = await _run(_middleware(_App()), scope)

    token_cookie, nonce_cookie = _cookies(sent)
    nonce = nonce_cookie.split(";")[0].removeprefix("_csrf_anon_nonce=")
    assert re.fullmatch("[0-9a-f]{32}", nonce)
    token = _token(token_cookie)
    assert token == _signed(f"anon:{nonce}", nonce=token.split(".")[0])


# Configuration


@pytest.mark.parametrize(("material", "size"), [("short", 5), ("é" * 15 + "a", 31)])
def test_a_short_secret_is_refused_with_its_size_and_a_remedy(
    material: str, size: int
) -> None:
    with pytest.raises(ValueError) as error:
        CSRFMiddleware(_App(), csrf_hmac_secret=material)

    assert str(error.value) == (
        f"CSRF_HMAC_SECRET is too short ({size} bytes after UTF-8 encoding). "
        "Minimum 32 bytes required for HMAC-SHA256 security margin. Generate with: "
        'python -c "import secrets; print(secrets.token_hex(32))"'
    )


def test_production_refuses_to_start_without_a_secret(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "environment", "production")

    with pytest.raises(RuntimeError) as error:
        CSRFMiddleware(_App())

    assert str(error.value) == (
        "CSRF_HMAC_SECRET must be configured in non-development environments. "
        "Unsigned CSRF fallback is NOT acceptable in production "
        "(subdomain fixation attack vector — OWASP CSRF Cheat Sheet). "
        'Generate with: python -c "import secrets; print(secrets.token_hex(32))"'
    )


@pytest.mark.asyncio
async def test_development_without_a_secret_warns_and_compares_tokens_only(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "environment", "development")

    with _events() as events:
        middleware = CSRFMiddleware(_App())
    sent = await _run(
        middleware,
        _scope(cookies={"csrf_token": "abc"}, headers={"X-CSRF-Token": "abc"}),
    )

    assert sent[0]["status"] == 201
    assert events == [
        {
            "event": (
                "RZ-003: CSRF signing key is not configured. "
                "Falling back to unsigned Double-Submit pattern (development only)."
            ),
            "log_level": "warning",
            "vulnerability": "subdomain fixation",
            "recommendation": "Configure the CSRF signing key in production.",
        }
    ]


def test_a_next_session_binding_does_not_change_the_one_validated() -> None:
    nonce = "a" * 32
    request = Request(
        {
            "type": "http",
            "headers": [(b"cookie", f"_csrf_anon_nonce={nonce}".encode("latin-1"))],
            "state": {"_csrf_next_session_id": "another-session"},
        }
    )

    assert csrf_module._extract_session_id(request) == f"anon:{nonce}"
