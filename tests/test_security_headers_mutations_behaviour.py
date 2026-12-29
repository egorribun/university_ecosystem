"""Behavioral tests for CSP coverage on removed legacy health paths."""

from __future__ import annotations

from unittest.mock import MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.core.security_headers import SecurityHeadersMiddleware


@pytest.fixture
def header_settings() -> MagicMock:
    settings = MagicMock(spec=Settings)
    settings.should_inject_csp_nonce = True
    settings.environment = "production"
    settings.frontend_url = "https://example.com"
    settings.csp_report_only = False
    settings.security_csp_report_only_effective = False
    settings.build_csp_policy.side_effect = lambda nonce=None, report_only=False: (
        f"default-src 'self'; script-src 'nonce-{nonce}'"
        if nonce
        else "default-src 'self'"
    )
    settings.security_hsts_enabled_effective = False
    settings.coop_enabled = False
    settings.coep_enabled = False
    settings.corp_enabled = False
    settings.security_x_frame_options = "DENY"
    settings.security_permissions_policy = ""
    settings.security_x_content_type_options = "nosniff"
    settings.security_referrer_policy = "same-origin"
    return settings


@pytest.mark.parametrize("path", ["/api/v1/health", "/api/v1/health/db"])
def test_removed_legacy_health_paths_receive_csp_header(
    header_settings: MagicMock,
    path: str,
) -> None:
    app = FastAPI()
    app.add_middleware(SecurityHeadersMiddleware, settings=header_settings)

    @app.get(path)
    def legacy_health() -> dict[str, str]:
        return {"status": "ok"}

    client = TestClient(app)
    response = client.get(path)

    assert response.status_code == 200
    assert "content-security-policy" in response.headers
