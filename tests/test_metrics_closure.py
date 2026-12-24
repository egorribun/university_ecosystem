"""Behavioral coverage closure for metrics runtime and access controls."""

from __future__ import annotations

import base64
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.requests import Request


def _request(
    *,
    path: str = "/metrics",
    client: tuple[str, int] | None = ("127.0.0.1", 12345),
    headers: dict[str, str] | None = None,
) -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": path,
        "root_path": "",
        "headers": [
            (name.lower().encode("latin-1"), value.encode("latin-1"))
            for name, value in (headers or {}).items()
        ],
        "client": client,
        "server": ("testserver", 80),
        "scheme": "http",
    }
    return Request(scope)


def test_metric_factory_reuses_existing_collectors_and_reraises_unknown_duplicates() -> (
    None
):
    from app.core import metrics

    existing = object()
    registry = SimpleNamespace(_names_to_collectors={"existing_metric": existing})
    with patch.object(metrics, "REGISTRY", registry):
        assert (
            metrics._get_or_create_metric(MagicMock(), "existing_metric", "doc")
            is existing
        )

        class DuplicateMetric:
            def __init__(self, *_args, **_kwargs):
                raise ValueError("duplicate metric")

        assert (
            metrics._get_or_create_metric(DuplicateMetric, "existing_metric", "doc")
            is existing
        )

        with pytest.raises(ValueError, match="duplicate metric"):
            metrics._get_or_create_metric(DuplicateMetric, "unknown_metric", "doc")

        class RegisterThenDuplicate:
            def __init__(self, name, *_args, **_kwargs):
                registry._names_to_collectors[name] = existing
                raise ValueError("registered duplicate metric")

        assert (
            metrics._get_or_create_metric(
                RegisterThenDuplicate, "registered_metric", "doc"
            )
            is existing
        )

    assert metrics._get_or_create_metric(None, "disabled_metric", "doc") is None


def test_optional_event_metric_recorders_swallow_backend_errors() -> None:
    from app.core import metrics

    watch = MagicMock()
    revocations = MagicMock()
    denials = MagicMock()
    for collector in (watch, revocations, denials):
        collector.labels.side_effect = RuntimeError("metric backend unavailable")
    with (
        patch.object(metrics, "_SPICEDB_WATCH_EVENTS", watch),
        patch.object(metrics, "_WS_HUB_SESSIONS_REVOKED", revocations),
        patch.object(metrics, "_ABAC_ACCESS_DENIED", denials),
    ):
        metrics.record_spicedb_watch_event()
        metrics.record_ws_hub_session_revoked()
        metrics.record_abac_access_denied()

    watch.labels.assert_called_once_with(event_type="update")
    revocations.labels.assert_called_once_with(reason="access_revoked")
    denials.labels.assert_called_once_with(rule="unknown")

    with (
        patch.object(metrics, "_SPICEDB_WATCH_EVENTS", None),
        patch.object(metrics, "_WS_HUB_SESSIONS_REVOKED", None),
        patch.object(metrics, "_ABAC_ACCESS_DENIED", None),
    ):
        assert metrics.record_spicedb_watch_event() is None
        assert metrics.record_ws_hub_session_revoked() is None
        assert metrics.record_abac_access_denied() is None


def test_metric_recorders_fail_closed_when_prometheus_is_unavailable() -> None:
    from app.core import metrics

    names = (
        "_BACKGROUND_TASK_ERRORS",
        "_LOGIN_SUCCESS",
        "_LOGIN_FAILURE",
        "_NOTIFICATIONS_DELIVERED",
        "_NOTIFICATIONS_FAILED",
        "_EVENT_REGISTRATIONS",
        "_ACTIVE_USERS",
        "_MFA_ADOPTION",
        "_PRESENCE_EVENTS",
        "_PRESENCE_THROTTLED",
        "_CSP_REPORTS",
        "_CHAT_MESSAGES_TOTAL",
        "_WS_CONNECTIONS_ACTIVE",
        "_CACHE_HITS",
        "_CACHE_MISSES",
        "_CIRCUIT_BREAKER_STATE",
        "_CIRCUIT_BREAKER_TRIPS",
    )
    with patch.multiple(metrics, **{name: None for name in names}):
        assert metrics.record_background_task_error("worker") is None
        assert metrics.record_login_success() is None
        assert metrics.record_login_failure() is None
        assert metrics.record_notification_delivered("email") is None
        assert metrics.record_notification_failed("email", "timeout") is None
        assert metrics.record_event_registration() is None
        assert metrics.set_active_users(1) is None
        assert metrics.set_mfa_adoption(1) is None
        assert metrics.record_presence_event("online", "web") is None
        assert metrics.record_presence_throttled("online", "web") is None
        assert metrics.record_csp_report("blocked") is None
        assert metrics.record_chat_message("direct") is None
        assert metrics.set_ws_connections_active("/ws", 1) is None
        assert metrics.inc_ws_connections("/ws") is None
        assert metrics.dec_ws_connections("/ws") is None
        assert metrics.record_cache_hit() is None
        assert metrics.record_cache_miss() is None
        assert metrics.record_circuit_breaker_state("redis", "open") is None
        assert metrics.record_circuit_breaker_trip("redis") is None


def test_metric_recorders_emit_positive_events_and_values() -> None:
    from app.core import metrics

    def exercise_labels(
        name: str,
        callback,
        expected: dict[str, object],
        operation: str = "inc",
        value: float | None = None,
    ) -> None:
        collector = MagicMock()
        with patch.object(metrics, name, collector):
            callback()
        collector.labels.assert_called_once_with(**expected)
        if value is None:
            getattr(collector.labels.return_value, operation).assert_called_once_with()
        else:
            getattr(collector.labels.return_value, operation).assert_called_once_with(
                value
            )

    exercise_labels(
        "_BACKGROUND_TASK_ERRORS",
        lambda: metrics.record_background_task_error("scheduler"),
        {"task_name": "scheduler"},
    )
    exercise_labels(
        "_LOGIN_SUCCESS",
        lambda: metrics.record_login_success("email_otp"),
        {"method": "email_otp"},
    )
    exercise_labels(
        "_LOGIN_FAILURE",
        lambda: metrics.record_login_failure("locked"),
        {"reason": "locked"},
    )
    exercise_labels(
        "_NOTIFICATIONS_DELIVERED",
        lambda: metrics.record_notification_delivered("push"),
        {"type": "push"},
    )
    exercise_labels(
        "_NOTIFICATIONS_FAILED",
        lambda: metrics.record_notification_failed("email", "timeout"),
        {"type": "email", "reason": "timeout"},
    )
    exercise_labels(
        "_ACTIVE_USERS",
        lambda: metrics.set_active_users(3, period="weekly"),
        {"period": "weekly"},
        "set",
        3.0,
    )
    exercise_labels(
        "_PRESENCE_EVENTS",
        lambda: metrics.record_presence_event("online", "web"),
        {"state": "online", "source": "web"},
    )
    exercise_labels(
        "_PRESENCE_THROTTLED",
        lambda: metrics.record_presence_throttled("away", "mobile"),
        {"state": "away", "source": "mobile"},
    )
    exercise_labels(
        "_CSP_REPORTS",
        lambda: metrics.record_csp_report("blocked"),
        {"outcome": "blocked"},
    )
    exercise_labels(
        "_CHAT_MESSAGES_TOTAL",
        lambda: metrics.record_chat_message("group"),
        {"channel": "group"},
    )
    exercise_labels(
        "_WS_CONNECTIONS_ACTIVE",
        lambda: metrics.set_ws_connections_active("/ws", 4),
        {"path": "/ws"},
        "set",
        4.0,
    )
    exercise_labels(
        "_CACHE_HITS",
        lambda: metrics.record_cache_hit("memory"),
        {"backend": "memory"},
    )
    exercise_labels(
        "_CACHE_MISSES",
        lambda: metrics.record_cache_miss("memory"),
        {"backend": "memory"},
    )

    event_registrations = MagicMock()
    with patch.object(metrics, "_EVENT_REGISTRATIONS", event_registrations):
        metrics.record_event_registration()
    event_registrations.inc.assert_called_once()

    mfa_adoption = MagicMock()
    with patch.object(metrics, "_MFA_ADOPTION", mfa_adoption):
        metrics.set_mfa_adoption(7)
    mfa_adoption.set.assert_called_once_with(7.0)

    ws_connections = MagicMock()
    with patch.object(metrics, "_WS_CONNECTIONS_ACTIVE", ws_connections):
        metrics.inc_ws_connections("/ws")
        metrics.dec_ws_connections("/ws")
    assert ws_connections.labels.call_count == 2
    ws_connections.labels.assert_called_with(path="/ws")
    ws_connections.labels.return_value.inc.assert_called_once()
    ws_connections.labels.return_value.dec.assert_called_once()

    circuit_state = MagicMock()
    with patch.object(metrics, "_CIRCUIT_BREAKER_STATE", circuit_state):
        metrics.record_circuit_breaker_state("redis", "half_open")
    circuit_state.labels.assert_called_once_with(service="redis")
    circuit_state.labels.return_value.set.assert_called_once_with(2.0)

    circuit_trips = MagicMock()
    with patch.object(metrics, "_CIRCUIT_BREAKER_TRIPS", circuit_trips):
        metrics.record_circuit_breaker_trip("redis")
    circuit_trips.labels.assert_called_once_with(service="redis")
    circuit_trips.labels.return_value.inc.assert_called_once_with()


def test_metrics_authorization_rejects_malformed_and_wrong_credentials(
    monkeypatch,
) -> None:
    from app.core import metrics

    # Patch the dependency where the module under test looks it up.  A separate
    # config reload test may legitimately replace ``app.core.config.settings``
    # during the same process, while ``metrics.settings`` remains its imported
    # singleton.  Patching the lookup site keeps this authorization contract
    # independent from module reload order.
    monkeypatch.setattr(
        metrics,
        "settings",
        SimpleNamespace(
            metrics_basic_auth_username="metrics-user",
            metrics_basic_auth_password="metrics-pass",  # pragma: allowlist secret
        ),
    )

    assert metrics._is_authorized(_request()) is False
    assert (
        metrics._is_authorized(_request(headers={"Authorization": "Basic !!!"}))
        is False
    )
    no_separator = base64.b64encode(b"metrics-user").decode()
    assert (
        metrics._is_authorized(
            _request(headers={"Authorization": f"Basic {no_separator}"})
        )
        is False
    )
    wrong = base64.b64encode(b"metrics-user:wrong").decode()
    assert (
        metrics._is_authorized(_request(headers={"Authorization": f"Basic {wrong}"}))
        is False
    )
    valid = base64.b64encode(b"metrics-user:metrics-pass").decode()
    assert (
        metrics._is_authorized(_request(headers={"Authorization": f"Basic {valid}"}))
        is True
    )


def test_metrics_authorization_allows_only_loopback_without_credentials(
    monkeypatch,
) -> None:
    from app.core import metrics
    from app.core.config import settings

    monkeypatch.setattr(settings, "metrics_basic_auth_username", "")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "")
    monkeypatch.setattr(settings, "metrics_allowlist", "127.0.0.1,localhost")
    assert metrics._is_authorized(_request()) is True

    monkeypatch.setattr(settings, "metrics_allowlist", "10.0.0.0/8")
    assert metrics._is_authorized(_request()) is False

    monkeypatch.setattr(settings, "metrics_basic_auth_username", "metrics-user")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "")
    assert metrics._is_authorized(_request()) is False


def test_metrics_allowlist_handles_empty_invalid_and_hostname_values(
    monkeypatch,
) -> None:
    from app.core import metrics
    from app.core.config import settings

    monkeypatch.setattr(settings, "metrics_allowlist", " , 127.0.0.1, ")
    assert list(metrics._iter_allowlist()) == ["127.0.0.1"]
    assert metrics._is_loopback_value("not-an-address") is False

    monkeypatch.setattr(settings, "metrics_allowlist", "")
    assert metrics._allowlist_is_loopback_only() is False
    assert metrics._is_allowed(_request()) is True

    monkeypatch.setattr(settings, "metrics_allowlist", "example.com")
    assert metrics._is_allowed(_request(client=("example.com", 80))) is True
    assert metrics._is_allowed(_request(client=("other.example", 80))) is False
    assert metrics._is_allowed(_request(client=None)) is False
    assert metrics._is_allowed(_request(client=("", 80))) is False

    monkeypatch.setattr(settings, "metrics_allowlist", "10.0.0.0/8")
    assert metrics._is_allowed(_request(client=("10.1.2.3", 80))) is True
    assert metrics._is_allowed(_request(client=("not-an-ip", 80))) is False


def test_metrics_auth_configuration_covers_disabled_and_loopback_modes(
    monkeypatch,
) -> None:
    from app.core import metrics
    from app.core.config import settings

    monkeypatch.setattr(settings, "enable_metrics_endpoint", False)
    assert metrics._metrics_auth_config_is_invalid() is False

    monkeypatch.setattr(settings, "enable_metrics_endpoint", True)
    monkeypatch.setattr(settings, "metrics_basic_auth_username", "")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "")
    monkeypatch.setattr(settings, "metrics_allowlist", "127.0.0.1")
    assert metrics._metrics_auth_config_is_invalid() is False


@pytest.mark.asyncio
async def test_request_metrics_middleware_records_success_error_and_noop() -> None:
    from app.core import metrics

    scope = _request().scope
    sent: list[dict] = []

    async def _receive() -> dict:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def _send(message: dict) -> None:
        sent.append(message)

    async def _ok_app(call_scope, receive, send) -> None:
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"part1", "more_body": True})
        assert len(sent) == 2  # Non-buffering streaming proof
        await send({"type": "http.response.body", "body": b"part2", "more_body": False})

    counter = MagicMock()
    duration = MagicMock()
    router_duration = MagicMock()
    router_errors = MagicMock()

    with (
        patch.object(metrics, "_REQUEST_COUNT", counter),
        patch.object(metrics, "_REQUEST_DURATION", duration),
        patch.object(metrics, "_ROUTER_DURATION", router_duration),
        patch.object(metrics, "_ROUTER_ERRORS", router_errors),
        patch.object(metrics.time, "perf_counter", side_effect=[1.0, 1.2]),
    ):
        await metrics.PrometheusRequestMetricsMiddleware(_ok_app)(
            scope, _receive, _send
        )

    assert len(sent) == 3
    counter.labels.assert_called_once_with(method="GET", path="unmatched", status="200")
    counter.labels.return_value.inc.assert_called_once_with()
    duration.labels.assert_called_once_with(method="GET", path="unmatched")
    duration.labels.return_value.observe.assert_called_once_with(pytest.approx(0.2))
    router_duration.labels.assert_called_once_with(
        router="root", method="GET", path="unmatched"
    )
    router_duration.labels.return_value.observe.assert_called_once_with(
        pytest.approx(0.2)
    )
    router_errors.labels.assert_not_called()

    async def _raise_error(call_scope, receive, send) -> None:
        raise RuntimeError("handler failed")

    with (
        patch.object(metrics, "_REQUEST_COUNT", counter),
        patch.object(metrics, "_REQUEST_DURATION", duration),
        patch.object(metrics, "_ROUTER_DURATION", router_duration),
        patch.object(metrics, "_ROUTER_ERRORS", router_errors),
        patch.object(metrics.time, "perf_counter", side_effect=[2.0, 2.1]),
    ):
        with pytest.raises(RuntimeError, match="handler failed"):
            await metrics.PrometheusRequestMetricsMiddleware(_raise_error)(
                scope, _receive, _send
            )

    router_errors.labels.assert_called_once_with(
        router="root", method="GET", path="unmatched", status="500"
    )
    router_errors.labels.return_value.inc.assert_called_once_with()

    ws_called = []

    async def _ws_app(call_scope, receive, send) -> None:
        ws_called.append(call_scope["type"])

    with (
        patch.object(metrics, "_REQUEST_COUNT", counter),
        patch.object(metrics, "_REQUEST_DURATION", duration),
    ):
        await metrics.PrometheusRequestMetricsMiddleware(_ws_app)(
            {"type": "websocket"}, _receive, _send
        )
    assert ws_called == ["websocket"]

    noop_called = []

    async def _noop_app(call_scope, receive, send) -> None:
        noop_called.append(call_scope["path"])

    with (
        patch.object(metrics, "_REQUEST_COUNT", None),
        patch.object(metrics, "_REQUEST_DURATION", None),
    ):
        await metrics.PrometheusRequestMetricsMiddleware(_noop_app)(
            scope, _receive, _send
        )
    assert noop_called == ["/metrics"]

    counter.reset_mock()
    duration.reset_mock()
    router_errors.reset_mock()
    sent.clear()
    with (
        patch.object(metrics, "_REQUEST_COUNT", counter),
        patch.object(metrics, "_REQUEST_DURATION", duration),
        patch.object(metrics, "_ROUTER_DURATION", None),
        patch.object(metrics, "_ROUTER_ERRORS", router_errors),
        patch.object(metrics.time, "perf_counter", side_effect=[3.0, 3.1]),
    ):
        await metrics.PrometheusRequestMetricsMiddleware(_ok_app)(
            scope, _receive, _send
        )
    counter.labels.assert_called_once_with(method="GET", path="unmatched", status="200")
    counter.labels.return_value.inc.assert_called_once_with()
    duration.labels.assert_called_once_with(method="GET", path="unmatched")
    duration.labels.return_value.observe.assert_called_once_with(pytest.approx(0.1))
    router_errors.labels.assert_not_called()


def test_metrics_route_and_router_fallbacks() -> None:
    from app.core import metrics

    request = _request(path="/raw")
    request.scope["route"] = SimpleNamespace(path="/items")
    assert metrics._resolve_path_template(request) == "/items"
    request.scope["route"] = SimpleNamespace(path="", owner=None)
    assert metrics._resolve_path_template(request) == "unmatched"
    request.scope["route"] = SimpleNamespace(
        path=None, owner=SimpleNamespace(prefix="/owner")
    )
    assert metrics._resolve_router_label(request) == "/owner"
    request.scope["route"] = SimpleNamespace(path=None, owner=None)
    assert metrics._resolve_router_label(request) == "root"


def test_request_metrics_use_route_templates_and_bound_unmatched_paths(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import metrics

    class MetricSink:
        def __init__(self) -> None:
            self.label_sets: list[dict[str, str]] = []

        def labels(self, **labels: str) -> MetricSink:
            self.label_sets.append(labels)
            return self

        def inc(self) -> None:
            pass

        def observe(self, _value: float) -> None:
            pass

    request_count = MetricSink()
    request_duration = MetricSink()
    router_duration = MetricSink()
    router_errors = MetricSink()
    monkeypatch.setattr(metrics, "_REQUEST_COUNT", request_count)
    monkeypatch.setattr(metrics, "_REQUEST_DURATION", request_duration)
    monkeypatch.setattr(metrics, "_ROUTER_DURATION", router_duration)
    monkeypatch.setattr(metrics, "_ROUTER_ERRORS", router_errors)

    app = FastAPI()
    app.add_middleware(metrics.PrometheusRequestMetricsMiddleware)

    @app.get("/items/{item_id}")
    async def get_item(item_id: str) -> dict[str, str]:
        return {"item_id": item_id}

    app.routes[-1].owner = SimpleNamespace(prefix="/items")

    with TestClient(app) as client:
        assert client.get("/items/alpha").status_code == 200
        assert client.get("/items/beta").status_code == 200
        assert client.get("/missing/alpha").status_code == 404
        assert client.get("/missing/beta").status_code == 404

    expected_paths = [
        "/items/{item_id}",
        "/items/{item_id}",
        "unmatched",
        "unmatched",
    ]
    assert [labels["path"] for labels in request_count.label_sets] == expected_paths
    assert [labels["path"] for labels in request_duration.label_sets] == expected_paths
    assert [labels["path"] for labels in router_duration.label_sets] == expected_paths
    assert [labels["router"] for labels in router_duration.label_sets] == [
        "/items",
        "/items",
        "root",
        "root",
    ]


def test_metric_recorders_swallow_backend_errors() -> None:
    from app.core import metrics

    names = (
        "_HEALTH_CHECK_DURATION",
        "_HEALTH_CHECK_STATUS",
        "_REDIS_COMMAND_DURATION",
        "_REDIS_COMMAND_ERRORS",
        "_DB_OPERATION_DURATION",
        "_DB_OPERATION_ERRORS",
    )
    failing = {name: MagicMock() for name in names}
    for collector in failing.values():
        collector.labels.side_effect = RuntimeError("metric backend unavailable")
    with patch.multiple(metrics, **failing):
        metrics.record_health_probe("db", "error", -1.0)
        metrics.record_redis_command("GET", -1.0, success=False)
        metrics.record_db_operation("select", -1.0, success=False)

    failing["_HEALTH_CHECK_DURATION"].labels.assert_called_once_with(component="db")
    failing["_HEALTH_CHECK_STATUS"].labels.assert_called_once_with(
        component="db", status="error"
    )
    failing["_REDIS_COMMAND_DURATION"].labels.assert_called_once_with(command="GET")
    failing["_REDIS_COMMAND_ERRORS"].labels.assert_called_once_with(command="GET")
    failing["_DB_OPERATION_DURATION"].labels.assert_called_once_with(operation="select")
    failing["_DB_OPERATION_ERRORS"].labels.assert_called_once_with(operation="select")

    duration = MagicMock()
    errors = MagicMock()
    with (
        patch.object(metrics, "_DB_OPERATION_DURATION", duration),
        patch.object(metrics, "_DB_OPERATION_ERRORS", errors),
    ):
        metrics.record_db_operation("insert", 0.1, success=False)
    duration.labels.assert_called_once_with(operation="insert")
    duration.labels.return_value.observe.assert_called_once_with(0.1)
    errors.labels.assert_called_once_with(operation="insert")
    errors.labels.return_value.inc.assert_called_once()


@pytest.mark.asyncio
async def test_record_cache_metrics_covers_nonredis_success_and_failure() -> None:
    from app.core import metrics
    from app.deps import cache as cache_module

    entries = MagicMock()
    memory = MagicMock()
    health = MagicMock()
    with (
        patch.object(metrics, "_CACHE_ENTRIES", entries),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", memory),
        patch.object(metrics, "_REDIS_HEALTH", health),
        patch.object(cache_module, "get_cache", return_value=object()),
    ):
        await metrics._record_cache_metrics()
    entries.set.assert_called_with(0)
    memory.set.assert_called_with(0)
    health.set.assert_called_with(0)

    redis_type = type("RedisCache", (), {})
    backend = redis_type()
    client = AsyncMock()
    client.ping.return_value = True
    client.info.return_value = {"used_memory": 12}
    client.dbsize.return_value = 4
    backend._get_client = AsyncMock(return_value=client)
    with (
        patch.object(cache_module, "RedisCache", redis_type),
        patch.object(cache_module, "get_cache", return_value=backend),
        patch.object(metrics, "_CACHE_ENTRIES", entries),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", memory),
        patch.object(metrics, "_REDIS_HEALTH", health),
    ):
        await metrics._record_cache_metrics()

    entries_only = MagicMock()
    with (
        patch.object(cache_module, "RedisCache", redis_type),
        patch.object(cache_module, "get_cache", return_value=backend),
        patch.object(metrics, "_CACHE_ENTRIES", entries_only),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", None),
        patch.object(metrics, "_REDIS_HEALTH", None),
    ):
        await metrics._record_cache_metrics()
    entries.set.assert_called_with(4.0)
    memory.set.assert_called_with(12.0)
    health.set.assert_called_with(1)
    entries_only.set.assert_called_once_with(4.0)

    client.ping.side_effect = RuntimeError("redis down")
    with (
        patch.object(cache_module, "RedisCache", redis_type),
        patch.object(cache_module, "get_cache", return_value=backend),
        patch.object(metrics, "_CACHE_ENTRIES", entries),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", memory),
        patch.object(metrics, "_REDIS_HEALTH", health),
        patch.object(metrics, "record_redis_command") as record_command,
    ):
        await metrics._record_cache_metrics()
    health.set.assert_called_with(0)
    record_command.assert_called_once_with("ping", 0.0, success=False)


@pytest.mark.asyncio
async def test_record_cache_metrics_returns_when_all_metrics_disabled() -> None:
    from app.core import metrics
    from app.deps import cache as cache_module

    with (
        patch.object(metrics, "_CACHE_ENTRIES", None),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", None),
        patch.object(metrics, "_REDIS_HEALTH", None),
        patch.object(cache_module, "get_cache") as get_cache,
    ):
        assert await metrics._record_cache_metrics() is None
    get_cache.assert_not_called()


def test_record_pool_metrics_handles_complete_partial_and_broken_pools() -> None:
    from app.core import metrics

    pool = SimpleNamespace(
        size=lambda: 5,
        checkedout=lambda: 2,
        overflow=lambda: 1,
        checkedin=lambda: 3,
    )
    engine = SimpleNamespace(sync_engine=SimpleNamespace(pool=pool))
    size = MagicMock()
    checkedout = MagicMock()
    overflow = MagicMock()
    checkedin = MagicMock()
    with (
        patch.object(metrics, "engine", engine),
        patch.object(metrics, "_DB_POOL_SIZE", size),
        patch.object(metrics, "_DB_POOL_CHECKEDOUT", checkedout),
        patch.object(metrics, "_DB_POOL_OVERFLOW", overflow),
        patch.object(metrics, "_DB_POOL_CHECKEDIN", checkedin),
    ):
        metrics._record_pool_metrics()
    size.set.assert_called_once_with(5.0)
    checkedout.set.assert_called_once_with(2.0)
    overflow.set.assert_called_once_with(1.0)
    checkedin.set.assert_called_once_with(3.0)

    size.reset_mock()
    with (
        patch.object(
            metrics,
            "engine",
            SimpleNamespace(
                sync_engine=SimpleNamespace(pool=SimpleNamespace(size=lambda: 1))
            ),
        ),
        patch.object(metrics, "_DB_POOL_SIZE", size),
    ):
        metrics._record_pool_metrics()
    size.set.assert_called_once_with(1.0)

    broken_pool = SimpleNamespace(size=MagicMock(side_effect=RuntimeError("pool")))
    with (
        patch.object(
            metrics,
            "engine",
            SimpleNamespace(sync_engine=SimpleNamespace(pool=broken_pool)),
        ),
        patch.object(metrics.logger, "debug") as log_debug,
    ):
        metrics._record_pool_metrics()
    broken_pool.size.assert_called_once_with()
    log_debug.assert_called_once_with("Failed to collect pool metrics", exc_info=True)


@pytest.mark.asyncio
async def test_record_db_metrics_records_success_and_failure() -> None:
    from app.core import metrics

    class Connection:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def execute(self, _statement):
            return None

    connection = Connection()
    connection.execute = AsyncMock()
    health = MagicMock()
    with (
        patch.object(metrics, "_DB_HEALTH", health),
        patch.object(metrics, "_DB_OPERATION_DURATION", MagicMock()),
        patch.object(metrics, "_record_pool_metrics") as record_pool,
        patch.object(metrics, "engine", SimpleNamespace(connect=lambda: connection)),
        patch.object(metrics, "record_db_operation") as record_operation,
    ):
        await metrics._record_db_metrics()
    record_pool.assert_called_once_with()
    connection.execute.assert_awaited_once()
    assert str(connection.execute.await_args.args[0]) == "SELECT 1"
    health.set.assert_called_once_with(1)
    record_operation.assert_called_once()
    assert record_operation.call_args.args[0] == "healthcheck"
    assert record_operation.call_args.kwargs["success"] is True

    failing_connection = Connection()
    failing_connection.execute = AsyncMock(side_effect=RuntimeError("database down"))
    health = MagicMock()
    with (
        patch.object(metrics, "_DB_HEALTH", health),
        patch.object(metrics, "_DB_OPERATION_DURATION", MagicMock()),
        patch.object(metrics, "_record_pool_metrics") as record_pool,
        patch.object(
            metrics, "engine", SimpleNamespace(connect=lambda: failing_connection)
        ),
        patch.object(metrics, "record_db_operation") as record_operation,
    ):
        await metrics._record_db_metrics()
    record_pool.assert_called_once_with()
    failing_connection.execute.assert_awaited_once()
    assert str(failing_connection.execute.await_args.args[0]) == "SELECT 1"
    health.set.assert_called_once_with(0)
    record_operation.assert_called_once()
    assert record_operation.call_args.args[0] == "healthcheck"
    assert record_operation.call_args.kwargs["success"] is False


def test_load_gputil_handles_missing_loader_and_loaded_module() -> None:
    from app.core import metrics

    with patch.object(metrics.importlib.util, "find_spec", return_value=None):
        assert metrics._load_gputil() is None

    with (
        patch.object(
            metrics.importlib.util,
            "find_spec",
            return_value=SimpleNamespace(name="GPUtil", loader=None),
        ),
        patch.object(
            metrics.importlib.util,
            "module_from_spec",
            return_value=SimpleNamespace(),
        ),
    ):
        assert metrics._load_gputil() is None

    module = SimpleNamespace()
    loader = MagicMock()
    spec = SimpleNamespace(loader=loader)
    with (
        patch.object(metrics.importlib.util, "find_spec", return_value=spec),
        patch.object(metrics.importlib.util, "module_from_spec", return_value=module),
    ):
        assert metrics._load_gputil() is module
    loader.exec_module.assert_called_once_with(module)


def test_record_system_metrics_covers_cpu_gpu_and_missing_gpu() -> None:
    from app.core import metrics

    cpu = MagicMock()
    gpu = MagicMock()
    gpu.getGPUs.return_value = [SimpleNamespace(id=1, name="gpu", load=0.5)]
    with (
        patch.object(metrics, "_CPU_LOAD", cpu),
        patch.object(metrics, "_GPU_LOAD", gpu),
        patch.object(metrics, "psutil") as psutil,
        patch.object(metrics, "_load_gputil", return_value=gpu),
    ):
        psutil.cpu_percent.return_value = 10.0
        metrics._record_system_metrics()
    cpu.set.assert_called_once_with(10.0)
    gpu.labels.assert_called_once_with(index="1", name="gpu")
    gpu.labels.return_value.set.assert_called_once_with(50.0)
    gpu.clear.assert_called_once_with()

    with (
        patch.object(metrics, "_CPU_LOAD", None),
        patch.object(metrics, "_GPU_LOAD", gpu),
        patch.object(metrics, "_load_gputil", return_value=None),
    ):
        metrics._record_system_metrics()
    assert gpu.clear.call_count == 2


@pytest.mark.asyncio
async def test_refresh_runtime_metrics_orchestrates_all_sources() -> None:
    from app.core import metrics

    with (
        patch.object(metrics, "_record_cache_metrics", new_callable=AsyncMock) as cache,
        patch.object(metrics, "_record_db_metrics", new_callable=AsyncMock) as database,
        patch.object(metrics, "_record_system_metrics") as record_system,
    ):
        await metrics.refresh_runtime_metrics()
    cache.assert_awaited_once_with()
    database.assert_awaited_once_with()
    record_system.assert_called_once_with()


@pytest.mark.asyncio
async def test_metrics_endpoint_security_and_success_paths(monkeypatch) -> None:
    from app.core import metrics
    from app.core.config import settings

    monkeypatch.setattr(settings, "enable_metrics_endpoint", False)
    response = await metrics.metrics_endpoint(_request())
    assert response.status_code == 404

    monkeypatch.setattr(settings, "enable_metrics_endpoint", True)
    monkeypatch.setattr(settings, "metrics_basic_auth_username", "")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "")
    monkeypatch.setattr(settings, "metrics_allowlist", "10.0.0.0/8")
    with patch.object(metrics, "_ensure_notification_queue_metrics_registry"):
        response = await metrics.metrics_endpoint(_request())
    assert response.status_code == 503

    monkeypatch.setattr(settings, "metrics_basic_auth_username", "user")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "pass")
    monkeypatch.setattr(settings, "metrics_allowlist", "")
    with patch.object(metrics, "_ensure_notification_queue_metrics_registry"):
        response = await metrics.metrics_endpoint(_request())
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == 'Basic realm="Metrics"'

    valid = base64.b64encode(b"user:pass").decode()
    monkeypatch.setattr(settings, "metrics_allowlist", "10.0.0.0/8")
    with patch.object(metrics, "_ensure_notification_queue_metrics_registry"):
        response = await metrics.metrics_endpoint(
            _request(headers={"Authorization": f"Basic {valid}"})
        )
    assert response.status_code == 403

    monkeypatch.setattr(settings, "metrics_allowlist", "")
    with (
        patch.object(metrics, "_ensure_notification_queue_metrics_registry") as ensure,
        patch.object(
            metrics, "refresh_runtime_metrics", new_callable=AsyncMock
        ) as refresh,
        patch.object(metrics, "generate_latest", return_value=b"metrics") as generate,
    ):
        response = await metrics.metrics_endpoint(
            _request(headers={"Authorization": f"Basic {valid}"})
        )
    assert response.status_code == 200
    assert response.body == b"metrics"
    assert response.headers["cache-control"] == "no-store"
    ensure.assert_called_once_with()
    refresh.assert_awaited_once_with()
    generate.assert_called_once_with(metrics.REGISTRY)

    with (
        patch.object(metrics, "_ensure_notification_queue_metrics_registry"),
        patch.object(metrics, "REGISTRY", None),
    ):
        with pytest.raises(RuntimeError, match="prometheus-client"):
            await metrics.metrics_endpoint(
                _request(headers={"Authorization": f"Basic {valid}"})
            )


def test_configure_metrics_short_circuits_invalid_and_identical_credentials(
    monkeypatch,
) -> None:
    from app.core import metrics
    from app.core.config import settings

    app = FastAPI()
    app.state._metrics_configured = True
    metrics.configure_metrics(app)

    app.state._metrics_configured = False
    monkeypatch.setattr(settings, "enable_metrics_endpoint", True)
    monkeypatch.setattr(settings, "metrics_basic_auth_username", "same-strong-value")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "same-strong-value")
    monkeypatch.setattr(settings, "metrics_allowlist", "")
    metrics.configure_metrics(app)
    assert getattr(app.state, "_metrics_configured", False) is False

    monkeypatch.setattr(settings, "enable_metrics_endpoint", False)
    metrics.configure_metrics(app)
    assert app.state._metrics_configured is True


def test_metrics_branch_matrix_for_optional_guards(monkeypatch) -> None:
    from app.core import metrics
    from app.core.config import settings

    with patch.object(
        type(settings),
        "metrics_allowlist_entries",
        new=property(lambda _: ["", "127.0.0.1"]),
    ):
        assert list(metrics._iter_allowlist()) == ["127.0.0.1"]

    with (
        patch.object(metrics, "ip_network", side_effect=ValueError),
        patch.object(
            metrics, "ip_address", return_value=SimpleNamespace(is_loopback=True)
        ),
    ):
        assert metrics._is_loopback_value("loopback-with-scope") is True

    route = SimpleNamespace(
        router=SimpleNamespace(prefix=None), owner=SimpleNamespace(prefix="/owner")
    )
    request = _request()
    request.scope["route"] = route
    assert metrics._resolve_router_label(request) == "/owner"

    duration_only = MagicMock()
    with (
        patch.object(metrics, "_HEALTH_CHECK_DURATION", duration_only),
        patch.object(metrics, "_HEALTH_CHECK_STATUS", None),
    ):
        metrics.record_health_probe("db", "ok", 0.1)
    duration_only.labels.assert_called_once_with(component="db")
    duration_only.labels.return_value.observe.assert_called_once_with(0.1)

    status_only = MagicMock()
    with (
        patch.object(metrics, "_HEALTH_CHECK_DURATION", None),
        patch.object(metrics, "_HEALTH_CHECK_STATUS", status_only),
    ):
        metrics.record_health_probe("db", "ok", 0.1)
    status_only.labels.assert_called_once_with(component="db", status="ok")
    status_only.labels.return_value.inc.assert_called_once_with()

    redis_errors = MagicMock()
    with (
        patch.object(metrics, "_REDIS_COMMAND_DURATION", None),
        patch.object(metrics, "_REDIS_COMMAND_ERRORS", redis_errors),
    ):
        metrics.record_redis_command("GET", 0.1, success=False)
    redis_errors.labels.assert_called_once_with(command="GET")
    redis_errors.labels.return_value.inc.assert_called_once_with()

    db_errors = MagicMock()
    with (
        patch.object(metrics, "_DB_OPERATION_DURATION", None),
        patch.object(metrics, "_DB_OPERATION_ERRORS", db_errors),
    ):
        metrics.record_db_operation("select", 0.1, success=False)
    db_errors.labels.assert_called_once_with(operation="select")
    db_errors.labels.return_value.inc.assert_called_once_with()

    with (
        patch.object(
            metrics,
            "engine",
            SimpleNamespace(sync_engine=SimpleNamespace(pool=object())),
        ),
        patch.object(metrics.logger, "debug") as log_debug,
    ):
        metrics._record_pool_metrics()
    log_debug.assert_not_called()


@pytest.mark.asyncio
async def test_cache_and_pool_optional_metric_combinations() -> None:
    from app.core import metrics
    from app.deps import cache as cache_module

    redis_type = type("RedisCache", (), {})
    backend = redis_type()
    client = AsyncMock()
    client.ping.return_value = True
    client.info.return_value = {"used_memory": "not-a-number"}
    client.dbsize.return_value = 3
    backend._get_client = AsyncMock(return_value=client)
    invalid_memory = MagicMock()
    with (
        patch.object(cache_module, "RedisCache", redis_type),
        patch.object(cache_module, "get_cache", return_value=backend),
        patch.object(metrics, "_CACHE_ENTRIES", None),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", invalid_memory),
        patch.object(metrics, "_REDIS_HEALTH", None),
    ):
        await metrics._record_cache_metrics()
    client.ping.assert_awaited_once_with()
    client.info.assert_awaited_once_with(section="memory")
    client.dbsize.assert_awaited_once_with()
    invalid_memory.set.assert_not_called()

    memory = MagicMock()
    with (
        patch.object(cache_module, "get_cache", return_value=object()),
        patch.object(metrics, "_CACHE_ENTRIES", None),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", memory),
        patch.object(metrics, "_REDIS_HEALTH", None),
    ):
        await metrics._record_cache_metrics()
        memory.set.assert_called_once_with(0)

    health = MagicMock()
    entries = MagicMock()
    with (
        patch.object(cache_module, "get_cache", return_value=object()),
        patch.object(metrics, "_CACHE_ENTRIES", entries),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", None),
        patch.object(metrics, "_REDIS_HEALTH", health),
    ):
        await metrics._record_cache_metrics()
    entries.set.assert_called_once_with(0)
    health.set.assert_called_once_with(0)

    pool = SimpleNamespace(
        size=lambda: 1,
        checkedout=lambda: 2,
        overflow=lambda: 3,
        checkedin=lambda: 4,
    )
    checkedout = MagicMock()
    checkedin = MagicMock()
    with (
        patch.object(
            metrics,
            "engine",
            SimpleNamespace(sync_engine=SimpleNamespace(pool=pool)),
        ),
        patch.object(metrics, "_DB_POOL_SIZE", None),
        patch.object(metrics, "_DB_POOL_CHECKEDOUT", checkedout),
        patch.object(metrics, "_DB_POOL_OVERFLOW", None),
        patch.object(metrics, "_DB_POOL_CHECKEDIN", checkedin),
    ):
        metrics._record_pool_metrics()
    checkedout.set.assert_called_once_with(2.0)
    checkedin.set.assert_called_once_with(4.0)

    size = MagicMock()
    overflow = MagicMock()
    with (
        patch.object(
            metrics,
            "engine",
            SimpleNamespace(sync_engine=SimpleNamespace(pool=pool)),
        ),
        patch.object(metrics, "_DB_POOL_SIZE", size),
        patch.object(metrics, "_DB_POOL_CHECKEDOUT", None),
        patch.object(metrics, "_DB_POOL_OVERFLOW", overflow),
        patch.object(metrics, "_DB_POOL_CHECKEDIN", None),
    ):
        metrics._record_pool_metrics()
    size.set.assert_called_once_with(1.0)
    overflow.set.assert_called_once_with(3.0)


@pytest.mark.asyncio
async def test_db_system_and_registry_guard_branches(monkeypatch) -> None:
    from app.core import metrics, observability
    from app.core.config import settings
    from app.services import notification_queue

    with (
        patch.object(metrics, "_DB_HEALTH", None),
        patch.object(metrics, "_DB_OPERATION_DURATION", None),
        patch.object(metrics, "_record_pool_metrics") as record_pool,
        patch.object(metrics, "engine") as engine,
    ):
        await metrics._record_db_metrics()
    record_pool.assert_not_called()
    engine.connect.assert_not_called()

    connection = MagicMock()
    connection.__aenter__.return_value.execute = AsyncMock()
    engine = SimpleNamespace(connect=MagicMock(return_value=connection))
    with (
        patch.object(metrics, "_DB_HEALTH", None),
        patch.object(metrics, "_DB_OPERATION_DURATION", MagicMock()),
        patch.object(metrics, "_record_pool_metrics") as record_pool,
        patch.object(metrics, "engine", engine),
        patch.object(metrics, "record_db_operation") as record_operation,
    ):
        await metrics._record_db_metrics()
    record_pool.assert_called_once_with()
    connection.__aenter__.return_value.execute.assert_awaited_once()
    record_operation.assert_called_once()
    assert record_operation.call_args.kwargs["success"] is True

    cpu = MagicMock()
    with (
        patch.object(metrics, "_CPU_LOAD", cpu),
        patch.object(metrics, "_GPU_LOAD", None),
        patch.object(metrics, "psutil") as psutil,
    ):
        psutil.cpu_percent.return_value = 1.0
        metrics._record_system_metrics()
    psutil.cpu_percent.assert_called_once_with(interval=None)
    cpu.set.assert_called_once_with(1.0)

    with (
        patch.object(metrics, "REGISTRY", None),
        patch.object(observability, "get_notification_queue_metrics") as get_metrics,
    ):
        metrics._ensure_notification_queue_metrics_registry()
    get_metrics.assert_not_called()

    same_registry = object()
    with (
        patch.object(metrics, "REGISTRY", same_registry),
        patch.object(
            observability,
            "get_notification_queue_metrics",
            return_value=SimpleNamespace(registry=same_registry),
        ) as get_metrics,
        patch.object(
            observability,
            "reinitialize_notification_queue_metrics",
        ) as reinitialize,
    ):
        metrics._ensure_notification_queue_metrics_registry()
    get_metrics.assert_called_once_with()
    reinitialize.assert_not_called()

    with (
        patch.object(metrics, "REGISTRY", object()),
        patch.object(
            observability,
            "get_notification_queue_metrics",
            side_effect=RuntimeError("metrics not initialized"),
        ) as get_metrics,
        patch.object(observability, "reinitialize_notification_queue_metrics") as reset,
    ):
        metrics._ensure_notification_queue_metrics_registry()
    get_metrics.assert_called_once_with()
    reset.assert_not_called()

    fresh = object()
    foreign = object()
    registry = object()
    with (
        patch.object(
            observability,
            "get_notification_queue_metrics",
            return_value=SimpleNamespace(registry=foreign),
        ),
        patch.object(
            observability,
            "reinitialize_notification_queue_metrics",
            return_value=fresh,
        ) as reset,
        patch.object(metrics, "REGISTRY", registry),
        patch.object(notification_queue, "_queue_metrics", None),
    ):
        metrics._ensure_notification_queue_metrics_registry()
        assert notification_queue._queue_metrics is fresh
    reset.assert_called_once_with(registry=registry)

    app = FastAPI()
    monkeypatch.setattr(settings, "enable_metrics_endpoint", True)
    monkeypatch.setattr(settings, "metrics_basic_auth_username", "")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "")
    monkeypatch.setattr(settings, "metrics_allowlist", "10.0.0.0/8")
    with pytest.raises(RuntimeError, match="requires credentials"):
        metrics.configure_metrics(app)


def test_configure_metrics_credential_and_otel_branches(monkeypatch) -> None:
    from opentelemetry.sdk import metrics as otel_sdk_metrics
    from opentelemetry.sdk import resources as otel_resources

    from app.core import metrics, observability
    from app.core.config import settings

    monkeypatch.setattr(settings, "enable_metrics_endpoint", True)
    monkeypatch.setattr(settings, "metrics_allowlist", "")
    monkeypatch.setattr(settings, "metrics_basic_auth_username", "operator")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "operator")
    app = FastAPI()
    metrics.configure_metrics(app)
    assert getattr(app.state, "_metrics_configured", False) is False

    monkeypatch.setattr(settings, "metrics_basic_auth_password", "password")
    app = FastAPI()
    metrics.configure_metrics(app)
    assert getattr(app.state, "_metrics_configured", False) is False

    monkeypatch.setattr(settings, "metrics_basic_auth_username", "operator")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "different-secret")
    app = FastAPI()
    metrics.configure_metrics(app)
    assert app.state._metrics_configured is True

    class _FakeMeterProvider:
        def __init__(self, **_kwargs: object) -> None:
            pass

    monkeypatch.setattr(settings, "metrics_basic_auth_username", "operator")
    monkeypatch.setattr(settings, "metrics_basic_auth_password", "different-secret")
    app = FastAPI()
    with (
        patch.dict(
            sys.modules,
            {
                "opentelemetry.exporter.prometheus": SimpleNamespace(
                    PrometheusMetricReader=MagicMock(return_value=MagicMock())
                )
            },
        ),
        patch.object(otel_sdk_metrics, "MeterProvider", _FakeMeterProvider),
        patch("opentelemetry.metrics.get_meter_provider", return_value=object()),
        patch.object(otel_resources.Resource, "create", return_value=MagicMock()),
        patch("opentelemetry.metrics.set_meter_provider") as set_provider,
    ):
        metrics.configure_metrics(app)
    set_provider.assert_called_once()
    assert app.state._metrics_configured is True

    app = FastAPI()
    with (
        patch.dict(
            sys.modules,
            {
                "opentelemetry.exporter.prometheus": SimpleNamespace(
                    PrometheusMetricReader=MagicMock(return_value=MagicMock())
                )
            },
        ),
        patch("opentelemetry.metrics.get_meter_provider", return_value=object()),
        patch.object(
            otel_resources.Resource, "create", side_effect=RuntimeError("otel")
        ),
    ):
        metrics.configure_metrics(app)
    assert app.state._metrics_configured is True

    app = FastAPI()
    with patch.object(observability, "get_notification_queue_metrics", None):
        metrics.configure_metrics(app)
    assert app.state._metrics_configured is True

    app = FastAPI()
    with patch.object(
        observability,
        "get_notification_queue_metrics",
        side_effect=RuntimeError("not ready"),
    ):
        metrics.configure_metrics(app)
    assert app.state._metrics_configured is True


@pytest.mark.asyncio
@pytest.mark.parametrize("tiered", [False, True], ids=["direct", "tiered"])
@pytest.mark.parametrize("available", [False, True], ids=["down", "healthy"])
async def test_cache_metrics_probe_the_actual_redis_layer(tiered, available):
    from app.core import metrics
    from app.deps import cache as cache_module

    redis_backend = cache_module.RedisCache(
        url="redis://redis.invalid:6379/0",
        default_ttl=60,
    )
    backend = (
        cache_module.TieredCache(
            cache_module.MemoryCache(default_ttl=60),
            redis_backend,
        )
        if tiered
        else redis_backend
    )
    client = AsyncMock()
    client.ping.return_value = True
    client.info.return_value = {"used_memory": 12}
    client.dbsize.return_value = 4
    if not available:
        client.ping.side_effect = OSError("synthetic Redis outage")

    entries = MagicMock()
    memory = MagicMock()
    health = MagicMock()
    with (
        patch.object(cache_module, "get_cache", return_value=backend),
        patch.object(
            redis_backend,
            "_get_client",
            new=AsyncMock(return_value=client),
        ) as get_client,
        patch.object(metrics, "_CACHE_ENTRIES", entries),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", memory),
        patch.object(metrics, "_REDIS_HEALTH", health),
        patch.object(metrics, "record_redis_command") as record_command,
    ):
        await metrics._record_cache_metrics()

    get_client.assert_awaited_once_with()
    client.ping.assert_awaited_once_with()
    health.set.assert_called_once_with(1 if available else 0)
    if available:
        client.info.assert_awaited_once_with(section="memory")
        client.dbsize.assert_awaited_once_with()
        entries.set.assert_called_once_with(4.0)
        memory.set.assert_called_once_with(12.0)
        record_command.assert_called_once()
        assert record_command.call_args.args[0] == "ping"
        assert record_command.call_args.kwargs == {"success": True}
    else:
        client.info.assert_not_awaited()
        client.dbsize.assert_not_awaited()
        entries.set.assert_not_called()
        memory.set.assert_not_called()
        record_command.assert_called_once_with("ping", 0.0, success=False)


def test_default_label_recorders_use_canonical_defaults() -> None:
    from app.core import metrics

    cache_misses = MagicMock()
    cache_hits = MagicMock()
    login_success = MagicMock()
    login_failure = MagicMock()
    active_users = MagicMock()
    with (
        patch.object(metrics, "_CACHE_MISSES", cache_misses),
        patch.object(metrics, "_CACHE_HITS", cache_hits),
        patch.object(metrics, "_LOGIN_SUCCESS", login_success),
        patch.object(metrics, "_LOGIN_FAILURE", login_failure),
        patch.object(metrics, "_ACTIVE_USERS", active_users),
    ):
        metrics.record_cache_miss()
        metrics.record_cache_hit()
        metrics.record_login_success()
        metrics.record_login_failure()
        metrics.set_active_users(9)

    cache_misses.labels.assert_called_once_with(backend="redis")
    cache_misses.labels.return_value.inc.assert_called_once_with()
    cache_hits.labels.assert_called_once_with(backend="redis")
    cache_hits.labels.return_value.inc.assert_called_once_with()
    login_success.labels.assert_called_once_with(method="password")
    login_failure.labels.assert_called_once_with(reason="invalid_credentials")
    active_users.labels.assert_called_once_with(period="daily")
    active_users.labels.return_value.set.assert_called_once_with(9.0)


@pytest.mark.parametrize(
    ("state", "expected"),
    [
        ("closed", 0.0),
        ("open", 1.0),
        ("half_open", 2.0),
        ("OPEN", -1.0),
        ("unknown", -1.0),
    ],
)
def test_record_circuit_breaker_state_maps_known_and_unknown_values(
    state: str, expected: float
) -> None:
    from app.core import metrics

    collector = MagicMock()
    with patch.object(metrics, "_CIRCUIT_BREAKER_STATE", collector):
        metrics.record_circuit_breaker_state("redis", state)

    collector.labels.assert_called_once_with(service="redis")
    collector.labels.return_value.set.assert_called_once_with(expected)


def test_metrics_authorization_validates_strict_base64_scheme_and_colons(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.core import metrics

    user_val = "metrics-user"
    pass_val = "part1:part2"
    monkeypatch.setattr(
        metrics,
        "settings",
        SimpleNamespace(
            metrics_basic_auth_username=f"  {user_val}  ",
            metrics_basic_auth_password=f"  {pass_val}  ",
        ),
    )

    valid = base64.b64encode(f"{user_val}:{pass_val}".encode()).decode("ascii")
    corrupted = f"{valid[:4]}!{valid[4:]}"
    bad_utf8 = base64.b64encode(b"\xff\xfe:part1:part2").decode("ascii")
    wrong_user = base64.b64encode(f"other:{pass_val}".encode()).decode("ascii")

    assert (
        metrics._is_authorized(
            _request(headers={"Authorization": f"Basic   {valid}  "})
        )
        is True
    )
    assert (
        metrics._is_authorized(
            _request(headers={"Authorization": f"Basic {corrupted}"})
        )
        is False
    )
    assert (
        metrics._is_authorized(_request(headers={"Authorization": f"Basic {bad_utf8}"}))
        is False
    )
    assert (
        metrics._is_authorized(
            _request(headers={"Authorization": f"Basic {wrong_user}"})
        )
        is False
    )
    assert (
        metrics._is_authorized(_request(headers={"Authorization": f"basic {valid}"}))
        is False
    )

    monkeypatch.setattr(
        metrics,
        "settings",
        SimpleNamespace(
            metrics_basic_auth_username="",
            metrics_basic_auth_password=pass_val,
        ),
    )
    assert (
        metrics._is_authorized(_request(headers={"Authorization": f"Basic {valid}"}))
        is False
    )


def test_command_and_probe_recorders_clamp_duration_and_gate_error_counters() -> None:
    from app.core import metrics

    redis_dur = MagicMock()
    redis_err = MagicMock()
    db_dur = MagicMock()
    db_err = MagicMock()
    health_dur = MagicMock()
    health_status = MagicMock()
    with (
        patch.object(metrics, "_REDIS_COMMAND_DURATION", redis_dur),
        patch.object(metrics, "_REDIS_COMMAND_ERRORS", redis_err),
        patch.object(metrics, "_DB_OPERATION_DURATION", db_dur),
        patch.object(metrics, "_DB_OPERATION_ERRORS", db_err),
        patch.object(metrics, "_HEALTH_CHECK_DURATION", health_dur),
        patch.object(metrics, "_HEALTH_CHECK_STATUS", health_status),
    ):
        metrics.record_redis_command("PING", 0.15, success=True)
        redis_dur.labels.assert_called_with(command="PING")
        redis_dur.labels.return_value.observe.assert_called_with(0.15)
        redis_err.labels.assert_not_called()

        metrics.record_redis_command("PING", -0.5, success=False)
        redis_dur.labels.return_value.observe.assert_called_with(0.0)
        redis_err.labels.assert_called_once_with(command="PING")
        redis_err.labels.return_value.inc.assert_called_once_with()

        metrics.record_db_operation("select", 0.25, success=True)
        db_dur.labels.assert_called_with(operation="select")
        db_dur.labels.return_value.observe.assert_called_with(0.25)
        db_err.labels.assert_not_called()

        metrics.record_db_operation("select", -0.25, success=False)
        db_dur.labels.return_value.observe.assert_called_with(0.0)
        db_err.labels.assert_called_once_with(operation="select")
        db_err.labels.return_value.inc.assert_called_once_with()

        metrics.record_health_probe("db", "ok", 0.35)
        health_dur.labels.return_value.observe.assert_called_with(0.35)
        health_status.labels.assert_called_with(component="db", status="ok")

        metrics.record_health_probe("db", "fail", -0.1)
        health_dur.labels.return_value.observe.assert_called_with(0.0)
        health_status.labels.assert_called_with(component="db", status="fail")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("pong", "ticks", "expected_elapsed", "expect_error"),
    [
        (True, [10.0, 10.25], 0.25, False),
        (False, [10.0, 10.25], 0.25, True),
        (True, [10.5, 10.0], 0.0, False),
    ],
)
async def test_record_cache_metrics_records_ping_elapsed_and_pong_status(
    pong: bool,
    ticks: list[float],
    expected_elapsed: float,
    expect_error: bool,
) -> None:
    from app.core import metrics
    from app.deps import cache as cache_module

    redis_backend = cache_module.RedisCache(
        url="redis://redis.invalid:6379/0",
        default_ttl=60,
    )
    client = AsyncMock()
    client.ping.return_value = pong
    client.info.return_value = {"used_memory": 12}
    client.dbsize.return_value = 4

    duration = MagicMock()
    errors = MagicMock()
    entries = MagicMock()
    memory = MagicMock()
    health = MagicMock()
    with (
        patch.object(cache_module, "get_cache", return_value=redis_backend),
        patch.object(redis_backend, "_get_client", new=AsyncMock(return_value=client)),
        patch.object(metrics, "_REDIS_COMMAND_DURATION", duration),
        patch.object(metrics, "_REDIS_COMMAND_ERRORS", errors),
        patch.object(metrics, "_CACHE_ENTRIES", entries),
        patch.object(metrics, "_CACHE_MEMORY_BYTES", memory),
        patch.object(metrics, "_REDIS_HEALTH", health),
        patch.object(metrics.time, "perf_counter", side_effect=ticks),
    ):
        await metrics._record_cache_metrics()

    duration.labels.assert_called_once_with(command="ping")
    duration.labels.return_value.observe.assert_called_once_with(
        pytest.approx(expected_elapsed)
    )
    health.set.assert_called_once_with(1)
    if expect_error:
        errors.labels.assert_called_once_with(command="ping")
        errors.labels.return_value.inc.assert_called_once_with()
    else:
        errors.labels.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("outcome", "ticks", "expected_elapsed", "expected_health", "expect_error"),
    [
        ("ok", [5.0, 5.25], 0.25, 1, False),
        ("ok", [5.5, 5.0], 0.0, 1, False),
        ("runtime", [5.0, 5.75], 0.75, 0, True),
        ("cancel", [5.0, 5.5], 0.5, 0, True),
    ],
)
async def test_record_db_metrics_records_duration_and_handles_cancellation(
    outcome: str,
    ticks: list[float],
    expected_elapsed: float,
    expected_health: int,
    expect_error: bool,
) -> None:
    import asyncio

    from app.core import metrics

    class _Conn:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def execute(self, _statement):
            if outcome == "runtime":
                raise RuntimeError("db down")
            if outcome == "cancel":
                raise asyncio.CancelledError()

    duration = MagicMock()
    errors = MagicMock()
    health = MagicMock()
    with (
        patch.object(metrics, "_DB_HEALTH", health),
        patch.object(metrics, "_DB_OPERATION_DURATION", duration),
        patch.object(metrics, "_DB_OPERATION_ERRORS", errors),
        patch.object(metrics, "_record_pool_metrics"),
        patch.object(metrics, "engine", SimpleNamespace(connect=lambda: _Conn())),
        patch.object(metrics.time, "perf_counter", side_effect=ticks),
    ):
        if outcome == "cancel":
            with pytest.raises(asyncio.CancelledError):
                await metrics._record_db_metrics()
        else:
            await metrics._record_db_metrics()

    duration.labels.assert_called_once_with(operation="healthcheck")
    duration.labels.return_value.observe.assert_called_once_with(
        pytest.approx(expected_elapsed)
    )
    health.set.assert_called_once_with(expected_health)
    if expect_error:
        errors.labels.assert_called_once_with(operation="healthcheck")
        errors.labels.return_value.inc.assert_called_once_with()
    else:
        errors.labels.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("status_code", [503, 404])
async def test_request_metrics_middleware_forwards_receive_and_router_labels(
    status_code: int,
) -> None:
    from app.core import metrics

    received = []

    async def _receive():
        return {"type": "http.request", "body": b"ping", "more_body": False}

    async def _send(_message):
        return None

    async def _app(_scope, call_receive, call_send):
        received.append(await call_receive())
        await call_send(
            {"type": "http.response.start", "status": status_code, "headers": []}
        )
        await call_send(
            {"type": "http.response.body", "body": b"done", "more_body": False}
        )

    scope = {
        "type": "http",
        "method": "post",
        "path": "/api/v1/items/42",
        "root_path": "",
        "headers": [],
        "route": SimpleNamespace(
            path="/items/{id}",
            router=SimpleNamespace(prefix="/api/v1/items"),
        ),
    }

    request_count = MagicMock()
    request_duration = MagicMock()
    router_duration = MagicMock()
    router_errors = MagicMock()
    with (
        patch.object(metrics, "_REQUEST_COUNT", request_count),
        patch.object(metrics, "_REQUEST_DURATION", request_duration),
        patch.object(metrics, "_ROUTER_DURATION", router_duration),
        patch.object(metrics, "_ROUTER_ERRORS", router_errors),
        patch.object(metrics.time, "perf_counter", side_effect=[1.0, 1.3]),
    ):
        await metrics.PrometheusRequestMetricsMiddleware(_app)(scope, _receive, _send)

    assert received == [{"type": "http.request", "body": b"ping", "more_body": False}]
    request_count.labels.assert_called_once_with(
        method="POST", path="/items/{id}", status=str(status_code)
    )
    request_duration.labels.assert_called_once_with(method="POST", path="/items/{id}")
    router_duration.labels.assert_called_once_with(
        router="/api/v1/items", method="POST", path="/items/{id}"
    )
    if status_code >= 500:
        router_errors.labels.assert_called_once_with(
            router="/api/v1/items",
            method="POST",
            path="/items/{id}",
            status=str(status_code),
        )
        router_errors.labels.return_value.inc.assert_called_once_with()
    else:
        router_errors.labels.assert_not_called()


def test_configure_metrics_wires_real_otel_provider_handles_missing_exporter_and_idempotency(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from opentelemetry.sdk.metrics import MeterProvider
    from opentelemetry.sdk.metrics.export import MetricReader

    from app.core import metrics
    from app.core.config import settings

    class _RecordingReader(MetricReader):
        def __init__(self) -> None:
            super().__init__()
            self.flushed = False
            self.resource_names: list[object] = []

        def _receive_metrics(self, metrics_data, timeout_millis=10_000, **_kwargs):
            for rm in metrics_data.resource_metrics:
                self.resource_names.append(rm.resource.attributes.get("service.name"))

        def force_flush(self, timeout_millis=10_000) -> bool:
            self.flushed = True
            return True

        def shutdown(self, timeout_millis=30_000, **_kwargs) -> None:
            return None

    monkeypatch.setattr(settings, "enable_metrics_endpoint", True)
    monkeypatch.setattr(settings, "metrics_allowlist", "")
    monkeypatch.setattr(settings, "metrics_basic_auth_username", "admin")
    monkeypatch.setattr(
        settings, "metrics_basic_auth_password", "distinct-strong-value"
    )
    rejected_app = FastAPI()
    metrics.configure_metrics(rejected_app)
    assert not any(
        m.cls is metrics.PrometheusRequestMetricsMiddleware
        for m in rejected_app.user_middleware
    )
    assert not any(
        getattr(route, "path", None) == "/metrics" for route in rejected_app.routes
    )

    monkeypatch.setattr(settings, "metrics_basic_auth_username", "metrics-operator")
    reader = _RecordingReader()
    captured: list[object] = []
    app = FastAPI()
    with (
        patch.dict(
            sys.modules,
            {
                "opentelemetry.exporter.prometheus": SimpleNamespace(
                    PrometheusMetricReader=lambda: reader
                )
            },
        ),
        patch("opentelemetry.metrics.get_meter_provider", return_value=object()),
        patch(
            "opentelemetry.metrics.set_meter_provider",
            side_effect=captured.append,
        ),
    ):
        metrics.configure_metrics(app)
        metrics.configure_metrics(app)

    assert len(captured) == 1
    provider = captured[0]
    assert isinstance(provider, MeterProvider)
    provider.get_meter("probe").create_counter("probe_total").add(1)
    reader.collect()
    assert reader.resource_names == ["university-backend"]
    assert provider.force_flush() is True
    assert reader.flushed is True
    assert sum(1 for r in app.routes if getattr(r, "path", None) == "/metrics") == 1
    assert (
        sum(
            1
            for m in app.user_middleware
            if m.cls is metrics.PrometheusRequestMetricsMiddleware
        )
        == 1
    )

    existing_provider = MeterProvider()
    already_app = FastAPI()
    with (
        patch.dict(
            sys.modules,
            {
                "opentelemetry.exporter.prometheus": SimpleNamespace(
                    PrometheusMetricReader=lambda: reader
                )
            },
        ),
        patch(
            "opentelemetry.metrics.get_meter_provider", return_value=existing_provider
        ),
        patch("opentelemetry.metrics.set_meter_provider") as set_provider,
    ):
        metrics.configure_metrics(already_app)
    set_provider.assert_not_called()

    no_exporter_app = FastAPI()
    with patch.dict(sys.modules, {"opentelemetry.exporter.prometheus": None}):
        metrics.configure_metrics(no_exporter_app)
    assert any(
        m.cls is metrics.PrometheusRequestMetricsMiddleware
        for m in no_exporter_app.user_middleware
    )
    assert any(
        getattr(route, "path", None) == "/metrics" for route in no_exporter_app.routes
    )
