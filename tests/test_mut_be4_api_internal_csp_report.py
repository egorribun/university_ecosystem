"""Mutation tests for app.api.internal.csp_report."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from types import SimpleNamespace

import pytest
from starlette.datastructures import Headers

from app.api.internal.csp_report import (
    _read_body_with_limit,
    _redact_reset_password_path,
    _sanitize_uri_for_log,
    _truncate,
)


def _logged_messages(caplog: pytest.LogCaptureFixture, level: int) -> list[str]:
    messages: list[str] = []
    for record in caplog.records:
        if record.levelno != level:
            continue
        if isinstance(record.msg, dict) and isinstance(record.msg.get("message"), str):
            messages.append(record.msg["message"])
        else:
            messages.append(record.getMessage())
    return messages


def _make_request(
    chunks: list[bytes],
    headers: dict[str, str] | None = None,
) -> SimpleNamespace:
    async def stream() -> AsyncIterator[bytes]:
        for chunk in chunks:
            yield chunk

    return SimpleNamespace(headers=Headers(headers or {}), stream=stream)


def test_truncate_handles_none_non_string_and_limit() -> None:
    assert _truncate(None) is None
    assert _truncate(12345) == "12345"
    assert _truncate("abcdef", limit=3) == "abc"
    assert _truncate("a" * 205) == "a" * 200


def test_redact_reset_password_path_covers_escapes_backslashes_and_case() -> None:
    with pytest.raises(ValueError) as bad_escape:
        _redact_reset_password_path("/reset-password%2/reset-item")
    assert str(bad_escape.value) == "malformed path escape"

    with pytest.raises(UnicodeDecodeError):
        _redact_reset_password_path("/assets/%FF")

    assert (
        _redact_reset_password_path(r"/app/Reset-Password\%2F/reset-item")
        == "/app/Reset-Password/[REDACTED]"
    )
    assert (
        _redact_reset_password_path("/app/reset-password/first/second")
        == "/app/reset-password/[REDACTED]"
    )
    assert _redact_reset_password_path("/app/reset-password") == "/app/reset-password"
    assert (
        _redact_reset_password_path("/assets/app%20bundle.js")
        == "/assets/app%20bundle.js"
    )


@pytest.mark.parametrize(
    ("raw_uri", "expected"),
    [
        (None, None),
        (123, "[REDACTED]"),
        ("  inline  ", "inline"),
        ("eval", "eval"),
        ("wasm-eval", "wasm-eval"),
        ("Data:text/plain,sample", "data:"),
        ("https://portal.example.test:invalid/path", "[REDACTED]"),
        ("ftp://portal.example.test/script.js", "[REDACTED]"),
        ("http:///missing-host", "[REDACTED]"),
        ("http://:80/path", "[REDACTED]"),
        ("https://bad host.example.test/path", "[REDACTED]"),
        ("HTTP://portal.example.test", "http://portal.example.test/"),
        (
            "https://portal.example.test:8443/app/reset-password/reset-item?a=1#h",
            "https://portal.example.test:8443/app/reset-password/[REDACTED]",
        ),
        (
            "https://[2001:db8::1]:8443/assets/app.js",
            "https://[2001:db8::1]:8443/assets/app.js",
        ),
    ],
)
def test_sanitize_uri_for_log_exact_outputs(
    raw_uri: object,
    expected: str | None,
) -> None:
    assert _sanitize_uri_for_log(raw_uri) == expected


@pytest.mark.asyncio
async def test_read_body_with_limit_checks_header_bounds_empty_chunks_and_debug_log(
    caplog: pytest.LogCaptureFixture,
) -> None:
    over_header = _make_request([b"x"], {"content-length": "11"})
    assert await _read_body_with_limit(over_header, 10) is None

    exact_limit = _make_request([b"hello"], {"content-length": "5"})
    assert await _read_body_with_limit(exact_limit, 5) == b"hello"

    streamed_over = _make_request([b"123", b"456"])
    assert await _read_body_with_limit(streamed_over, 5) is None

    invalid_header = _make_request([b"", b"hello"], {"content-length": "invalid"})
    with caplog.at_level(logging.DEBUG, logger="app.api.internal.csp_report"):
        assert await _read_body_with_limit(invalid_header, 10) == b"hello"

    assert "Invalid content-length header for CSP report" in _logged_messages(
        caplog, logging.DEBUG
    )
