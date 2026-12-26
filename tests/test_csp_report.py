"""Tests for CSP violation reporting endpoint."""

from __future__ import annotations

from collections.abc import AsyncIterator
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from starlette.datastructures import Headers

from app.api.internal import csp_report
from app.api.internal.csp_report import _read_body_with_limit
from app.main import app
from tests.helpers.log_events import captured_log_events


@pytest.fixture
def client():
    return TestClient(app)


class TestCSPReport:
    """Tests for the CSP violation reporting endpoint."""

    def test_receive_valid_csp_report(self, client):
        """Should accept and log a valid CSP violation report."""
        report = {
            "csp-report": {
                "document-uri": "https://example.com/page",
                "violated-directive": "script-src",
                "effective-directive": "script-src",
                "blocked-uri": "https://malicious.com/script.js",
                "source-file": "https://example.com/page",
                "line-number": 10,
                "column-number": 5,
            }
        }

        response = client.post(
            "/api/v1/csp-report",
            json=report,
            headers={"Content-Type": "application/csp-report"},
        )

        assert response.status_code == 204

    def test_receive_empty_body(self, client):
        """Should handle empty body gracefully."""
        response = client.post(
            "/api/v1/csp-report",
            content=b"",
        )

        assert response.status_code == 204

    def test_receive_invalid_json(self, client):
        """Should return 400 for invalid JSON (lets browser know report was malformed)."""
        response = client.post(
            "/api/v1/csp-report",
            content=b"not valid json",
        )

        assert response.status_code == 400

    def test_receive_flat_report(self, client):
        """Should accept report without csp-report wrapper."""
        report = {
            "document-uri": "https://example.com/page",
            "violated-directive": "img-src",
            "blocked-uri": "data:",
        }

        response = client.post("/api/v1/csp-report", json=report)

        assert response.status_code == 204

    def test_truncates_long_fields(self, client):
        """Should handle reports with very long fields."""
        report = {
            "csp-report": {
                "document-uri": "https://example.com/page",
                "violated-directive": "script-src",
                "script-sample": "x" * 500,  # Very long sample
            }
        }

        response = client.post("/api/v1/csp-report", json=report)

        assert response.status_code == 204


def _streaming_request(
    chunks: list[bytes],
    headers: dict[str, str] | None = None,
) -> SimpleNamespace:
    async def stream() -> AsyncIterator[bytes]:
        for chunk in chunks:
            yield chunk

    return SimpleNamespace(headers=Headers(headers or {}), stream=stream)


def test_logged_report_fields_are_stringified_and_capped(client) -> None:
    report = {
        "violated-directive": "a" * 205,
        "effective-directive": 12345,
        "script-sample": "b" * 105,
    }

    with captured_log_events(csp_report) as events:
        response = client.post("/api/v1/csp-report", json={"csp-report": report})

    assert response.status_code == 204
    [violation] = [e for e in events if e["event"] == "CSP violation detected"]
    fields = violation["extra"]
    assert violation["log_level"] == "warning"
    assert fields["violated_directive"] == "a" * 200
    assert fields["effective_directive"] == "12345"
    assert fields["script_sample"] == "b" * 100
    assert fields["document_uri"] is None


@pytest.mark.asyncio
async def test_read_body_with_limit_checks_header_bounds_and_empty_chunks() -> None:
    over_header = _streaming_request([b"x"], {"content-length": "11"})
    assert await _read_body_with_limit(over_header, 10) is None

    exact_limit = _streaming_request([b"hello"], {"content-length": "5"})
    assert await _read_body_with_limit(exact_limit, 5) == b"hello"

    streamed_over = _streaming_request([b"123", b"456"])
    assert await _read_body_with_limit(streamed_over, 5) is None

    invalid_header = _streaming_request([b"", b"hello"], {"content-length": "invalid"})
    assert await _read_body_with_limit(invalid_header, 10) == b"hello"


@pytest.mark.parametrize(
    ("path", "redacted"),
    [
        ("/a/reset-password/secret/more", "/a/reset-password/[REDACTED]"),
        ("/RESET-Password/secret", "/RESET-Password/[REDACTED]"),
        ("\\reset-password\\secret", "/reset-password/[REDACTED]"),
        ("/a/reset%2Dpassword/secret", "/a/reset-password/[REDACTED]"),
        ("/a/reset-password", "/a/reset-password"),
        ("/a//b%20c", "/a//b%20c"),
    ],
)
def test_the_reset_token_never_stays_in_a_reported_path(path, redacted) -> None:
    assert csp_report._redact_reset_password_path(path) == redacted


@pytest.mark.parametrize("path", ["/a/%zz", "/a/%ff"])
def test_a_path_that_cannot_be_decoded_is_refused(path) -> None:
    with pytest.raises(ValueError) as refused:
        csp_report._redact_reset_password_path(path)

    if path.endswith("zz"):
        assert str(refused.value) == "malformed path escape"


@pytest.mark.parametrize(
    ("uri", "logged"),
    [
        ("inline", "inline"),
        ("eval", "eval"),
        ("wasm-eval", "wasm-eval"),
        ("https://[::1]:8443/x", "https://[::1]:8443/x"),
        ("http://:80/x", "[REDACTED]"),
        ("ftp://host/x", "[REDACTED]"),
    ],
)
def test_only_web_origins_and_keywords_are_logged(uri, logged) -> None:
    assert csp_report._sanitize_uri_for_log(uri) == logged


async def test_a_body_of_exactly_the_limit_is_read() -> None:
    async def stream():
        yield b"abcd"

    request = SimpleNamespace(headers=Headers({}), stream=stream)

    assert await _read_body_with_limit(request, 4) == b"abcd"
