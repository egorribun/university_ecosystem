"""Middleware setup with objects that lack optional attributes.

Test doubles and embedding applications may not provide all of them.
"""

from __future__ import annotations

from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.middleware.trustedhost import TrustedHostMiddleware

from app.core.metrics import PrometheusRequestMetricsMiddleware
from app.core.middleware.content_size import ContentSizeLimitMiddleware
from app.core.middleware.setup import (
    _promote_prometheus_middleware,
    configure_middleware,
)
from tests.test_middleware_setup import _make_settings


def test_an_application_without_a_middleware_list_is_left_alone():
    app = SimpleNamespace()

    _promote_prometheus_middleware(app)

    assert vars(app) == {}


def test_entries_without_a_middleware_class_are_passed_over():
    unnamed = SimpleNamespace()
    metrics = SimpleNamespace(cls=PrometheusRequestMetricsMiddleware)
    app = SimpleNamespace(user_middleware=[unnamed, metrics])

    _promote_prometheus_middleware(app)

    assert app.user_middleware == [metrics, unnamed]


def test_settings_without_allowed_hosts_add_no_host_check():
    app = FastAPI()
    settings = _make_settings()
    del settings.allowed_hosts_list

    configure_middleware(app, settings)

    classes = [entry.cls for entry in app.user_middleware]
    assert TrustedHostMiddleware not in classes
    assert ContentSizeLimitMiddleware in classes
