"""Proxy to expose middleware setup hook externally without circular dependencies."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from brotli_asgi import BrotliMiddleware
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.trustedhost import TrustedHostMiddleware

from app.api.internal import INTERNAL_ROUTE_PREFIXES
from app.core.csrf import CSRFMiddleware
from app.core.internal_access import (
    PRESENCE_CALLBACK_PATH,
    ROOM_JOIN_CALLBACK_PATH,
    InternalAccessMiddleware,
    has_valid_internal_token,
)
from app.core.logging import get_logger
from app.core.metrics import PrometheusRequestMetricsMiddleware
from app.core.ratelimit import EndpointRateLimit, RateLimitMiddleware, parse_rate_limit
from app.core.security_headers import SecurityHeadersMiddleware

from .content_size import ContentSizeLimitMiddleware
from .input_guard import NulCharacterGuardMiddleware
from .request_id import RequestIDMiddleware
from .response_hardening import ResponseHardeningMiddleware
from .search_privacy import SearchTextPrivacyMiddleware
from .tenant import TenantContextMiddleware

logger = get_logger(__name__)

try:
    from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware
except ImportError:
    ProxyHeadersMiddleware: Any = None  # type: ignore[no-redef]

if TYPE_CHECKING:
    from collections.abc import Callable

    from fastapi import Request

    from app.core.config import Settings


_MISSING_DEVELOPMENT_SETTING = object()


def _configure_tenant_middleware(app: FastAPI, settings: Settings) -> None:
    app.add_middleware(
        TenantContextMiddleware,
        internal_hmac_secret=settings.internal_hmac_secret,
        mvp_tenant_id=getattr(settings, "mvp_tenant_id", None),
    )


def _configure_internal_access_middleware(app: FastAPI, settings: Settings) -> None:
    # Internal Access — only allowed IPs & tokens.  Settings normally always
    # provides this field, but test doubles and older embedding applications
    # may omit it.  Keep that compatibility path fail-closed and observable so
    # a malformed configuration cannot silently opt into the IP fallback.
    development_setting = getattr(
        settings, "is_development", _MISSING_DEVELOPMENT_SETTING
    )
    if development_setting is _MISSING_DEVELOPMENT_SETTING:
        logger.warning("middleware_development_setting_missing")

    app.add_middleware(
        InternalAccessMiddleware,
        allowed_ips=settings.internal_allowed_ips_list,
        header_name=settings.internal_auth_header,
        header_token=settings.internal_auth_token,
        internal_prefixes=INTERNAL_ROUTE_PREFIXES,
        allow_ip_fallback=development_setting is True,
    )


def _promote_prometheus_middleware(app: FastAPI) -> None:
    """Place pre-registered PrometheusRequestMetricsMiddleware right inside RequestIDMiddleware.

    ``app.main`` calls ``configure_metrics(app)`` before ``configure_middleware(app)``.
    Because Starlette's ``add_middleware`` prepends (LIFO), leaving metrics at the
    tail would make it innermost and drop middleware-rejected 4xx/5xx responses.
    """
    user_middleware = getattr(app, "user_middleware", None)
    if not isinstance(user_middleware, list):
        return
    for index, entry in enumerate(user_middleware):
        if getattr(entry, "cls", None) is PrometheusRequestMetricsMiddleware:
            user_middleware.insert(0, user_middleware.pop(index))
            return


def _configure_csrf_middleware(app: FastAPI, settings: Settings) -> None:
    app.add_middleware(
        CSRFMiddleware,
        exempt_prefixes=(
            "/internal",
            "/api/v1/csp-report",
            # ws-hub posts with the internal token and no cookie.
            PRESENCE_CALLBACK_PATH,
        ),
        cookie_secure=settings.cookie_secure,
        cookie_samesite=settings.cookie_samesite,
        cookie_max_age=settings.access_token_expire_minutes * 60,
        csrf_hmac_secret=settings.csrf_hmac_secret,
    )


def _configure_rate_limiting(app: FastAPI, settings: Settings) -> None:
    if not settings.rate_limit_enabled:
        return

    # Extracted to named constant — was hardcoded
    # as (60, 60) in two places.
    _DEFAULT_RATE_LIMIT_FALLBACK = (60, 60)

    rate_limit_url = settings.rate_limit_storage_uri.strip()
    rate_limit_backend = settings.rate_limit_storage_backend.strip().lower()
    rate_limit_defaults = settings.rate_limit_default_list
    default_limit, default_window = parse_rate_limit(
        rate_limit_defaults[0] if rate_limit_defaults else None,
        fallback=_DEFAULT_RATE_LIMIT_FALLBACK,
    )

    # (path prefix, required path suffix, limit); the first match wins.
    limit_map = (
        ("/api/v1/news", "", settings.rate_limit_news),
        ("/api/v1/events", "", settings.rate_limit_events),
        # Typing pings must precede the chat prefix below: they would otherwise
        # fill the per-user chat bucket and starve message sends.
        ("/api/v1/chats/", "/typing", settings.rate_limit_chat_typing),
        ("/api/v1/chat", "", settings.rate_limit_chat),
        ("/api/v1/auth/login", "", settings.rate_limit_auth_login),
        ("/api/v1/auth/register", "", settings.rate_limit_auth_register),
        ("/api/v1/password/forgot", "", settings.rate_limit_auth_password_reset),
        ("/api/v1/users/me", "", settings.rate_limit_users_me),
        # One page loads many proxied images; give them their own budget so
        # they do not exhaust the default API budget of the same client.
        ("/api/v1/img", "", settings.rate_limit_static),
        ("/ws", "", settings.rate_limit_websocket),
    )

    endpoint_limits = []
    for pattern, suffix, limit_str in limit_map:
        if limit_str:
            limit_val, window_val = parse_rate_limit(
                limit_str, fallback=_DEFAULT_RATE_LIMIT_FALLBACK
            )
            if limit_val is not None:
                endpoint_limits.append(
                    EndpointRateLimit(pattern, limit_val, window_val, suffix)
                )

    storage_backend = "redis" if rate_limit_backend == "redis" else "memory"
    redis_url = rate_limit_url if storage_backend == "redis" else None

    app.add_middleware(
        RateLimitMiddleware,
        redis_url=redis_url,
        limit=default_limit,
        window_seconds=default_window,
        headers_enabled=settings.rate_limit_headers_enabled,
        storage_backend=storage_backend,
        endpoint_limits=tuple(endpoint_limits),
        uncounted=_hub_callback(settings),
    )


def _hub_callback(settings: Settings) -> Callable[[Request], bool]:
    """Recognise the hub's callbacks by their internal token.

    Every user of a hub replica reaches the backend from the hub's one address,
    so counted calls let one user spend everybody's joins and presence.  Without
    the token a callback is limited like any route, which bounds guessing it.
    """

    def has_token(request: Request) -> bool:
        path = str(request.scope.get("path", "")).rstrip("/")
        return path in (
            ROOM_JOIN_CALLBACK_PATH,
            PRESENCE_CALLBACK_PATH,
        ) and has_valid_internal_token(
            dict(request.scope.get("headers", [])),
            settings.internal_auth_header,
            settings.internal_auth_token,
        )

    return has_token


def _configure_cors_middleware(app: FastAPI, settings: Settings) -> None:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_allow_origins_list,
        allow_credentials=settings.cors_allow_credentials_effective,
        allow_methods=settings.cors_allow_methods_list,
        allow_headers=settings.cors_allow_headers_list,
        expose_headers=settings.cors_expose_headers_list,
    )


def configure_middleware(app: FastAPI, settings: Settings) -> None:
    """Configure all application middlewares in Starlette LIFO order.

    Starlette's ``add_middleware`` prepends to ``app.user_middleware`` (last added
    is outermost). Registering innermost-to-outermost yields runtime execution:

    ProxyHeaders -> RequestID -> SearchTextPrivacy -> PrometheusMetrics
    -> SecurityHeaders -> ResponseHardening -> CORS -> TrustedHost -> ContentSizeLimit
    -> NulCharacterGuard -> RateLimit -> InternalAccess -> CSRF -> Brotli
    -> TenantContext -> Router.
    """
    # 1. Innermost: Tenant context propagation
    _configure_tenant_middleware(app, settings)

    # 2. Response compression (Brotli)
    if settings.response_compression_enabled:
        app.add_middleware(
            BrotliMiddleware, minimum_size=512, gzip_fallback=True, quality=5
        )

    # 3. Cross-Site Protection (runs inside RequestID, SecurityHeaders, CORS)
    _configure_csrf_middleware(app, settings)

    # 4. Internal API access control
    _configure_internal_access_middleware(app, settings)

    # 5. Rate Limiting
    _configure_rate_limiting(app, settings)

    # 5b. Reject NUL in query strings and urlencoded forms (inside the size guard,
    # so the form bodies it buffers are already bounded)
    app.add_middleware(NulCharacterGuardMiddleware)

    # 6. Request body size guard
    app.add_middleware(
        ContentSizeLimitMiddleware,
        max_bytes=settings.max_upload_body_bytes,
        max_json_bytes=settings.max_json_body_bytes,
    )

    # 7. Host validation
    if allowed_hosts := getattr(settings, "allowed_hosts_list", None):
        app.add_middleware(TrustedHostMiddleware, allowed_hosts=allowed_hosts)

    # 8. CORS (inside ResponseHardening so Vary: Origin sees Access-Control-Allow-Origin)
    _configure_cors_middleware(app, settings)

    # 9. Pure ASGI response hardening (Cache-Control, CORS Vary)
    app.add_middleware(ResponseHardeningMiddleware)

    # 10. Security headers (CSP, HSTS, XFO, COOP/COEP/CORP on ALL responses incl. errors)
    app.add_middleware(SecurityHeadersMiddleware, settings=settings)

    # 11. Promote Prometheus metrics outside SecurityHeaders so early rejections count
    _promote_prometheus_middleware(app)

    # 12. Hide search text from traces and error reports, outside everything that
    # can reject or fail a request
    app.add_middleware(SearchTextPrivacyMiddleware)

    # 13. Request correlation ID (outermost before ProxyHeaders so all logs & errors have it)
    app.add_middleware(RequestIDMiddleware)

    # 14. Outermost: Proxy header normalization so client IP/scheme are trusted downstream
    if ProxyHeadersMiddleware is not None and (
        trusted_proxies := settings.trusted_proxies_list
    ):
        app.add_middleware(ProxyHeadersMiddleware, trusted_hosts=trusted_proxies)
