"""What core helpers report to clients, operators and telemetry backends."""

from __future__ import annotations

import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import grpc.aio
import pytest
from openfeature import api as feature_api
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import Event, ReadableSpan
from opentelemetry.sdk.util.instrumentation import InstrumentationScope
from opentelemetry.trace import SpanContext, SpanKind, Status, StatusCode

import app.core.feature_flags as feature_flags
import app.core.metrics as metrics
import app.core.middleware.search_privacy as search_privacy
import app.core.middleware.setup as middleware_setup
import app.core.migration_settings as migration_settings
import app.core.observability as observability
import app.core.otel_span_privacy as span_privacy
import app.core.profiling as profiling
import app.core.ratelimit.strategies.base as limit_base
import app.core.ratelimit.utils as limit_utils
import app.core.spicedb as spicedb
from app.core.exceptions.handlers import _loc_to_pointer
from app.core.lifespan import RuntimeFeatureOverrides
from app.core.ratelimit.exceptions import RateLimitExceeded
from app.cqrs.commands.schedule import _require_linkable
from app.models.enums import UserRole
from tests.helpers.log_events import captured_log_events

pytestmark = pytest.mark.anyio


@pytest.mark.parametrize(
    ("location", "pointer"),
    [
        ((), ""),
        (("body", "items", 0), "/body/items/0"),
        (("a/b", "c~d"), "/a~1b/c~0d"),
    ],
)
def test_validation_location_becomes_a_json_pointer(location, pointer) -> None:
    assert _loc_to_pointer(location) == pointer


@pytest.mark.parametrize(
    ("override", "expected"), [(None, True), (False, False), (True, True)]
)
def test_runtime_override_wins_over_the_default(override, expected) -> None:
    overrides = RuntimeFeatureOverrides(semantic_search_enabled=override)

    assert overrides.resolve("semantic_search_enabled", default=True) is expected


# Feature flag diagnostics


def _provider(
    monkeypatch: pytest.MonkeyPatch, *, default: bool, client: object
) -> None:
    monkeypatch.setattr(feature_flags, "_ensure_provider", lambda: None)
    monkeypatch.setattr(
        feature_api,
        "get_provider_metadata",
        lambda: SimpleNamespace(is_default_provider=default, name="gitops-provider"),
    )
    monkeypatch.setattr(feature_api, "get_client", lambda: client)
    definition = SimpleNamespace(
        name="sample-flag", default=True, description="A flag", config_path="flags"
    )
    monkeypatch.setattr(feature_flags, "_FLAG_DEFINITIONS", (definition,))


def test_missing_flag_provider_is_reported(monkeypatch: pytest.MonkeyPatch) -> None:
    _provider(monkeypatch, default=True, client=None)

    with captured_log_events(feature_flags) as events:
        snapshots = feature_flags.list_feature_flags()

    assert snapshots
    assert events == [
        {
            "event": "Feature flag diagnostics are using the OpenFeature no-op provider",
            "log_level": "warning",
        }
    ]


def test_flag_that_cannot_be_read_keeps_its_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client = SimpleNamespace(
        get_boolean_details=MagicMock(side_effect=LookupError("broken"))
    )
    _provider(monkeypatch, default=False, client=client)

    with captured_log_events(feature_flags) as events:
        snapshots = feature_flags.list_feature_flags()

    assert [item["evaluation_reason"] for item in snapshots] == ["ERROR"] * len(
        snapshots
    )
    assert {item["provider"] for item in snapshots} == {"gitops-provider"}
    assert [item["enabled"] for item in snapshots] == [
        item["default"] for item in snapshots
    ]
    first = events[0]
    assert first["event"] == "Feature flag diagnostics failed for %s: %s"
    assert first["log_level"] == "debug"
    assert first["positional_args"][0] == snapshots[0]["name"]
    assert str(first["positional_args"][1]) == "broken"


# Metrics


def test_pool_gauges_follow_the_pool(monkeypatch: pytest.MonkeyPatch) -> None:
    pool = SimpleNamespace(
        size=lambda: 5, checkedout=lambda: 2, overflow=lambda: -3, checkedin=lambda: 3
    )
    monkeypatch.setattr(
        metrics, "engine", SimpleNamespace(sync_engine=SimpleNamespace(pool=pool))
    )
    names = ("SIZE", "CHECKEDOUT", "OVERFLOW", "CHECKEDIN")
    gauges = {name: MagicMock() for name in names}
    for name, gauge in gauges.items():
        monkeypatch.setattr(metrics, f"_DB_POOL_{name}", gauge)

    metrics._record_pool_metrics()

    written = [gauges[name].set.call_args.args[0] for name in names]
    assert written == [5.0, 2.0, 0.0, 3.0]


def test_failed_pool_reading_is_only_noted(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(metrics, "engine", SimpleNamespace())

    with captured_log_events(metrics) as events:
        metrics._record_pool_metrics()

    assert events == [
        {
            "event": "Failed to collect pool metrics",
            "log_level": "debug",
            "exc_info": True,
        }
    ]


def test_counters_and_gauges_receive_their_labels(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failed, active, adoption = MagicMock(), MagicMock(), MagicMock()
    monkeypatch.setattr(metrics, "_NOTIFICATIONS_FAILED", failed)
    monkeypatch.setattr(metrics, "_ACTIVE_USERS", active)
    monkeypatch.setattr(metrics, "_MFA_ADOPTION", adoption)

    metrics.record_notification_failed("push", "expired")
    metrics.set_active_users(4)
    metrics.set_mfa_adoption(9)

    failed.labels.assert_called_once_with(type="push", reason="expired")
    active.labels.assert_called_once_with(period="daily")
    active.labels.return_value.set.assert_called_once_with(4.0)
    adoption.set.assert_called_once_with(9.0)


# Search text in error reports


@pytest.mark.parametrize(
    ("length", "marked"), [(64 * 1024, False), (64 * 1024 + 1, True)]
)
def test_only_text_over_the_limit_is_marked_as_cut(length, marked) -> None:
    result = search_privacy._mark_cut("kept", "x" * length)

    assert result == ("kept[TRUNCATED]" if marked else "kept")


def test_event_of_a_search_request_loses_the_searched_text() -> None:
    event = {
        "request": {"query_string": "q=ivanov"},
        "breadcrumbs": {
            "values": [{"message": "q=ivanov", "data": {"query": "search=petrov"}}]
        },
        "exception": {
            "values": [{"stacktrace": {"frames": [{"vars": {"text": "ivanov"}}]}}]
        },
    }

    result = search_privacy._event_processor("q=REDACTED")(event, {})

    assert result["request"]["query_string"] == "q=REDACTED"
    assert result["breadcrumbs"]["values"] == [
        {"message": "q=REDACTED", "data": {"query": "search=REDACTED"}}
    ]
    assert result["exception"]["values"][0]["stacktrace"]["frames"] == [{}]
    assert event["request"]["query_string"] == "q=ivanov"


def test_event_of_another_request_keeps_its_breadcrumbs() -> None:
    event = {"breadcrumbs": {"values": [{"message": "q=ivanov"}]}}

    assert search_privacy._event_processor(None)(event, {}) == event
    assert search_privacy._event_processor("q=REDACTED")({"level": "error"}, {}) == {
        "level": "error"
    }


def test_error_report_keeps_no_request_secrets() -> None:
    event = {
        "request": {
            "cookies": "a",
            "data": "b",
            "query_string": "c",
            "url": "kept",
            "headers": {"Content-Type": "text/plain", "Authorization": "secret"},
        }
    }

    result = observability._without_request_secrets(event, {})

    assert result["request"] == {
        "url": "kept",
        "headers": {"Content-Type": "text/plain"},
    }


def test_csrf_protection_takes_its_cookie_settings_from_the_application() -> None:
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


@pytest.mark.parametrize("url", [None, ""])
def test_models_default_to_postgresql_without_a_database_url(
    monkeypatch: pytest.MonkeyPatch, url
) -> None:
    monkeypatch.setattr(
        migration_settings,
        "load_migration_settings",
        lambda: SimpleNamespace(database_url=url),
    )

    assert migration_settings.database_dialect_for_models() == "postgresql"


# Spans

DATABASE_ERROR = 'value "person@example.com" rejected'


def test_database_error_event_of_a_span_is_cleaned() -> None:
    event = Event(
        "exception",
        {"exception.type": "psycopg.Error", "exception.message": DATABASE_ERROR},
        42,
    )

    result = span_privacy._clean_event(event)

    assert (result.name, result.timestamp) == ("exception", 42)
    assert "person@example.com" not in result.attributes["exception.message"]
    assert result.attributes["exception.type"] == "psycopg.Error"


def test_cleaned_span_keeps_everything_but_the_values() -> None:
    context = SpanContext(1, 2, is_remote=False)
    parent = SpanContext(1, 3, is_remote=False)
    resource = Resource.create({"service.name": "backend"})
    scope = InstrumentationScope("tests")
    span = ReadableSpan(
        name="query",
        context=context,
        parent=parent,
        resource=resource,
        attributes={"db.system": "postgresql"},
        events=[],
        kind=SpanKind.CLIENT,
        status=Status(StatusCode.ERROR, DATABASE_ERROR),
        start_time=10,
        end_time=20,
        instrumentation_scope=scope,
    )

    result = span_privacy._clean_span(span)

    assert (result.name, result.context, result.parent) == ("query", context, parent)
    assert (result.resource, result.instrumentation_scope) == (resource, scope)
    assert (result.kind, result.start_time, result.end_time) == (
        SpanKind.CLIENT,
        10,
        20,
    )
    assert dict(result.attributes) == {"db.system": "postgresql"}
    assert result.status.status_code is StatusCode.ERROR
    assert "person@example.com" not in result.status.description


def test_flush_waits_thirty_seconds_unless_told_otherwise() -> None:
    inner = MagicMock()
    exporter = span_privacy.ScrubbingSpanExporter(inner)

    assert exporter.force_flush() is inner.force_flush.return_value
    inner.force_flush.assert_called_once_with(30000)


# Profiling


@pytest.mark.parametrize(("value", "enabled"), [("TRUE", True), ("no", False)])
def test_profiler_follows_the_environment(
    monkeypatch: pytest.MonkeyPatch, value, enabled
) -> None:
    monkeypatch.setenv("ENABLE_PROFILING", value)

    result = profiling.get_profiler()

    assert isinstance(result, profiling.PyroscopeProfiler) is enabled


@pytest.mark.parametrize(
    ("configured", "address"),
    [(None, "http://pyroscope:4040"), ("http://other:1", "http://other:1")],
)
def test_profiler_address_and_name(
    monkeypatch: pytest.MonkeyPatch, configured, address
) -> None:
    monkeypatch.delenv("PYROSCOPE_SERVER_ADDRESS", raising=False)
    if configured:
        monkeypatch.setenv("PYROSCOPE_SERVER_ADDRESS", configured)

    profiler = profiling.PyroscopeProfiler()

    assert profiler.application_name == "university-backend"
    assert profiler.server_address == address


# Rate limiting


def test_rate_limit_error_message() -> None:
    assert str(RateLimitExceeded(MagicMock())) == "Rate limit exceeded"


def test_client_factory_can_be_replaced_and_restored(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(limit_base, "_redis_factory", limit_base._redis_factory)
    monkeypatch.setattr(limit_base, "_shared_clients", {})
    custom = MagicMock()

    limit_base.set_rate_limit_client_factory(custom)
    assert limit_base._redis_factory is custom

    limit_base.set_rate_limit_client_factory(None)
    assert limit_base._redis_factory is limit_base._create_redis_pool


_SUBJECT = "01234567-89ab-cdef-0123-456789abcdef"


@pytest.mark.parametrize(
    ("subject", "expected"),
    [
        (_SUBJECT, _SUBJECT),
        (_SUBJECT.upper(), None),
        (_SUBJECT.replace("-", ""), None),
        ("not-an-id", None),
        (uuid.UUID(_SUBJECT), None),
        (None, None),
    ],
)
def test_only_a_canonical_identifier_names_a_user(subject, expected) -> None:
    assert limit_utils._canonical_user_subject(subject) == expected


def test_token_without_type_claims_counts_as_an_access_token() -> None:
    assert limit_utils._is_access_token_payload({}) is True
    assert limit_utils._is_access_token_payload({"typ": "access"}) is True
    assert limit_utils._is_access_token_payload({"type": "refresh"}) is False


# Authorization service channel


@pytest.mark.parametrize("use_ssl", [True, False], ids=["tls", "plain"])
def test_channel_carries_the_target_and_the_token(
    monkeypatch: pytest.MonkeyPatch, use_ssl
) -> None:
    secure, insecure = MagicMock(), MagicMock()
    monkeypatch.setattr(grpc.aio, "secure_channel", secure)
    monkeypatch.setattr(grpc.aio, "insecure_channel", insecure)
    monkeypatch.setattr(
        "grpcutil.bearer_token_credentials", lambda token: ("credentials", token)
    )
    options = [("grpc.option", 1)]
    token = uuid.uuid4().hex

    spicedb.create_async_spicedb_channel(
        "host:1", token, use_ssl=use_ssl, options=options
    )

    if use_ssl:
        secure.assert_called_once_with(
            "host:1", ("credentials", token), options=options
        )
        insecure.assert_not_called()
        return
    secure.assert_not_called()
    assert insecure.call_args.args == ("host:1",)
    assert insecure.call_args.kwargs["options"] == options
    interceptors = insecure.call_args.kwargs["interceptors"]
    assert len(interceptors) == 2
    assert [item._token for item in interceptors] == [token, token]


async def test_unary_call_is_sent_with_the_token() -> None:
    token = uuid.uuid4().hex
    interceptor = spicedb._UnaryBearerTokenInterceptor(token)
    details = grpc.aio.ClientCallDetails("/m", None, None, None, None)
    request = object()
    continuation = AsyncMock(return_value="call")

    result = await interceptor.intercept_unary_unary(continuation, details, request)

    assert result == "call"
    sent_details, sent_request = continuation.await_args.args
    assert sent_request is request
    assert list(sent_details.metadata) == [("authorization", f"Bearer {token}")]


def test_only_an_administrator_links_another_account() -> None:
    mine, other = uuid.uuid4(), uuid.uuid4()

    _require_linkable(mine, None, actor_id=mine, actor_role=UserRole.TEACHER)
    _require_linkable(other, None, actor_id=mine, actor_role=UserRole.ADMIN)
    with pytest.raises(
        PermissionError, match=r"^Only an administrator links another account$"
    ):
        _require_linkable(other, None, actor_id=mine, actor_role=UserRole.TEACHER)
