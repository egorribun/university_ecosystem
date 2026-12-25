"""Responses as they leave the security header middleware."""

from typing import Any

import pytest

from app.core.security_headers import SecurityHeadersMiddleware

_PLACEHOLDER = b"__CSP_NONCE__"
_HTML = [(b"content-type", b"text/html")]


class _Settings:
    should_inject_csp_nonce = True
    security_csp_report_only_effective = True
    security_hsts_enabled_effective = True
    security_hsts_max_age = 600
    security_hsts_include_subdomains = False
    security_hsts_preload = False
    coop_enabled = coep_enabled = corp_enabled = True
    coep_header_value = "require-corp"
    corp_header_value = "same-site"
    security_x_frame_options = "DENY"
    security_permissions_policy = "camera=()"
    security_x_content_type_options = "nosniff"
    security_referrer_policy = "no-referrer"
    policy = "default-src 'self'"

    def build_csp_policy(self, *, nonce, report_only):
        return f"{self.policy}; script-src 'nonce-{nonce}'" if nonce else self.policy


def _app(start_headers, *bodies):
    async def app(scope, receive, send):
        await send(
            {"type": "http.response.start", "status": 202, "headers": start_headers}
        )
        for body in bodies:
            await send({"type": "http.response.body", **body})

    return app


async def _run(app, path: str = "/page", settings: Any = None):
    sent: list[dict[str, Any]] = []
    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "query_string": b"",
        "headers": [],
    }

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    middleware = SecurityHeadersMiddleware(app, settings=settings or _Settings())
    await middleware(scope, receive, send)
    nonce = scope.get("state", {}).get("csp_nonce")
    return sent, nonce


@pytest.mark.asyncio
async def test_static_policy_headers_use_their_standard_names() -> None:
    sent, _ = await _run(_app([], {"body": b"ok"}), path="/static/a.js")

    assert sent[0]["headers"] == [
        (b"Strict-Transport-Security", b"max-age=600"),
        (b"Cross-Origin-Opener-Policy", b"same-origin"),
        (b"Cross-Origin-Embedder-Policy", b"require-corp"),
        (b"Cross-Origin-Resource-Policy", b"same-site"),
        (b"X-Frame-Options", b"DENY"),
        (b"Permissions-Policy", b"camera=()"),
        (b"X-Content-Type-Options", b"nosniff"),
        (b"Referrer-Policy", b"no-referrer"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/static/a.svg", "/health"])
async def test_a_policy_of_the_application_is_dropped_on_exempt_paths(path) -> None:
    upstream = [
        (b"content-security-policy", b"default-src *"),
        (b"content-security-policy-report-only", b"default-src *"),
    ]

    sent, _ = await _run(_app(upstream, {"body": b"ok"}), path=path)

    names = [name.lower() for name, _ in sent[0]["headers"]]
    assert b"content-security-policy" not in names
    assert b"content-security-policy-report-only" not in names


@pytest.mark.asyncio
async def test_the_nonce_is_128_bits_and_appears_in_the_policy() -> None:
    sent, nonce = await _run(_app(_HTML, {"body": b"ok"}))

    assert len(nonce) == 22
    assert (
        b"Content-Security-Policy-Report-Only",
        f"default-src 'self'; script-src 'nonce-{nonce}'".encode(),
    ) in sent[0]["headers"]


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/api/page", "/static/page.html"])
async def test_html_outside_pages_is_streamed_as_the_application_sent_it(
    path: str,
) -> None:
    app = _app(
        _HTML,
        {"body": _PLACEHOLDER, "more_body": True},
        {"body": b"end", "more_body": False},
    )

    sent, nonce = await _run(app, path=path)

    assert nonce is None
    assert sent[1:] == [
        {"type": "http.response.body", "body": _PLACEHOLDER, "more_body": True},
        {"type": "http.response.body", "body": b"end", "more_body": False},
    ]


@pytest.mark.asyncio
async def test_a_page_sent_in_parts_leaves_as_one_body_with_the_nonce() -> None:
    app = _app(
        [*_HTML, (b"content-length", b"99")],
        {"body": b"<a>__CSP_", "more_body": True},
        {"body": b"NONCE__</a>"},
    )

    sent, nonce = await _run(app)

    body = f"<a>{nonce}</a>".encode()
    assert [m["type"] for m in sent] == ["http.response.start", "http.response.body"]
    assert sent[0]["status"] == 202
    assert (b"content-length", str(len(body)).encode()) in sent[0]["headers"]
    assert sent[1] == {
        "type": "http.response.body",
        "body": body,
        "more_body": False,
    }


@pytest.mark.asyncio
async def test_a_page_ending_without_a_body_key_is_still_sent() -> None:
    app = _app(_HTML, {"body": b"<p>", "more_body": True}, {})

    sent, _ = await _run(app)

    assert sent[1]["body"] == b"<p>"


@pytest.mark.asyncio
async def test_a_page_that_is_not_utf8_is_sent_unchanged() -> None:
    body = b"\xff" + _PLACEHOLDER

    sent, _ = await _run(_app(_HTML, {"body": body}))

    assert sent[1]["body"] == body


@pytest.mark.asyncio
async def test_an_oversized_page_is_streamed_with_the_security_headers() -> None:
    first = b"a" * 40000
    app = _app(
        _HTML,
        {"body": first, "more_body": True},
        {"body": first, "more_body": True},
        {"body": b"end"},
    )

    sent, _ = await _run(app)

    assert sent[0]["type"] == "http.response.start"
    assert sent[0]["status"] == 202
    assert (b"X-Frame-Options", b"DENY") in sent[0]["headers"]
    assert [m["body"] for m in sent[1:]] == [first, first, b"end"]


@pytest.mark.asyncio
async def test_a_report_endpoint_with_two_targets_is_kept_alone() -> None:
    settings = _Settings()
    settings.should_inject_csp_nonce = False
    settings.security_csp_report_only_effective = False
    settings.policy = "report-uri /first /second"

    sent, _ = await _run(_app([], {"body": b"ok"}), settings=settings)

    assert sent[0]["headers"][:2] == [
        (b"Content-Security-Policy", b"report-uri /first /second"),
        (b"Content-Security-Policy-Report-Only", b"report-uri /first /second"),
    ]


@pytest.mark.asyncio
async def test_hsts_names_every_enabled_option() -> None:
    settings = _Settings()
    settings.security_hsts_include_subdomains = True
    settings.security_hsts_preload = True

    sent, _ = await _run(_app([], {"body": b"ok"}), settings=settings)

    assert (
        b"Strict-Transport-Security",
        b"max-age=600; includeSubDomains; preload",
    ) in sent[0]["headers"]
