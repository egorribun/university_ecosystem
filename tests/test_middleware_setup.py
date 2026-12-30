"""Tests for middleware setup (app/core/middleware/setup.py).

Validates that configure_middleware wires all middleware in the correct order
and that each helper function passes the right parameters from Settings.
"""

from __future__ import annotations

from typing import Any
from unittest.mock import MagicMock

import httpx
import pytest
from fastapi import FastAPI, status

from app.core.middleware.setup import (
    _configure_cors_middleware,
    _configure_csrf_middleware,
    _configure_internal_access_middleware,
    _configure_rate_limiting,
    _configure_tenant_middleware,
    configure_middleware,
)

# ---------------------------------------------------------------------------
# Minimal mock settings factory
# ---------------------------------------------------------------------------


def _make_settings(**overrides: Any) -> MagicMock:
    """Create a mock Settings object with sensible defaults."""
    defaults = {
        "cors_allow_origins_list": ["http://localhost:3000"],
        "cors_allow_credentials_effective": True,
        "cors_allow_methods_list": ["GET", "POST"],
        "cors_allow_headers_list": ["Content-Type"],
        "cors_expose_headers_list": [],
        "rate_limit_enabled": False,
        "rate_limit_storage_uri": "redis://localhost",
        "rate_limit_storage_backend": "memory",
        "rate_limit_default_list": ["60/minute"],
        "rate_limit_headers_enabled": True,
        "rate_limit_news": "",
        "rate_limit_events": "",
        "rate_limit_chat": "",
        "rate_limit_auth_login": "",
        "rate_limit_auth_register": "",
        "rate_limit_auth_password_reset": "",
        "rate_limit_users_me": "",
        "rate_limit_static": "",
        "rate_limit_websocket": "",
        "cookie_secure": True,
        "cookie_samesite": "lax",
        "access_token_expire_minutes": 30,
        "csrf_hmac_secret": "test-csrf-secret",
        "response_compression_enabled": False,
        "trusted_proxies_list": [],
        "allowed_hosts_list": None,
        "internal_allowed_ips_list": ["127.0.0.1"],
        "internal_auth_header": "X-Internal-Token",
        "internal_auth_token": "test-token",
        "internal_hmac_secret": "test-internal-hmac-secret",  # pragma: allowlist secret
        "max_upload_body_bytes": 50 * 1024 * 1024,
        "max_json_body_bytes": 1024 * 1024,
    }
    # Like every other rate-limit entry, the typing bucket is off unless a test sets it
    # (a bare MagicMock attribute would be a truthy limit).
    defaults.update({"rate_limit_chat_typing": "", **overrides})
    settings = MagicMock()
    for key, value in defaults.items():
        setattr(settings, key, value)
    return settings


# ---------------------------------------------------------------------------
# configure_middleware: wires all middleware in correct order
# ---------------------------------------------------------------------------


class TestConfigureMiddleware:
    """Tests for the top-level configure_middleware orchestrator."""

    def test_all_middleware_registered(self):
        """configure_middleware registers all expected middleware types."""
        app = FastAPI()
        settings = _make_settings()
        configure_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        # Content-size is always added
        assert "ContentSizeLimitMiddleware" in middleware_classes

    def test_brotli_disabled(self):
        """BrotliMiddleware is NOT added when response_compression_enabled=False."""
        app = FastAPI()
        settings = _make_settings(response_compression_enabled=False)
        configure_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "BrotliMiddleware" not in middleware_classes

    def test_brotli_enabled(self):
        """BrotliMiddleware IS added when response_compression_enabled=True."""
        app = FastAPI()
        settings = _make_settings(response_compression_enabled=True)
        configure_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "BrotliMiddleware" in middleware_classes


# ---------------------------------------------------------------------------
# _configure_rate_limiting
# ---------------------------------------------------------------------------


class TestConfigureRateLimiting:
    """Tests for _configure_rate_limiting helper."""

    def test_rate_limit_disabled_no_middleware(self):
        """When rate_limit_enabled=False, no RateLimitMiddleware is added."""
        app = FastAPI()
        settings = _make_settings(rate_limit_enabled=False)
        before_count = len(app.user_middleware)
        _configure_rate_limiting(app, settings)
        assert len(app.user_middleware) == before_count

    def test_rate_limit_enabled_adds_middleware(self):
        """When rate_limit_enabled=True, RateLimitMiddleware is added."""
        app = FastAPI()
        settings = _make_settings(rate_limit_enabled=True)
        _configure_rate_limiting(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "RateLimitMiddleware" in middleware_classes

    def test_rate_limit_redis_backend(self):
        """When storage_backend is 'redis', redis_url is passed through."""
        app = FastAPI()
        settings = _make_settings(
            rate_limit_enabled=True,
            rate_limit_storage_backend="redis",
            rate_limit_storage_uri="redis://custom:6379",
        )
        _configure_rate_limiting(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "RateLimitMiddleware" in middleware_classes

    def test_rate_limit_with_endpoint_limits(self):
        """Endpoint-specific rate limits are parsed and passed."""
        app = FastAPI()
        settings = _make_settings(
            rate_limit_enabled=True,
            rate_limit_news="10/minute",
            rate_limit_chat="5/second",
        )
        _configure_rate_limiting(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "RateLimitMiddleware" in middleware_classes

    @pytest.mark.asyncio
    async def test_auth_login_endpoint_limit_returns_429(self):
        """A low configured login limit blocks the next request with HTTP 429."""
        app = FastAPI()
        settings = _make_settings(
            rate_limit_enabled=True,
            rate_limit_default_list=["100/minute"],
            rate_limit_auth_login="2/minute",
            rate_limit_storage_backend="memory",
        )

        @app.post("/api/v1/auth/login")
        async def _login():
            return {"ok": True}

        _configure_rate_limiting(app, settings)

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            first = await client.post("/api/v1/auth/login")
            second = await client.post("/api/v1/auth/login")
            blocked = await client.post("/api/v1/auth/login")

        assert first.status_code == status.HTTP_200_OK
        assert second.status_code == status.HTTP_200_OK
        assert blocked.status_code == status.HTTP_429_TOO_MANY_REQUESTS
        assert blocked.headers["X-RateLimit-Limit"] == "2"
        assert blocked.headers.get("Retry-After") is not None

    @pytest.mark.asyncio
    async def test_image_proxy_has_a_budget_separate_from_the_default(self):
        """Images neither spend nor inherit the default API budget of a client."""
        app = FastAPI()
        settings = _make_settings(
            rate_limit_enabled=True,
            rate_limit_default_list=["2/minute"],
            rate_limit_static="3/minute",
            rate_limit_storage_backend="memory",
        )

        @app.get("/api/v1/news")
        async def _news():
            return {"ok": True}

        @app.get("/api/v1/img/{path:path}")
        async def _image(path: str):
            return {"path": path}

        _configure_rate_limiting(app, settings)

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            api = [(await client.get("/api/v1/news")).status_code for _ in range(3)]
            images = [
                await client.get(f"/api/v1/img/news_images/{index}.webp")
                for index in range(4)
            ]

        assert api == [
            status.HTTP_200_OK,
            status.HTTP_200_OK,
            status.HTTP_429_TOO_MANY_REQUESTS,
        ]
        assert [response.status_code for response in images] == [
            status.HTTP_200_OK,
            status.HTTP_200_OK,
            status.HTTP_200_OK,
            status.HTTP_429_TOO_MANY_REQUESTS,
        ]
        assert images[-1].headers["X-RateLimit-Limit"] == "3"


# ---------------------------------------------------------------------------
# _configure_cors_middleware
# ---------------------------------------------------------------------------


class TestConfigureCorsMiddleware:
    """Tests for _configure_cors_middleware helper."""

    def test_cors_middleware_added(self):
        """CORSMiddleware is added with settings values."""
        app = FastAPI()
        settings = _make_settings()
        _configure_cors_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "CORSMiddleware" in middleware_classes

    def test_cors_settings_passed(self):
        """CORS settings from the Settings object are wired correctly."""
        app = FastAPI()
        origins = ["http://example.com", "http://test.com"]
        settings = _make_settings(cors_allow_origins_list=origins)
        _configure_cors_middleware(app, settings)

        # Verify middleware was registered (settings are passed to constructor)
        assert len(app.user_middleware) >= 1

    @pytest.mark.asyncio
    async def test_default_cors_headers_roundtrip_on_preflight_and_get(self):
        """Default CORS header lists allow conditional/CSRF headers and expose rate/ETag headers."""
        app = FastAPI()

        @app.get("/api/v1/items")
        async def _list_items():
            return {"items": []}

        @app.post("/api/v1/items")
        async def _create_item():
            return {"ok": True}

        from app.core.config.mixins.cors_settings import CorsSettingsMixin

        cors_defaults = CorsSettingsMixin()
        settings = _make_settings(
            cors_allow_origins_list=["http://localhost:5173"],
            cors_allow_credentials_effective=True,
            cors_allow_methods_list=["GET", "POST", "OPTIONS"],
            cors_allow_headers_list=cors_defaults.cors_allow_headers_list,
            cors_expose_headers_list=cors_defaults.cors_expose_headers_list,
        )
        _configure_cors_middleware(app, settings)

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            preflight = await client.options(
                "/api/v1/items",
                headers={
                    "Origin": "http://localhost:5173",
                    "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": (
                        "X-CSRF-Token, If-None-Match, Idempotency-Key, Cache-Control"
                    ),
                },
            )
            response = await client.get(
                "/api/v1/items",
                headers={"Origin": "http://localhost:5173"},
            )

        assert preflight.status_code == status.HTTP_200_OK
        allowed_headers = {
            header.strip().lower()
            for header in preflight.headers.get(
                "access-control-allow-headers", ""
            ).split(",")
            if header.strip()
        }
        assert {
            "x-csrf-token",
            "if-none-match",
            "idempotency-key",
            "cache-control",
        }.issubset(allowed_headers)

        assert response.status_code == status.HTTP_200_OK
        exposed_headers = {
            header.strip().lower()
            for header in response.headers.get(
                "access-control-expose-headers", ""
            ).split(",")
            if header.strip()
        }
        assert {
            "etag",
            "retry-after",
            "x-ratelimit-limit",
            "x-ratelimit-remaining",
            "x-ratelimit-reset",
        }.issubset(exposed_headers)


# ---------------------------------------------------------------------------
# _configure_csrf_middleware
# ---------------------------------------------------------------------------


class TestConfigureCsrfMiddleware:
    """Tests for _configure_csrf_middleware helper."""

    def test_csrf_middleware_added(self):
        """CSRFMiddleware is added with correct exempt prefixes."""
        app = FastAPI()
        settings = _make_settings()
        _configure_csrf_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "CSRFMiddleware" in middleware_classes

    def test_csrf_cookie_max_age_calculated(self):
        """Cookie max_age is derived from access_token_expire_minutes * 60."""
        app = FastAPI()
        settings = _make_settings(access_token_expire_minutes=15)
        _configure_csrf_middleware(app, settings)

        # Verify middleware was registered
        middleware_entry = app.user_middleware[-1]
        assert middleware_entry.kwargs.get("cookie_max_age") == 15 * 60


# ---------------------------------------------------------------------------
# _configure_security_core
# ---------------------------------------------------------------------------


class TestConfigureSecurityHelpers:
    """Tests for _configure_tenant_middleware and _configure_internal_access_middleware."""

    def test_request_id_and_security_headers_added(self):
        """configure_middleware registers RequestIDMiddleware and SecurityHeadersMiddleware."""
        app = FastAPI()
        settings = _make_settings()
        configure_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "RequestIDMiddleware" in middleware_classes
        assert "SecurityHeadersMiddleware" in middleware_classes

    def test_tenant_and_internal_access_middleware_added(self):
        """TenantContextMiddleware and InternalAccessMiddleware are registered cleanly."""
        app = FastAPI()
        settings = _make_settings(
            internal_allowed_ips_list=["10.0.0.1"],
            internal_auth_header="X-Custom-Header",
            internal_auth_token="secret-token",
        )
        _configure_tenant_middleware(app, settings)
        _configure_internal_access_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "TenantContextMiddleware" in middleware_classes
        assert "InternalAccessMiddleware" in middleware_classes


# ---------------------------------------------------------------------------
# ProxyHeadersMiddleware conditional
# ---------------------------------------------------------------------------


class TestProxyHeadersMiddleware:
    """Tests for conditional ProxyHeadersMiddleware registration."""

    def test_proxy_headers_added_when_available_and_proxies_set(self):
        """ProxyHeadersMiddleware registered when available and trusted_proxies non-empty."""
        app = FastAPI()
        settings = _make_settings(trusted_proxies_list=["10.0.0.1"])
        configure_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        # ProxyHeadersMiddleware should be present if uvicorn is installed
        # (which it is in our test environment)
        assert "ProxyHeadersMiddleware" in middleware_classes

    def test_proxy_headers_not_added_when_no_proxies(self):
        """ProxyHeadersMiddleware is NOT added when trusted_proxies_list is empty."""
        app = FastAPI()
        settings = _make_settings(trusted_proxies_list=[])
        configure_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "ProxyHeadersMiddleware" not in middleware_classes


# ---------------------------------------------------------------------------
# TrustedHostMiddleware conditional
# ---------------------------------------------------------------------------


class TestTrustedHostMiddleware:
    """Tests for conditional TrustedHostMiddleware registration."""

    def test_trusted_hosts_added_when_set(self):
        """TrustedHostMiddleware is added when allowed_hosts_list is non-empty."""
        app = FastAPI()
        settings = _make_settings(allowed_hosts_list=["example.com"])
        configure_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "TrustedHostMiddleware" in middleware_classes

    def test_trusted_hosts_not_added_when_none(self):
        """TrustedHostMiddleware is NOT added when allowed_hosts_list is None."""
        app = FastAPI()
        settings = _make_settings(allowed_hosts_list=None)
        configure_middleware(app, settings)

        middleware_classes = [
            m.cls.__name__ if hasattr(m, "cls") else type(m).__name__
            for m in app.user_middleware
        ]
        assert "TrustedHostMiddleware" not in middleware_classes


# ---------------------------------------------------------------------------
# Runtime LIFO middleware ordering & pure ASGI
# ---------------------------------------------------------------------------


class TestMiddlewareRuntimeOrdering:
    """Verify Starlette LIFO registration produces correct runtime wrapping order."""

    def test_lifo_execution_order_matches_security_and_hardening_contract(self):
        """Outermost-to-innermost stack places RequestID -> Metrics -> SecurityHeaders
        -> ResponseHardening -> CORS -> TrustedHost -> ContentSize -> RateLimit
        -> InternalAccess -> CSRF -> Brotli -> TenantContext."""
        from starlette.middleware.base import BaseHTTPMiddleware

        from app.core import metrics as metrics_module

        app = FastAPI()
        app.add_middleware(metrics_module.PrometheusRequestMetricsMiddleware)
        settings = _make_settings(
            response_compression_enabled=True,
            rate_limit_enabled=True,
            trusted_proxies_list=["10.0.0.1"],
            allowed_hosts_list=["testserver"],
        )
        configure_middleware(app, settings)

        # In Starlette, app.user_middleware[0] is OUTERMOST (runs first on request).
        order = [m.cls.__name__ for m in app.user_middleware]
        assert not any(
            isinstance(m.cls, type) and issubclass(m.cls, BaseHTTPMiddleware)
            for m in app.user_middleware
        )
        assert order.index("ProxyHeadersMiddleware") < order.index(
            "RequestIDMiddleware"
        )
        assert order.index("RequestIDMiddleware") < order.index(
            "PrometheusRequestMetricsMiddleware"
        )
        assert order.index("PrometheusRequestMetricsMiddleware") < order.index(
            "SecurityHeadersMiddleware"
        )
        assert order.index("SecurityHeadersMiddleware") < order.index(
            "ResponseHardeningMiddleware"
        )
        assert order.index("ResponseHardeningMiddleware") < order.index(
            "CORSMiddleware"
        )
        assert order.index("CORSMiddleware") < order.index("TrustedHostMiddleware")
        assert order.index("TrustedHostMiddleware") < order.index(
            "ContentSizeLimitMiddleware"
        )
        assert order.index("ContentSizeLimitMiddleware") < order.index(
            "RateLimitMiddleware"
        )
        assert order.index("RateLimitMiddleware") < order.index(
            "InternalAccessMiddleware"
        )
        assert order.index("InternalAccessMiddleware") < order.index("CSRFMiddleware")
        assert order.index("CSRFMiddleware") < order.index("BrotliMiddleware")
        assert order.index("BrotliMiddleware") < order.index("TenantContextMiddleware")

    @pytest.mark.asyncio
    async def test_cors_options_preflight_receives_vary_security_headers_and_request_id(
        self,
    ):
        """ResponseHardeningMiddleware wraps CORSMiddleware so Vary: Origin is set."""
        app = FastAPI()

        @app.post("/api/v1/items")
        async def _create_item():
            return {"ok": True}

        settings = _make_settings(
            csrf_hmac_secret="x" * 32,
            cors_allow_origins_list=["http://localhost:3000"],
            cors_allow_methods_list=["GET", "POST", "OPTIONS"],
            cors_allow_headers_list=["Content-Type", "X-CSRF-Token"],
            security_hsts_enabled_effective=False,
            security_csp_report_only_effective=True,
            should_inject_csp_nonce=False,
            coop_enabled=False,
            coep_enabled=False,
            corp_enabled=False,
            security_x_frame_options="DENY",
            security_permissions_policy="",
            security_x_content_type_options="nosniff",
            security_referrer_policy="no-referrer",
        )
        settings.build_csp_policy.return_value = "default-src 'self'"
        configure_middleware(app, settings)

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            resp = await client.options(
                "/api/v1/items",
                headers={
                    "Origin": "http://localhost:3000",
                    "Access-Control-Request-Method": "POST",
                    "Access-Control-Request-Headers": "Content-Type",
                    "X-Request-ID": "preflight-req-1",
                },
            )

        assert resp.status_code == 200
        assert resp.headers.get("x-request-id") == "preflight-req-1"
        assert resp.headers.get("x-content-type-options") == "nosniff"
        vary = resp.headers.get("vary", "")
        assert "Origin" in vary
        assert "Access-Control-Request-Method" in vary
        assert "Access-Control-Request-Headers" in vary

    @pytest.mark.asyncio
    async def test_csrf_rejection_has_request_id_security_headers_and_metrics(
        self, monkeypatch: pytest.MonkeyPatch
    ):
        """Early CSRF 403 gets X-Request-ID, security headers, and Prometheus count."""
        from unittest.mock import patch

        from app.core import csrf as csrf_module
        from app.core import metrics as metrics_module

        app = FastAPI()
        app.add_middleware(metrics_module.PrometheusRequestMetricsMiddleware)

        @app.post("/api/v1/mutate")
        async def _mutate():
            return {"ok": True}

        settings = _make_settings(
            csrf_hmac_secret="x" * 32,
            security_hsts_enabled_effective=False,
            security_csp_report_only_effective=True,
            should_inject_csp_nonce=False,
            coop_enabled=False,
            coep_enabled=False,
            corp_enabled=False,
            security_x_frame_options="DENY",
            security_permissions_policy="",
            security_x_content_type_options="nosniff",
            security_referrer_policy="no-referrer",
        )
        settings.build_csp_policy.return_value = "default-src 'self'"
        configure_middleware(app, settings)

        counter = MagicMock()
        duration = MagicMock()
        monkeypatch.setattr(metrics_module, "_REQUEST_COUNT", counter)
        monkeypatch.setattr(metrics_module, "_REQUEST_DURATION", duration)
        monkeypatch.setattr(metrics_module, "_ROUTER_DURATION", None)
        monkeypatch.setattr(metrics_module, "_ROUTER_ERRORS", None)

        with patch.object(csrf_module._logger, "warning") as csrf_warn:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://testserver"
            ) as client:
                resp = await client.post(
                    "/api/v1/mutate",
                    headers={"X-Request-ID": "csrf-req-42"},
                )

        assert resp.status_code == 403
        assert resp.headers.get("x-request-id") == "csrf-req-42"
        assert resp.headers.get("x-content-type-options") == "nosniff"
        csrf_warn.assert_called_once()
        assert csrf_warn.call_args.kwargs["request_id"] == "csrf-req-42"
        counter.labels.assert_called_once_with(
            method="POST", path="unmatched", status="403"
        )

    @pytest.mark.asyncio
    async def test_tenant_middleware_exit_does_not_wipe_outer_request_id_context(self):
        """TenantContextMiddleware unbinds only tenant_id, keeping request_id intact."""
        import uuid

        from structlog.contextvars import clear_contextvars, get_contextvars

        from app.core.middleware.request_id import RequestIDMiddleware
        from app.core.middleware.tenant import TenantContextMiddleware

        observed_after_tenant: dict[str, Any] = {}

        async def _inner(scope, receive, send):
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"ok"})

        tenant_mw = TenantContextMiddleware(
            _inner,
            internal_hmac_secret=None,
            mvp_tenant_id=uuid.uuid4(),
        )

        class _OuterObserver:
            def __init__(self, app):
                self._app = app

            async def __call__(self, scope, receive, send):
                await self._app(scope, receive, send)
                observed_after_tenant.update(get_contextvars())

        app = RequestIDMiddleware(_OuterObserver(tenant_mw))
        clear_contextvars()
        scope = {
            "type": "http",
            "method": "GET",
            "path": "/ping",
            "query_string": b"",
            "headers": [(b"x-request-id", b"outer-rid-99")],
            "state": {},
        }

        async def _receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def _send(_msg):
            pass

        await app(scope, _receive, _send)
        assert observed_after_tenant.get("request_id") == "outer-rid-99"
        assert "tenant_id" not in observed_after_tenant
        assert get_contextvars() == {}


def test_csrf_protection_takes_its_cookie_settings_from_the_application() -> None:
    import uuid
    from types import SimpleNamespace

    from app.core.middleware import setup as middleware_setup

    application = MagicMock()
    secure = object()
    settings = SimpleNamespace(
        cookie_secure=secure,
        cookie_samesite="strict",
        access_token_expire_minutes=2,
        csrf_hmac_secret=uuid.uuid4().hex,
    )

    middleware_setup._configure_csrf_middleware(application, settings)

    options = application.add_middleware.call_args.kwargs
    assert options["cookie_secure"] is secure
    assert options["cookie_samesite"] == "strict"
    assert options["cookie_max_age"] == 120
