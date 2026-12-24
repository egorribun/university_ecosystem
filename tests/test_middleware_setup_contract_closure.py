from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

from app.api.internal import INTERNAL_ROUTE_PREFIXES
from app.core.csrf import CSRFMiddleware
from app.core.metrics import PrometheusRequestMetricsMiddleware
from app.core.middleware import setup
from app.core.middleware.content_size import ContentSizeLimitMiddleware
from app.core.middleware.request_id import RequestIDMiddleware
from app.core.middleware.response_hardening import ResponseHardeningMiddleware
from app.core.middleware.tenant import TenantContextMiddleware
from app.core.ratelimit import EndpointRateLimit, RateLimitMiddleware
from app.core.security_headers import SecurityHeadersMiddleware


def _rate_settings(**overrides: object) -> SimpleNamespace:
    values: dict[str, object] = {
        "rate_limit_enabled": True,
        "rate_limit_storage_uri": "redis://rate-limit.example",
        "rate_limit_storage_backend": "memory",
        "rate_limit_default_list": ["100/minute"],
        "rate_limit_headers_enabled": True,
        "rate_limit_news": "10/minute",
        "rate_limit_events": "",
        "rate_limit_chat": "5/second",
        "rate_limit_auth_login": "",
        "rate_limit_auth_register": "",
        "rate_limit_auth_password_reset": "",
        "rate_limit_users_me": "",
        "rate_limit_static": "",
        "rate_limit_graphql": "",
        "rate_limit_websocket": "",
    }
    values.update({"rate_limit_chat_typing": "", **overrides})
    return SimpleNamespace(**values)


def test_security_core_contract_passes_all_security_arguments():
    app = MagicMock()
    hmac_value = "internal-hmac-value"
    settings = SimpleNamespace(
        internal_allowed_ips_list=["10.0.0.1"],
        internal_auth_header="X-Internal-Auth",
        internal_auth_token="internal-token",
        internal_hmac_secret=hmac_value,
    )

    setup._configure_tenant_middleware(app, settings)
    setup._configure_internal_access_middleware(app, settings)

    assert app.add_middleware.call_args_list == [
        call(
            TenantContextMiddleware,
            mvp_tenant_id=None,
            internal_hmac_secret=hmac_value,
        ),
        call(
            setup.InternalAccessMiddleware,
            allowed_ips=["10.0.0.1"],
            header_name="X-Internal-Auth",
            header_token="internal-token",
            internal_prefixes=INTERNAL_ROUTE_PREFIXES,
            allow_ip_fallback=False,
        ),
    ]


def test_security_core_reports_missing_development_setting_and_fails_closed():
    """Missing compatibility settings are observable while remaining denied."""
    app = MagicMock()
    hmac_value = "internal-hmac-value"
    settings = SimpleNamespace(
        internal_allowed_ips_list=[],
        internal_auth_header="X-Internal-Auth",
        internal_auth_token="internal-token",
        internal_hmac_secret=hmac_value,
    )

    with patch.object(setup.logger, "warning") as warning:
        setup._configure_internal_access_middleware(app, settings)

    warning.assert_called_once_with("middleware_development_setting_missing")
    internal_access = app.add_middleware.call_args_list[-1]
    assert internal_access.kwargs["allow_ip_fallback"] is False


def test_security_core_enables_ip_fallback_only_for_development_mode():
    app = MagicMock()
    hmac_value = "internal-hmac-value"
    settings = SimpleNamespace(
        internal_allowed_ips_list=[],
        internal_auth_header="X-Internal-Auth",
        internal_auth_token="internal-token",
        internal_hmac_secret=hmac_value,
        is_development=True,
    )

    setup._configure_internal_access_middleware(app, settings)

    internal_access = app.add_middleware.call_args_list[-1]
    assert internal_access.kwargs["allow_ip_fallback"] is True


def test_csrf_contract_uses_exemptions_and_cookie_settings():
    app = MagicMock()
    settings = SimpleNamespace(
        cookie_secure=True,
        cookie_samesite="strict",
        access_token_expire_minutes=17,
        csrf_hmac_secret="csrf-test-secret",
    )

    setup._configure_csrf_middleware(app, settings)

    assert app.add_middleware.call_args == call(
        CSRFMiddleware,
        exempt_prefixes=(
            "/internal",
            "/api/v1/csp-report",
        ),
        cookie_secure=True,
        cookie_samesite="strict",
        cookie_max_age=1020,
        csrf_hmac_secret="csrf-test-secret",
    )


def test_rate_limiting_contract_uses_fallbacks_and_endpoint_limits():
    app = MagicMock()

    setup._configure_rate_limiting(
        app,
        _rate_settings(
            rate_limit_events="12/minute",
            rate_limit_static="300/minute",
            rate_limit_graphql="7/minute",
        ),
    )

    middleware = app.add_middleware.call_args.args[0]
    kwargs = app.add_middleware.call_args.kwargs
    assert middleware is RateLimitMiddleware
    assert kwargs["redis_url"] is None
    assert kwargs["storage_backend"] == "memory"
    assert kwargs["limit"] == 100
    assert kwargs["window_seconds"] == 60
    assert kwargs["headers_enabled"] is True
    assert kwargs["endpoint_limits"] == (
        EndpointRateLimit("/api/v1/news", 10, 60),
        EndpointRateLimit("/api/v1/events", 12, 60),
        EndpointRateLimit("/api/v1/chat", 5, 1),
        EndpointRateLimit("/api/v1/img", 300, 60),
    )

    app.reset_mock()
    setup._configure_rate_limiting(
        app,
        _rate_settings(
            rate_limit_default_list=[],
            rate_limit_storage_backend=" REDIS ",
            rate_limit_news="invalid",
        ),
    )
    _, kwargs = app.add_middleware.call_args
    assert kwargs["redis_url"] == "redis://rate-limit.example"
    assert kwargs["storage_backend"] == "redis"
    assert kwargs["limit"] == 60
    assert kwargs["window_seconds"] == 60
    assert kwargs["endpoint_limits"] == (
        EndpointRateLimit("/api/v1/news", 60, 60),
        EndpointRateLimit("/api/v1/chat", 5, 1),
    )


def test_typing_pings_get_their_own_bucket_ahead_of_the_chat_prefix():
    app = MagicMock()

    setup._configure_rate_limiting(
        app, _rate_settings(rate_limit_chat_typing="9/minute")
    )

    assert app.add_middleware.call_args.kwargs["endpoint_limits"] == (
        EndpointRateLimit("/api/v1/news", 10, 60),
        EndpointRateLimit("/api/v1/chats/", 9, 60, "/typing"),
        EndpointRateLimit("/api/v1/chat", 5, 1),
    )


def test_rate_limiting_disabled_is_a_strict_noop():
    app = MagicMock()

    setup._configure_rate_limiting(
        app,
        _rate_settings(rate_limit_enabled=False),
    )

    app.add_middleware.assert_not_called()


def test_cors_contract_passes_all_origin_and_header_options():
    app = MagicMock()
    settings = SimpleNamespace(
        cors_allow_origins_list=["https://example.test"],
        cors_allow_credentials_effective=True,
        cors_allow_methods_list=["GET", "POST"],
        cors_allow_headers_list=["Authorization"],
        cors_expose_headers_list=["X-Request-ID"],
    )

    setup._configure_cors_middleware(app, settings)

    assert app.add_middleware.call_args == call(
        setup.CORSMiddleware,
        allow_origins=["https://example.test"],
        allow_credentials=True,
        allow_methods=["GET", "POST"],
        allow_headers=["Authorization"],
        expose_headers=["X-Request-ID"],
    )


def test_configure_middleware_orchestrates_optional_layers_and_size_guard():
    app = MagicMock()
    settings = SimpleNamespace(
        response_compression_enabled=True,
        trusted_proxies_list=["10.0.0.0/8"],
        allowed_hosts_list=["example.test"],
        max_upload_body_bytes=12345,
        max_json_body_bytes=678,
    )

    with (
        patch.object(setup, "_configure_tenant_middleware") as tenant,
        patch.object(setup, "_configure_csrf_middleware") as csrf,
        patch.object(setup, "_configure_internal_access_middleware") as internal,
        patch.object(setup, "_configure_rate_limiting") as rate,
        patch.object(setup, "_configure_cors_middleware") as cors,
    ):
        setup.configure_middleware(app, settings)

    tenant.assert_called_once_with(app, settings)
    csrf.assert_called_once_with(app, settings)
    internal.assert_called_once_with(app, settings)
    rate.assert_called_once_with(app, settings)
    cors.assert_called_once_with(app, settings)
    assert app.add_middleware.call_args_list == [
        call(setup.BrotliMiddleware, minimum_size=512, gzip_fallback=True, quality=5),
        call(setup.NulCharacterGuardMiddleware),
        call(ContentSizeLimitMiddleware, max_bytes=12345, max_json_bytes=678),
        call(setup.TrustedHostMiddleware, allowed_hosts=["example.test"]),
        call(ResponseHardeningMiddleware),
        call(SecurityHeadersMiddleware, settings=settings),
        call(setup.SearchTextPrivacyMiddleware),
        call(RequestIDMiddleware),
        call(setup.ProxyHeadersMiddleware, trusted_hosts=["10.0.0.0/8"]),
    ]


def test_configure_middleware_skips_optional_layers_when_disabled_or_empty():
    app = MagicMock()
    settings = SimpleNamespace(
        response_compression_enabled=False,
        trusted_proxies_list=[],
        allowed_hosts_list=None,
        max_upload_body_bytes=50,
        max_json_body_bytes=10,
    )

    with (
        patch.object(setup, "_configure_tenant_middleware"),
        patch.object(setup, "_configure_csrf_middleware"),
        patch.object(setup, "_configure_internal_access_middleware"),
        patch.object(setup, "_configure_rate_limiting"),
        patch.object(setup, "_configure_cors_middleware"),
    ):
        setup.configure_middleware(app, settings)

    registered = [entry.args[0] for entry in app.add_middleware.call_args_list]
    assert setup.BrotliMiddleware not in registered
    assert setup.ProxyHeadersMiddleware not in registered
    assert setup.TrustedHostMiddleware not in registered
    assert registered == [
        setup.NulCharacterGuardMiddleware,
        ContentSizeLimitMiddleware,
        ResponseHardeningMiddleware,
        SecurityHeadersMiddleware,
        setup.SearchTextPrivacyMiddleware,
        RequestIDMiddleware,
    ]


def test_promote_prometheus_middleware_handles_missing_and_present_entries():
    other = SimpleNamespace(cls=RequestIDMiddleware)
    metrics_entry = SimpleNamespace(cls=PrometheusRequestMetricsMiddleware)
    app_with_metrics = SimpleNamespace(user_middleware=[other, metrics_entry])
    setup._promote_prometheus_middleware(app_with_metrics)
    assert app_with_metrics.user_middleware == [metrics_entry, other]

    app_without_metrics = SimpleNamespace(user_middleware=[other])
    setup._promote_prometheus_middleware(app_without_metrics)
    assert app_without_metrics.user_middleware == [other]


def test_rate_limiting_maps_every_endpoint_bucket_in_order():
    app = MagicMock()
    reset_rate = "7/minute"

    setup._configure_rate_limiting(
        app,
        _rate_settings(
            rate_limit_storage_backend="redis",
            rate_limit_storage_uri="  redis://trimmed.example/0  ",
            rate_limit_news="1/minute",
            rate_limit_events="2/minute",
            rate_limit_chat_typing="3/minute",
            rate_limit_chat="4/minute",
            rate_limit_auth_login="5/minute",
            rate_limit_auth_register="6/minute",
            rate_limit_auth_password_reset=reset_rate,
            rate_limit_users_me="8/minute",
            rate_limit_static="9/minute",
            rate_limit_websocket="10/minute",
        ),
    )

    kwargs = app.add_middleware.call_args.kwargs
    assert kwargs["storage_backend"] == "redis"
    assert kwargs["redis_url"] == "redis://trimmed.example/0"
    assert kwargs["endpoint_limits"] == (
        EndpointRateLimit("/api/v1/news", 1, 60, ""),
        EndpointRateLimit("/api/v1/events", 2, 60, ""),
        EndpointRateLimit("/api/v1/chats/", 3, 60, "/typing"),
        EndpointRateLimit("/api/v1/chat", 4, 60, ""),
        EndpointRateLimit("/api/v1/auth/login", 5, 60, ""),
        EndpointRateLimit("/api/v1/auth/register", 6, 60, ""),
        EndpointRateLimit("/api/v1/password/forgot", 7, 60, ""),
        EndpointRateLimit("/api/v1/users/me", 8, 60, ""),
        EndpointRateLimit("/api/v1/img", 9, 60, ""),
        EndpointRateLimit("/ws", 10, 60, ""),
    )

    app.reset_mock()
    setup._configure_rate_limiting(
        app,
        _rate_settings(
            rate_limit_storage_backend="other",
            rate_limit_storage_uri="redis://ignored.example/0",
            rate_limit_news="",
            rate_limit_chat="",
        ),
    )
    fallback_kwargs = app.add_middleware.call_args.kwargs
    assert fallback_kwargs["storage_backend"] == "memory"
    assert fallback_kwargs["redis_url"] is None
    assert fallback_kwargs["endpoint_limits"] == ()


def test_tenant_middleware_forwards_configured_mvp_tenant_id():
    import uuid

    app = MagicMock()
    tenant_id = uuid.UUID("11111111-1111-1111-1111-111111111111")
    hmac_value = "configured-hmac-value"
    settings = SimpleNamespace(
        internal_hmac_secret=hmac_value,
        mvp_tenant_id=tenant_id,
    )

    setup._configure_tenant_middleware(app, settings)

    assert app.add_middleware.call_args == call(
        TenantContextMiddleware,
        internal_hmac_secret=hmac_value,
        mvp_tenant_id=tenant_id,
    )


def test_internal_access_ip_fallback_requires_boolean_true_development_flag():
    app = MagicMock()
    auth_token = "internal-token"
    for dev_value in (False, "true", 1):
        app.reset_mock()
        settings = SimpleNamespace(
            internal_allowed_ips_list=[],
            internal_auth_header="X-Internal-Auth",
            internal_auth_token=auth_token,
            is_development=dev_value,
        )
        setup._configure_internal_access_middleware(app, settings)
        assert app.add_middleware.call_args.kwargs["allow_ip_fallback"] is False


def test_configure_middleware_skips_proxy_headers_when_unavailable():
    app = MagicMock()
    settings = SimpleNamespace(
        response_compression_enabled=False,
        trusted_proxies_list=["10.0.0.0/8"],
        allowed_hosts_list=None,
        max_upload_body_bytes=50,
        max_json_body_bytes=10,
    )

    with (
        patch.object(setup, "ProxyHeadersMiddleware", None),
        patch.object(setup, "_configure_tenant_middleware"),
        patch.object(setup, "_configure_csrf_middleware"),
        patch.object(setup, "_configure_internal_access_middleware"),
        patch.object(setup, "_configure_rate_limiting"),
        patch.object(setup, "_configure_cors_middleware"),
    ):
        setup.configure_middleware(app, settings)

    registered = [entry.args[0] for entry in app.add_middleware.call_args_list]
    assert registered == [
        setup.NulCharacterGuardMiddleware,
        ContentSizeLimitMiddleware,
        ResponseHardeningMiddleware,
        SecurityHeadersMiddleware,
        setup.SearchTextPrivacyMiddleware,
        RequestIDMiddleware,
    ]
