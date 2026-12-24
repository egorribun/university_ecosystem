from __future__ import annotations

import importlib.util
import json
import logging
import sys
from collections.abc import AsyncIterator
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest
from starlette.datastructures import Headers

from app.api.internal.csp_report import (
    _read_body_with_limit,
    _redact_reset_password_path,
    _sanitize_uri_for_log,
    _truncate,
)

_MODULE_PATH = Path(__file__).parents[1] / "app" / "api" / "internal" / "csp_report.py"
_SPEC = importlib.util.spec_from_file_location(
    "app.api.internal.csp_report", _MODULE_PATH
)
assert _SPEC is not None and _SPEC.loader is not None
csp_report = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = csp_report
_SPEC.loader.exec_module(csp_report)


class _Request:
    def __init__(self, chunks: list[bytes], headers: dict[str, str] | None = None):
        self._chunks = chunks
        self.headers = headers or {}

    async def stream(self):
        for chunk in self._chunks:
            yield chunk


class _BrokenRequest(_Request):
    async def stream(self):
        raise OSError("stream is unavailable")
        yield b""


def test_truncate_and_body_limit_helpers():
    assert csp_report._truncate(None) is None
    assert csp_report._truncate(123) == "123"
    assert csp_report._truncate("abcdef", limit=3) == "abc"


@pytest.mark.asyncio
async def test_read_body_with_invalid_header_and_empty_chunks():
    request = _Request([b"", b"hello"], {"content-length": "not-an-int"})
    assert await csp_report._read_body_with_limit(request, 10) == b"hello"

    within_limit = _Request([b"hello"], {"content-length": "5"})
    assert await csp_report._read_body_with_limit(within_limit, 10) == b"hello"

    too_long = _Request([b"x"], {"content-length": "11"})
    assert await csp_report._read_body_with_limit(too_long, 10) is None

    streamed_too_long = _Request([b"123", b"456"])
    assert await csp_report._read_body_with_limit(streamed_too_long, 5) is None


@pytest.mark.asyncio
async def test_receive_csp_report_size_and_empty_paths():
    with patch.object(csp_report, "record_csp_report") as record:
        result = await csp_report.receive_csp_report(
            _Request(
                [b"x"], {"content-length": str(csp_report.MAX_CSP_REPORT_BYTES + 1)}
            )
        )
        assert result.status_code == 413
        record.assert_called_once_with("too_large")

    with patch.object(csp_report, "record_csp_report") as record:
        result = await csp_report.receive_csp_report(_Request([]))
        assert result.status_code == 204
        record.assert_called_once_with("empty")


@pytest.mark.asyncio
async def test_receive_csp_report_invalid_json():
    with patch.object(csp_report, "record_csp_report") as record:
        result = await csp_report.receive_csp_report(_Request([b"not-json"]))
    assert result.status_code == 400
    record.assert_called_once_with("invalid_json")


@pytest.mark.asyncio
async def test_receive_csp_report_accepts_wrapped_and_flat_payloads():
    wrapped = (
        b'{"csp-report":{"document-uri":"https://example.test","script-sample":"x"}}'
    )
    flat = b'{"document-uri":"https://example.test","blocked-uri":"data:"}'
    with (
        patch.object(csp_report, "record_csp_report") as record,
        patch.object(csp_report.logger, "warning") as warning,
    ):
        assert (
            await csp_report.receive_csp_report(_Request([wrapped]))
        ).status_code == 204
        assert (
            await csp_report.receive_csp_report(_Request([flat]))
        ).status_code == 204
    assert [call.args[0] for call in record.call_args_list] == ["accepted", "accepted"]
    assert warning.call_count == 2


@pytest.mark.asyncio
async def test_receive_csp_report_logs_only_sanitized_document_uri():
    marker = f"synthetic-{uuid4().hex}"
    document_uris = [
        f"https://portal.example.edu/app/reset-password/{marker}?token={marker}#{marker}",
        f"https://user:{marker}@portal.example.edu/settings?campaign={marker}#section",
        f"https://portal.example.edu:invalid/reset-password?token={marker}",
        f"https://portal.example.edu/reset-password//{marker}",
        f"https://portal.example.edu/reset-password/%2F/{marker}",
        f"https://portal.example.edu/reset-password%2/{marker}",
        "https://portal.example.edu/assets/app%20bundle.js",
    ]
    with (
        patch.object(csp_report, "record_csp_report"),
        patch.object(csp_report.logger, "warning") as warning,
    ):
        for document_uri in document_uris:
            body = json.dumps({"csp-report": {"document-uri": document_uri}}).encode()
            result = await csp_report.receive_csp_report(_Request([body]))
            assert result.status_code == 204

    logged_uris = [
        call.kwargs["extra"]["document_uri"] for call in warning.call_args_list
    ]
    assert logged_uris == [
        "https://portal.example.edu/app/reset-password/[REDACTED]",
        "https://portal.example.edu/settings",
        "[REDACTED]",
        "https://portal.example.edu/reset-password/[REDACTED]",
        "https://portal.example.edu/reset-password/[REDACTED]",
        "[REDACTED]",
        "https://portal.example.edu/assets/app%20bundle.js",
    ]
    assert marker not in repr(warning.call_args_list)


async def test_receive_csp_report_handles_unexpected_shapes_and_stream_errors():
    with patch.object(csp_report, "record_csp_report") as record:
        result = await csp_report.receive_csp_report(_Request([b"[]"]))
        assert result.status_code == 204
        record.assert_called_once_with("error")

    with patch.object(csp_report, "record_csp_report") as record:
        result = await csp_report.receive_csp_report(_BrokenRequest([]))
        assert result.status_code == 204
        record.assert_called_once_with("error")


@pytest.mark.asyncio
async def test_receive_csp_report_sanitizes_uri_edge_cases() -> None:
    cases = [
        ("document-uri", "document_uri", 123, "[REDACTED]"),
        ("blocked-uri", "blocked_uri", "inline", "inline"),
        (
            "document-uri",
            "document_uri",
            "https://portal.example.edu/reset-password",
            "https://portal.example.edu/reset-password",
        ),
        (
            "source-file",
            "source_file",
            "ftp://portal.example.edu/script.js",
            "[REDACTED]",
        ),
        (
            "document-uri",
            "document_uri",
            "https://bad host.example/path",
            "[REDACTED]",
        ),
        (
            "document-uri",
            "document_uri",
            "https://portal.example.edu:8443/assets/app.js",
            "https://portal.example.edu:8443/assets/app.js",
        ),
    ]
    with (
        patch.object(csp_report, "record_csp_report") as record,
        patch.object(csp_report.logger, "warning") as warning,
    ):
        for input_field, _log_field, uri, _expected in cases:
            body = json.dumps({"csp-report": {input_field: uri}}).encode()
            result = await csp_report.receive_csp_report(_Request([body]))
            assert result.status_code == 204

    logged = [
        call.kwargs["extra"][log_field]
        for call, (_input_field, log_field, _uri, _expected) in zip(
            warning.call_args_list, cases, strict=True
        )
    ]
    assert logged == [expected for _input_field, _log_field, _uri, expected in cases]
    assert [call.args[0] for call in record.call_args_list] == ["accepted"] * len(cases)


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


def test_truncate_applies_the_default_limit() -> None:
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


@pytest.mark.parametrize(
    ("raw_uri", "expected"),
    [
        (None, None),
        ("  inline  ", "inline"),
        ("eval", "eval"),
        ("wasm-eval", "wasm-eval"),
        ("Data:text/plain,sample", "data:"),
        ("http:///missing-host", "[REDACTED]"),
        ("http://:80/path", "[REDACTED]"),
        ("HTTP://portal.example.test", "http://portal.example.test/"),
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
async def test_read_body_with_limit_accepts_the_exact_limit_and_logs_a_bad_header(
    caplog: pytest.LogCaptureFixture,
) -> None:
    exact_limit = _make_request([b"hello"], {"content-length": "5"})
    assert await _read_body_with_limit(exact_limit, 5) == b"hello"

    invalid_header = _make_request([b"hello"], {"content-length": "invalid"})
    with caplog.at_level(logging.DEBUG, logger="app.api.internal.csp_report"):
        assert await _read_body_with_limit(invalid_header, 10) == b"hello"

    assert "Invalid content-length header for CSP report" in _logged_messages(
        caplog, logging.DEBUG
    )
