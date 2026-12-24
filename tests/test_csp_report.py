"""Tests for CSP violation reporting endpoint."""

from __future__ import annotations

from collections.abc import AsyncIterator
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from starlette.datastructures import Headers

from app.api.internal.csp_report import _read_body_with_limit, _truncate
from app.main import app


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


def test_truncate_handles_none_non_string_and_limit() -> None:
    assert _truncate(None) is None
    assert _truncate(12345) == "12345"
    assert _truncate("abcdef", limit=3) == "abc"
    assert _truncate("a" * 205) == "a" * 200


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
