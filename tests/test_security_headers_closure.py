"""Branch closure tests for ASGI security-header response handling."""

from unittest.mock import MagicMock

import pytest

from app.core.config import Settings
from app.core.security_headers import SecurityHeadersMiddleware


def _settings():
    settings = MagicMock(spec=Settings)
    settings.should_inject_csp_nonce = True
    settings.security_csp_report_only_effective = False
    settings.build_csp_policy.side_effect = lambda nonce=None, report_only=False: (
        f"default-src 'self'; script-src 'nonce-{nonce}'"
    )
    settings.security_hsts_enabled_effective = False
    settings.coop_enabled = False
    settings.coep_enabled = False
    settings.corp_enabled = False
    settings.security_x_frame_options = ""
    settings.security_permissions_policy = ""
    settings.security_x_content_type_options = "nosniff"
    settings.security_referrer_policy = ""
    return settings


async def _receive():
    return {"type": "http.disconnect"}


@pytest.mark.asyncio
async def test_event_stream_marker_in_non_api_path_skips_html_buffering():
    sent = []

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/html; charset=utf-8")],
            }
        )
        await send(
            {"type": "http.response.body", "body": b"stream", "more_body": False}
        )

    middleware = SecurityHeadersMiddleware(app, settings=_settings())
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/events/api/events/stream",
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await middleware(scope, _receive, send)

    assert [message["type"] for message in sent] == [
        "http.response.start",
        "http.response.body",
    ]


@pytest.mark.asyncio
async def test_html_overflow_after_fallback_sends_later_chunks_directly():
    sent = []
    chunks = [
        b"<html>" + b"a" * (30 * 1024 - 6),
        b"b" * (30 * 1024),
        b"c" * (30 * 1024),
        b"tail",
    ]

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/html")],
            }
        )
        for index, chunk in enumerate(chunks):
            await send(
                {
                    "type": "http.response.body",
                    "body": chunk,
                    "more_body": index < len(chunks) - 1,
                }
            )

    middleware = SecurityHeadersMiddleware(app, settings=_settings())
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/large",
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await middleware(scope, _receive, send)

    body_messages = [
        message for message in sent if message["type"] == "http.response.body"
    ]
    assert body_messages[-1]["body"] == b"tail"


@pytest.mark.asyncio
async def test_static_headers_emit_exact_wire_tuples_and_trimmed_values():
    settings = _settings()
    settings.should_inject_csp_nonce = False
    settings.security_csp_report_only_effective = True
    settings.build_csp_policy.side_effect = None
    settings.build_csp_policy.return_value = "default-src 'self'"
    settings.security_hsts_enabled_effective = True
    settings.security_hsts_max_age = 31536000
    settings.security_hsts_include_subdomains = True
    settings.security_hsts_preload = True
    settings.coop_enabled = True
    settings.coep_enabled = True
    settings.coep_header_value = "require-corp"
    settings.corp_enabled = True
    settings.corp_header_value = "same-site"
    settings.security_x_frame_options = "  DENY  "
    settings.security_permissions_policy = "  camera=()  "
    settings.security_x_content_type_options = "  nosniff  "
    settings.security_referrer_policy = "  no-referrer  "

    sent = []

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok", "more_body": False})

    middleware = SecurityHeadersMiddleware(app, settings=settings)
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/page",
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await middleware(scope, _receive, send)

    assert sent[0]["headers"] == [
        (b"Content-Security-Policy-Report-Only", b"default-src 'self'"),
        (
            b"Strict-Transport-Security",
            b"max-age=31536000; includeSubDomains; preload",
        ),
        (b"Cross-Origin-Opener-Policy", b"same-origin"),
        (b"Cross-Origin-Embedder-Policy", b"require-corp"),
        (b"Cross-Origin-Resource-Policy", b"same-site"),
        (b"X-Frame-Options", b"DENY"),
        (b"Permissions-Policy", b"camera=()"),
        (b"X-Content-Type-Options", b"nosniff"),
        (b"Referrer-Policy", b"no-referrer"),
    ]


@pytest.mark.asyncio
async def test_enforcing_csp_builds_shadow_report_only_header():
    settings = _settings()
    settings.should_inject_csp_nonce = False
    settings.security_x_content_type_options = ""
    settings.build_csp_policy.side_effect = None
    settings.build_csp_policy.return_value = (
        "default-src 'self'; Upgrade-Insecure-Requests; script-src 'self'"
    )

    sent = []

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok", "more_body": False})

    middleware = SecurityHeadersMiddleware(app, settings=settings)
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/page",
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await middleware(scope, _receive, send)

    assert sent[0]["headers"] == [
        (
            b"Content-Security-Policy",
            b"default-src 'self'; Upgrade-Insecure-Requests; script-src 'self'",
        ),
        (
            b"Content-Security-Policy-Report-Only",
            b"default-src 'self'; script-src 'self'; report-uri /api/v1/csp-report",
        ),
    ]

    settings.build_csp_policy.return_value = (
        "default-src 'self'; Report-URI https://reports.example/csp"
    )
    sent.clear()
    await middleware(scope, _receive, send)
    assert sent[0]["headers"][1] == (
        b"Content-Security-Policy-Report-Only",
        b"default-src 'self'; Report-URI https://reports.example/csp",
    )


@pytest.mark.asyncio
async def test_hsts_without_optional_flags_and_blank_static_headers_skipped():
    settings = _settings()
    settings.should_inject_csp_nonce = False
    settings.security_csp_report_only_effective = True
    settings.build_csp_policy.side_effect = None
    settings.build_csp_policy.return_value = "default-src 'self'"
    settings.security_hsts_enabled_effective = True
    settings.security_hsts_max_age = 600
    settings.security_hsts_include_subdomains = False
    settings.security_hsts_preload = False
    settings.security_x_frame_options = "   "
    settings.security_permissions_policy = "   "
    settings.security_x_content_type_options = "   "
    settings.security_referrer_policy = "   "

    sent = []

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok", "more_body": False})

    middleware = SecurityHeadersMiddleware(app, settings=settings)
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/page",
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await middleware(scope, _receive, send)

    assert sent[0]["headers"] == [
        (b"Content-Security-Policy-Report-Only", b"default-src 'self'"),
        (b"Strict-Transport-Security", b"max-age=600"),
    ]


@pytest.mark.asyncio
async def test_strips_conflicting_headers_handles_missing_headers_and_forwards_receive():
    settings = _settings()
    settings.should_inject_csp_nonce = False
    settings.security_csp_report_only_effective = True
    settings.build_csp_policy.side_effect = None
    settings.build_csp_policy.return_value = "default-src 'self'"

    received = []
    sent = []

    async def receive():
        return {"type": "http.request", "body": b"req-body", "more_body": False}

    async def send(message):
        sent.append(message)

    async def missing_headers_app(scope, call_receive, call_send):
        received.append(await call_receive())
        await call_send({"type": "http.response.start", "status": 200})
        await call_send(
            {"type": "http.response.body", "body": b"ok", "more_body": False}
        )

    middleware = SecurityHeadersMiddleware(missing_headers_app, settings=settings)
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/items",
        "query_string": b"",
        "headers": [],
    }
    await middleware(scope, receive, send)

    assert received == [
        {"type": "http.request", "body": b"req-body", "more_body": False}
    ]
    assert sent[0]["headers"] == [
        (b"Content-Security-Policy-Report-Only", b"default-src 'self'"),
        (b"X-Content-Type-Options", b"nosniff"),
    ]

    sent.clear()

    async def conflicting_headers_app(scope, _call_receive, call_send):
        await call_send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [
                    (b"x-custom", b"keep"),
                    (b"X-Content-Type-Options", b"sniff"),
                    (b"content-security-policy", b"old"),
                    (b"Content-Security-Policy-Report-Only", b"old-ro"),
                ],
            }
        )
        await call_send(
            {"type": "http.response.body", "body": b"ok", "more_body": False}
        )

    await SecurityHeadersMiddleware(conflicting_headers_app, settings=settings)(
        scope, receive, send
    )
    assert sent[0]["headers"] == [
        (b"x-custom", b"keep"),
        (b"Content-Security-Policy-Report-Only", b"default-src 'self'"),
        (b"X-Content-Type-Options", b"nosniff"),
    ]


@pytest.mark.asyncio
async def test_non_http_scope_forwards_exact_arguments():
    seen = []

    async def app(scope, receive, send):
        seen.append((scope, receive, send))

    async def send(_message):
        return None

    scope = {"type": "lifespan"}
    await SecurityHeadersMiddleware(app, settings=_settings())(scope, _receive, send)
    assert seen == [(scope, _receive, send)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path",
    [
        "/static/page.html",
        "/health",
        "/healthz",
        "/ready",
        "/metrics",
        "/api/v1/health",
        "/api/v1/health/db",
    ],
)
async def test_static_and_exempt_paths_omit_csp_and_nonce_for_html(path: str):
    sent = []

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/html; charset=utf-8")],
            }
        )
        await send(
            {
                "type": "http.response.body",
                "body": b"<script nonce='__CSP_NONCE__'></script>",
                "more_body": False,
            }
        )

    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await SecurityHeadersMiddleware(app, settings=_settings())(scope, _receive, send)

    assert "state" not in scope
    assert sent[0]["headers"] == [
        (b"content-type", b"text/html; charset=utf-8"),
        (b"X-Content-Type-Options", b"nosniff"),
    ]
    assert sent[1]["body"] == b"<script nonce='__CSP_NONCE__'></script>"


@pytest.mark.asyncio
async def test_nonce_disabled_skips_nonce_generation_and_body_replacement():
    settings = _settings()
    settings.should_inject_csp_nonce = False
    settings.build_csp_policy.side_effect = None
    settings.build_csp_policy.return_value = "default-src 'self'"
    sent = []

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/html")],
            }
        )
        await send(
            {
                "type": "http.response.body",
                "body": b"<script nonce='__CSP_NONCE__'></script>",
                "more_body": False,
            }
        )

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/page",
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await SecurityHeadersMiddleware(app, settings=settings)(scope, _receive, send)

    assert "state" not in scope
    settings.build_csp_policy.assert_called_once_with(nonce=None, report_only=False)
    assert sent[1]["body"] == b"<script nonce='__CSP_NONCE__'></script>"


@pytest.mark.asyncio
@pytest.mark.parametrize("include_path", [True, False])
async def test_html_nonce_injection_updates_content_length_and_emits_exact_asgi_frames(
    include_path: bool,
):
    sent = []
    captured_nonce = ""
    raw_body = b'<script nonce="__CSP_NONCE__">ok</script>'

    async def app(scope, receive, send):
        nonlocal captured_nonce
        captured_nonce = scope["state"]["csp_nonce"]
        await send(
            {
                "type": "http.response.start",
                "status": 201,
                "headers": [
                    (b"content-type", b"text/html; charset=utf-8"),
                    (b"Content-Length", b"1"),
                ],
            }
        )
        await send(
            {
                "type": "http.response.body",
                "body": raw_body,
                "more_body": False,
            }
        )

    scope = {
        "type": "http",
        "method": "GET",
        "query_string": b"",
        "headers": [],
    }
    if include_path:
        scope["path"] = "/page"

    async def send(message):
        sent.append(message)

    await SecurityHeadersMiddleware(app, settings=_settings())(scope, _receive, send)

    assert isinstance(captured_nonce, str) and len(captured_nonce) >= 16
    expected_body = raw_body.replace(b"__CSP_NONCE__", captured_nonce.encode("utf-8"))
    assert len(sent) == 2
    assert set(sent[0].keys()) == {"type", "status", "headers"}
    assert sent[0]["type"] == "http.response.start"
    assert sent[0]["status"] == 201
    assert (
        b"content-length",
        str(len(expected_body)).encode("latin-1"),
    ) in sent[0]["headers"]
    assert (
        b"Content-Security-Policy",
        f"default-src 'self'; script-src 'nonce-{captured_nonce}'".encode("latin-1"),
    ) in sent[0]["headers"]
    assert sent[1] == {
        "type": "http.response.body",
        "body": expected_body,
        "more_body": False,
    }


@pytest.mark.asyncio
async def test_html_event_stream_content_type_is_not_buffered():
    sent = []

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/html; event-stream")],
            }
        )
        await send(
            {
                "type": "http.response.body",
                "body": b"__CSP_NONCE__",
                "more_body": False,
            }
        )

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/page",
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await SecurityHeadersMiddleware(app, settings=_settings())(scope, _receive, send)

    assert sent[1]["body"] == b"__CSP_NONCE__"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("body_size", "should_replace"), [(65536, True), (65537, False)]
)
async def test_html_buffer_enforces_exact_64kb_boundary(
    body_size: int, should_replace: bool
):
    sent = []
    captured_nonce = ""
    placeholder = b"__CSP_NONCE__"
    body = placeholder + (b"x" * (body_size - len(placeholder)))

    async def app(scope, receive, send):
        nonlocal captured_nonce
        captured_nonce = scope["state"]["csp_nonce"]
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/html")],
            }
        )
        await send({"type": "http.response.body", "body": body, "more_body": False})

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/boundary",
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await SecurityHeadersMiddleware(app, settings=_settings())(scope, _receive, send)

    if should_replace:
        assert placeholder not in sent[1]["body"]
        assert sent[1]["body"].startswith(captured_nonce.encode("utf-8"))
        assert sent[1]["more_body"] is False
    else:
        assert sent[1]["body"].startswith(placeholder)


@pytest.mark.asyncio
async def test_html_overflow_emits_single_start_and_exact_streaming_frames():
    sent = []
    chunks = [
        b"<html>" + b"a" * (30 * 1024 - 6),
        b"b" * (30 * 1024),
        b"c" * (30 * 1024),
        b"tail",
    ]

    async def app(scope, receive, send):
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"text/html")],
            }
        )
        for index, chunk in enumerate(chunks):
            await send(
                {
                    "type": "http.response.body",
                    "body": chunk,
                    "more_body": index < len(chunks) - 1,
                }
            )

    scope = {
        "type": "http",
        "method": "GET",
        "path": "/large",
        "query_string": b"",
        "headers": [],
    }

    async def send(message):
        sent.append(message)

    await SecurityHeadersMiddleware(app, settings=_settings())(scope, _receive, send)

    assert len(sent) == 5
    assert sent[0]["type"] == "http.response.start"
    assert sent[0]["status"] == 200
    assert sent[1] == {
        "type": "http.response.body",
        "body": chunks[0],
        "more_body": True,
    }
    assert sent[2] == {
        "type": "http.response.body",
        "body": chunks[1],
        "more_body": True,
    }
    assert sent[3] == {
        "type": "http.response.body",
        "body": chunks[2],
        "more_body": True,
    }
    assert sent[4] == {
        "type": "http.response.body",
        "body": b"tail",
        "more_body": False,
    }
