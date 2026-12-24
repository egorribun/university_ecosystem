"""Settings, worker monitoring and metric definitions of the observability module."""

from __future__ import annotations

import logging
import socket
from dataclasses import fields
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from prometheus_client import CollectorRegistry
from prometheus_client.metrics import MetricWrapperBase

from app.core import observability
from app.core.config import settings


def test_configure_logging_resolves_level_and_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[int, bool]] = []

    def record_configure(*, level: int, json_output: bool) -> None:
        calls.append((level, json_output))

    monkeypatch.setattr(
        observability, "_configure_structured_logging", record_configure
    )
    monkeypatch.setattr(settings, "environment", "testing")
    monkeypatch.setattr(settings, "log_level", "warning")
    observability._configure_logging()

    monkeypatch.setattr(settings, "log_level", "NONEXISTENT_LEVEL")
    observability._configure_logging()

    assert calls == [
        (logging.WARNING, False),
        (logging.INFO, False),
    ]


@pytest.mark.parametrize(
    ("environment", "expected_json"),
    [
        ("development", False),
        ("local", False),
        ("testing", False),
        ("production", True),
    ],
)
def test_configure_logging_selects_output_format_by_environment(
    monkeypatch: pytest.MonkeyPatch,
    environment: str,
    expected_json: bool,
) -> None:
    calls: list[tuple[int, bool]] = []

    def record_configure(*, level: int, json_output: bool) -> None:
        calls.append((level, json_output))

    monkeypatch.setattr(
        observability, "_configure_structured_logging", record_configure
    )
    monkeypatch.setattr(settings, "log_level", "ERROR")
    monkeypatch.setattr(settings, "environment", environment)
    observability._configure_logging()

    assert calls == [(logging.ERROR, expected_json)]


def test_resolve_headers_preserves_equals_in_values() -> None:
    assert observability._resolve_headers("x-meta=part1=part2,x-pad=val==") == {
        "x-meta": "part1=part2",
        "x-pad": "val==",
    }


@pytest.mark.parametrize(
    "missing_attr",
    ["sentry_init", "LoggingIntegration", "FastApiIntegration"],
)
def test_configure_sentry_skips_when_dependency_missing(
    monkeypatch: pytest.MonkeyPatch,
    missing_attr: str,
) -> None:
    init_calls: list[dict[str, object]] = []

    def record_init(**kwargs: object) -> None:
        init_calls.append(kwargs)

    monkeypatch.setattr(settings, "sentry_dsn", "https://sentry.invalid/1")
    monkeypatch.setattr(observability, "sentry_init", record_init)
    monkeypatch.setattr(observability, "LoggingIntegration", object)
    monkeypatch.setattr(observability, "FastApiIntegration", object)
    monkeypatch.setattr(observability, missing_attr, None)

    observability._configure_sentry(None)

    assert init_calls == []


def test_configure_sentry_names_environment_and_release(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    init_calls: list[dict[str, object]] = []
    processors: list[object] = []
    processor = object()
    monkeypatch.setattr(
        observability, "sentry_init", lambda **kwargs: init_calls.append(kwargs)
    )
    monkeypatch.setattr(observability, "SentrySpanProcessor", lambda: processor)
    monkeypatch.setattr(settings, "sentry_dsn", "https://sentry.invalid/project")
    monkeypatch.setattr(settings, "sentry_environment", "staging")
    monkeypatch.setattr(settings, "environment", "production")
    monkeypatch.setattr(settings, "sentry_traces_sample_rate", 0.2)
    monkeypatch.setattr(settings, "sentry_profiles_sample_rate", 0.4)
    monkeypatch.setattr(settings, "service_version", " 2.3.4 ")

    observability._configure_sentry(
        SimpleNamespace(add_span_processor=processors.append)
    )
    monkeypatch.setattr(settings, "sentry_environment", "")
    monkeypatch.setattr(settings, "service_version", None)
    observability._configure_sentry(None)

    named = [
        (
            call["environment"],
            call["release"],
            call["traces_sample_rate"],
            call["profiles_sample_rate"],
            call["send_default_pii"],
        )
        for call in init_calls
    ]
    assert named == [
        ("staging", "2.3.4", 0.2, 0.4, False),
        ("production", None, 0.2, 0.4, False),
    ]
    assert processors == [processor]


def test_build_otel_resource_attributes_hostname_and_none_version(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "otel_service_name", "campus-api")
    monkeypatch.setattr(settings, "environment", "staging")
    monkeypatch.setattr(settings, "service_version", None)

    attributes = observability._build_otel_resource_attributes()

    assert attributes == {
        "service.name": "campus-api",
        "service.instance.id": socket.gethostname(),
        "deployment.environment": "staging",
    }


def test_sanitize_metric_name_preserves_uppercase_and_x_edges() -> None:
    assert observability._sanitize_metric_name("_XMyWorker_1X_") == "XMyWorker_1X"


def test_worker_metrics_default_success_and_failure_keep_notifications_zero() -> None:
    metrics = observability.create_worker_metrics("cycle_defaults")
    metrics.record_success()
    assert (
        metrics.registry.get_sample_value("cycle_defaults_notifications_created_total")
        == 0.0
    )

    metrics.record_failure()
    assert (
        metrics.registry.get_sample_value("cycle_defaults_notifications_created_total")
        == 0.0
    )

    metrics.record_success(notifications_created=3)
    assert (
        metrics.registry.get_sample_value("cycle_defaults_notifications_created_total")
        == 3.0
    )


def test_periodic_task_run_observe_deleted_accepts_one() -> None:
    registry = CollectorRegistry()
    metrics = observability.get_periodic_task_metrics(
        "single_delete", registry=registry
    )
    run = observability.PeriodicTaskRun(metrics=metrics)
    run.observe_deleted(1)
    assert run.deleted_total == 1


def test_create_worker_monitoring_app_sets_title_and_disables_docs() -> None:
    metrics = observability.create_worker_metrics("alpha")
    app = observability.create_worker_monitoring_app(
        worker_name="alpha", metrics=metrics
    )
    assert app.title == "alpha worker monitor"
    assert app.docs_url is None
    assert app.redoc_url is None


@pytest.mark.asyncio
async def test_start_worker_monitoring_server_validates_port_and_config(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = FastAPI()
    with pytest.raises(ValueError, match=r"^port must be a positive integer$"):
        await observability.start_worker_monitoring_server(
            app, host="127.0.0.1", port=0
        )

    config_calls: list[tuple[tuple[object, ...], dict[str, object]]] = []
    sleep_delays: list[float] = []

    class FakeConfig:
        def __init__(self, *args: object, **kwargs: object) -> None:
            config_calls.append((args, kwargs))

    class FakeServer:
        def __init__(self, config: object) -> None:
            self.should_exit = False

        async def serve(self) -> None:
            return None

    async def fake_sleep(delay: float) -> None:
        sleep_delays.append(delay)

    monkeypatch.setattr(observability.uvicorn, "Config", FakeConfig)
    monkeypatch.setattr(observability.uvicorn, "Server", FakeServer)
    monkeypatch.setattr(observability.asyncio, "sleep", fake_sleep)

    stop = await observability.start_worker_monitoring_server(
        app, host="127.0.0.1", port=1
    )
    await stop()

    assert config_calls == [
        (
            (app,),
            {
                "host": "127.0.0.1",
                "port": 1,
                "loop": "asyncio",
                "access_log": False,
                "log_config": None,
                "lifespan": "on",
            },
        )
    ]
    # A server that never reports itself started is waited for ten seconds.
    assert sum(sleep_delays) == pytest.approx(10.0)


@pytest.mark.asyncio
async def test_start_worker_monitoring_server_polls_started_flag(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sleep_delays: list[float] = []

    class FakeServer:
        def __init__(self, _config: object) -> None:
            self.should_exit = False
            self.started = False

        async def serve(self) -> None:
            return None

    created: list[FakeServer] = []

    def make_server(config: object) -> FakeServer:
        srv = FakeServer(config)
        created.append(srv)
        return srv

    async def fake_sleep(delay: float) -> None:
        sleep_delays.append(delay)
        created[0].started = True

    monkeypatch.setattr(observability.uvicorn, "Server", make_server)
    monkeypatch.setattr(observability.asyncio, "sleep", fake_sleep)

    stop = await observability.start_worker_monitoring_server(
        FastAPI(), host="127.0.0.1", port=8081
    )
    await stop()

    assert sleep_delays == [0.1]
    assert created[0].should_exit is True


def _exported(
    source: MetricWrapperBase | CollectorRegistry,
) -> dict[tuple[str, tuple[tuple[str, str], ...]], float]:
    """Exported values of a metric or a registry, without creation timestamps."""
    return {
        (sample.name, tuple(sorted(sample.labels.items()))): sample.value
        for family in source.collect()
        for sample in family.samples
        if not sample.name.endswith("_created")
    }


def _raise_metric(metric: MetricWrapperBase) -> None:
    labels = metric._labelnames
    child = metric.labels(*["email"] * len(labels)) if labels else metric
    if isinstance(child, observability.Counter):
        child.inc()
    elif isinstance(child, observability.Gauge):
        child.set(2)
    else:
        assert isinstance(child, observability.Histogram)
        child.observe(3.0)


def test_notification_queue_metrics_reset_zeroes_every_metric() -> None:
    registry = CollectorRegistry()
    bundle = observability.create_notification_queue_metrics(registry=registry)
    untouched_registry = CollectorRegistry()
    untouched = observability.create_notification_queue_metrics(
        registry=untouched_registry
    )
    names = [field.name for field in fields(bundle) if field.name != "registry"]
    for name in names:
        _raise_metric(getattr(bundle, name))
        assert _exported(getattr(bundle, name)) != _exported(getattr(untouched, name))
    # A metric somebody already removed must not stop the reset.
    registry.unregister(bundle.queue_size)

    bundle.reset()

    for name in names:
        assert _exported(getattr(bundle, name)) == _exported(
            getattr(untouched, name)
        ), name
    assert _exported(registry) == _exported(untouched_registry)
    # What the bundle holds after the reset is what the registry exports.
    for name in names:
        _raise_metric(getattr(bundle, name))
        assert _exported(getattr(bundle, name)).items() <= _exported(registry).items()


@pytest.mark.parametrize(
    "missing_attr",
    ["Gauge", "Counter", "Histogram", "CollectorRegistry", "REGISTRY"],
)
def test_get_notification_queue_metrics_requires_each_prometheus_symbol(
    monkeypatch: pytest.MonkeyPatch,
    missing_attr: str,
) -> None:
    previous = observability._notification_queue_metrics
    create_calls: list[object] = []

    def fail_create(*, registry: object = None) -> object:
        create_calls.append(registry)
        return object()

    monkeypatch.setattr(observability, "_notification_queue_metrics", None)
    monkeypatch.setattr(observability, "create_notification_queue_metrics", fail_create)
    monkeypatch.setattr(observability, missing_attr, None)
    try:
        with pytest.raises(
            RuntimeError,
            match=r"^prometheus-client is required to create notification queue metrics$",
        ):
            observability.get_notification_queue_metrics()
    finally:
        observability._notification_queue_metrics = previous

    assert create_calls == []


def test_get_notification_queue_metrics_uses_global_registry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen_registries: list[object] = []
    marker = object()

    def fake_create(*, registry: object = None) -> object:
        seen_registries.append(registry)
        return marker

    monkeypatch.setattr(observability, "_notification_queue_metrics", None)
    monkeypatch.setattr(observability, "create_notification_queue_metrics", fake_create)

    result = observability.get_notification_queue_metrics()

    assert result is marker
    assert seen_registries == [observability.REGISTRY]


def test_reinitialize_notification_queue_metrics_moves_to_a_fresh_registry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    old_registry = CollectorRegistry()
    old = observability.create_notification_queue_metrics(registry=old_registry)
    old_registry.unregister(old.queue_size)
    monkeypatch.setattr(observability, "_notification_queue_metrics", old)

    private = observability.reinitialize_notification_queue_metrics()

    assert list(old_registry.collect()) == []
    assert private.registry not in (old_registry, observability.REGISTRY)
    explicit = CollectorRegistry()
    rebuilt = observability.reinitialize_notification_queue_metrics(registry=explicit)
    assert rebuilt.registry is explicit
    assert observability.get_notification_queue_metrics() is rebuilt


@pytest.mark.parametrize("missing_attr", ["CollectorRegistry", "Counter", "Gauge"])
def test_create_worker_metrics_requires_each_prometheus_symbol(
    monkeypatch: pytest.MonkeyPatch,
    missing_attr: str,
) -> None:
    monkeypatch.setattr(observability, missing_attr, None)
    with pytest.raises(
        RuntimeError,
        match=r"^prometheus-client is required to create worker metrics$",
    ):
        observability.create_worker_metrics("missing_dep")


def test_create_worker_metrics_registers_exact_help_text() -> None:
    bundle = observability.create_worker_metrics("scheduler-docs")
    docs = {family.name: family.documentation for family in bundle.registry.collect()}

    assert docs == {
        "scheduler_docs_runs": "Total successful scheduler iterations",
        "scheduler_docs_failures": "Total failed scheduler iterations",
        "scheduler_docs_notifications_created": (
            "Total notifications created by the scheduler"
        ),
        "scheduler_docs_last_run_timestamp_seconds": (
            "Timestamp of the last scheduler iteration"
        ),
        "scheduler_docs_last_success_timestamp_seconds": (
            "Timestamp of the last successful scheduler iteration"
        ),
        "scheduler_docs_heartbeat_timestamp_seconds": (
            "Heartbeat timestamp updated on every scheduler iteration"
        ),
    }


def test_get_periodic_task_metrics_error_metadata_docs_and_buckets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with monkeypatch.context() as patched:
        patched.setattr(observability, "Counter", None)
        with pytest.raises(
            RuntimeError,
            match=r"^prometheus-client is required for periodic task metrics$",
        ):
            observability.get_periodic_task_metrics(
                "missing_counter", registry=CollectorRegistry()
            )

    registry = CollectorRegistry()
    bundle = observability.get_periodic_task_metrics(
        "nightly-cleanup", registry=registry
    )

    assert bundle.name == "nightly-cleanup"
    assert bundle.metric_prefix == "periodic_task_nightly_cleanup"

    families = {family.name: family for family in registry.collect()}
    docs = {name: family.documentation for name, family in families.items()}
    assert docs == {
        "periodic_task_nightly_cleanup_runs": (
            "Total successful executions of the periodic task"
        ),
        "periodic_task_nightly_cleanup_errors": (
            "Total exceptions raised by the periodic task"
        ),
        "periodic_task_nightly_cleanup_deleted": (
            "Total database rows deleted by the periodic task"
        ),
        "periodic_task_nightly_cleanup_duration_seconds": (
            "Runtime of the periodic task execution in seconds"
        ),
    }

    duration_family = families["periodic_task_nightly_cleanup_duration_seconds"]
    buckets = [
        sample.labels["le"]
        for sample in duration_family.samples
        if sample.name.endswith("_bucket")
    ]
    assert buckets == [
        "0.01",
        "0.05",
        "0.1",
        "0.5",
        "1.0",
        "2.5",
        "5.0",
        "10.0",
        "30.0",
        "60.0",
        "120.0",
        "+Inf",
    ]


@pytest.mark.parametrize(
    "missing_attr",
    ["Gauge", "Counter", "Histogram", "CollectorRegistry", "REGISTRY"],
)
def test_create_notification_queue_metrics_requires_each_symbol(
    monkeypatch: pytest.MonkeyPatch,
    missing_attr: str,
) -> None:
    monkeypatch.setattr(observability, missing_attr, None)
    with pytest.raises(
        RuntimeError,
        match=r"^prometheus-client is required to create notification queue metrics$",
    ):
        observability.create_notification_queue_metrics()


def test_create_notification_queue_metrics_registers_exact_schema_and_initial_values() -> (
    None
):
    registry = CollectorRegistry()
    bundle = observability.create_notification_queue_metrics(registry=registry)

    assert registry.get_sample_value("notification_queue_size") == 0.0
    assert registry.get_sample_value("notification_queue_dead_lettered_jobs") == 0.0

    bundle.dropped_jobs_total.labels(kind="email").inc()
    bundle.failed_jobs_total.labels(kind="email").inc()
    bundle.enqueue_failures_total.labels(kind="email").inc()
    bundle.processed_jobs_total.labels(kind="email").inc()
    bundle.processing_latency_seconds.observe(0.2)
    bundle.queue_wait_time_seconds.labels(kind="email").observe(0.2)
    bundle.retry_delay_seconds.labels(kind="email").observe(0.2)
    bundle.oldest_dead_letter_age_seconds.observe(2.0)

    families = {family.name: family for family in registry.collect()}
    docs = {name: family.documentation for name, family in families.items()}
    assert docs == {
        "notification_queue_size": (
            "Number of pending notification jobs awaiting processing"
        ),
        "notification_queue_dropped_jobs": (
            "Total notification jobs dropped due to queue saturation"
        ),
        "notification_queue_failed_jobs": (
            "Total notification jobs permanently failed or dead-lettered"
        ),
        "notification_queue_enqueue_failures": (
            "Total notification jobs that failed to be enqueued"
        ),
        "notification_queue_processed_jobs": (
            "Total notification jobs successfully processed"
        ),
        "notification_queue_processing_latency_seconds": (
            "Time spent processing individual notification jobs in seconds"
        ),
        "notification_queue_queue_wait_time_seconds": (
            "Time notification jobs spend waiting in the queue before processing"
        ),
        "notification_queue_retry_delay_seconds": (
            "Delay applied before retrying failed notification jobs"
        ),
        "notification_queue_dead_lettered_jobs": (
            "Number of notification jobs in the dead-letter queue"
        ),
        "notification_queue_oldest_dead_letter_age_seconds": (
            "Age in seconds of the oldest dead-lettered notification job"
        ),
    }

    def bucket_bounds(name: str) -> list[str]:
        return [
            sample.labels["le"]
            for sample in families[name].samples
            if sample.name.endswith("_bucket")
        ]

    assert bucket_bounds("notification_queue_processing_latency_seconds") == [
        "0.01",
        "0.05",
        "0.1",
        "0.5",
        "1.0",
        "2.5",
        "5.0",
        "10.0",
        "+Inf",
    ]
    assert bucket_bounds("notification_queue_queue_wait_time_seconds") == [
        "0.01",
        "0.05",
        "0.1",
        "0.5",
        "1.0",
        "2.5",
        "5.0",
        "10.0",
        "30.0",
        "60.0",
        "+Inf",
    ]
    assert bucket_bounds("notification_queue_retry_delay_seconds") == [
        "0.01",
        "0.05",
        "0.1",
        "0.5",
        "1.0",
        "2.5",
        "5.0",
        "10.0",
        "30.0",
        "60.0",
        "120.0",
        "+Inf",
    ]
    assert bucket_bounds("notification_queue_oldest_dead_letter_age_seconds") == [
        "1.0",
        "5.0",
        "10.0",
        "30.0",
        "60.0",
        "300.0",
        "600.0",
        "1800.0",
        "3600.0",
        "+Inf",
    ]
