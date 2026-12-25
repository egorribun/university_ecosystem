"""What an operator sees at start and stop: which service opens and closes, and when."""

from __future__ import annotations

import asyncio
import datetime
import secrets
import threading
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any

import pytest
from fastapi import FastAPI

from app.core import lifespan as lifespan_module
from app.core.config import settings
from app.core.nats_broker import NatsTaskBroker
from app.deps.cache import BaseCache
from app.workers.outbox import OutboxWorker
from tests.helpers.log_events import captured_log_events

START = [
    "readiness reset",
    "database opened",
    "task bus bound",
    "connection manager created",
    "feature flags started",
    "presence started",
    "cache resolved",
    "outbox resolved",
    "database awaited",
    "event listeners registered",
    "event handlers configured",
]
WORKERS_WIRED = [
    "outbox resolved",
    "task bus resolved",
    "dead letter queue attached",
    "partitions ensured",
    "partition scheduler started",
    "rate limit cleanup started",
    "cache warmed",
]
STOP = [
    "readiness down",
    "di container closed",
    "presence stopped",
    "web push cleaned",
    "cache closed",
    "partition scheduler stopped",
    "feature flags stopped",
    "rate limit cleanup stopped",
    "spicedb channel closed",
    "observability stopped",
    "geolocation stopped",
    "breach check client closed",
    "task bus closed",
    "task bus unbound",
]
DATABASE_STOP = ["rate limit stores closed", "database closed"]
API_WORKERS = {
    "periodic_scheduler",
    "outbox_worker",
    "nats_worker",
    "spicedb_watch",
    "quarantine_retention_worker",
}


class _Failure(RuntimeError):
    pass


@dataclass
class Operator:
    """Everything the process opens, closes and runs, in the order it happens."""

    events: list[str] = field(default_factory=list)
    running: set[str] = field(default_factory=set)
    failing: set[str] = field(default_factory=set)
    earlier_tasks: set[asyncio.Task[Any]] = field(default_factory=set)

    def started_tasks(self) -> set[asyncio.Task[Any]]:
        """Tasks that appeared during the test, apart from the test itself."""
        return asyncio.all_tasks() - self.earlier_tasks - {asyncio.current_task()}

    def record(self, event: str) -> None:
        self.events.append(event)
        if event in self.failing:
            raise _Failure(event)

    def call(self, event: str, result: Any = None) -> Any:
        def recorded(*_args: Any, **_kwargs: Any) -> Any:
            self.record(event)
            return result

        return recorded

    def wait(self, event: str, result: Any = None) -> Any:
        async def recorded(*_args: Any, **_kwargs: Any) -> Any:
            self.record(event)
            return result

        return recorded

    async def serve(self, name: str) -> None:
        self.running.add(name)
        try:
            await asyncio.Event().wait()
        finally:
            self.running.discard(name)


class _Worker:
    def __init__(self, operator: Operator, name: str) -> None:
        self.operator = operator
        self.name = name

    async def run_forever(self) -> None:
        await self.operator.serve(self.name)

    async def run_worker(self) -> None:
        await self.operator.serve(self.name)


class _CdcWorker(_Worker):
    async def stop(self) -> None:
        # The replication connection closes while the worker task still runs.
        self.operator.record(
            f"cdc asked to stop, running={self.name in self.operator.running}"
        )


class _Container:
    def __init__(self, operator: Operator) -> None:
        self.operator = operator
        self.services: dict[type, tuple[str, Any]] = {
            BaseCache: ("cache resolved", object()),
            OutboxWorker: ("outbox resolved", _Worker(operator, "outbox_worker")),
            NatsTaskBroker: ("task bus resolved", _Worker(operator, "nats_worker")),
        }

    async def get(self, service: type) -> Any:
        event, instance = self.services[service]
        self.operator.record(event)
        return instance

    async def close(self) -> None:
        self.operator.record("di container closed")


class _Broker:
    def __init__(self, operator: Operator) -> None:
        self.close = operator.wait("task bus closed")


class _Connection:
    class dialect:
        name = "sqlite"

    async def __aenter__(self) -> _Connection:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        return None


class _Engine:
    def connect(self) -> _Connection:
        return _Connection()


class _Quarantine:
    def __init__(self, _storage: object) -> None:
        pass

    async def sweep_once(self) -> None:
        await asyncio.Event().wait()


@pytest.fixture
async def operator(monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[Operator]:
    seen = Operator(earlier_tasks=asyncio.all_tasks())

    for name, value in {
        "environment": "production",
        "app_process_role": "api",
        "smtp_host": "smtp.example.test",
        "smtp_port": 587,
        "auto_create_schema": False,
        "embedded_outbox_worker_enabled": True,
        "embedded_cdc_outbox_worker_enabled": False,
        "partition_management_enabled": True,
        "partition_management_interval_seconds": 900,
        "storage_quarantine_sweep_interval_seconds": 120.0,
    }.items():
        monkeypatch.setattr(settings, name, value)

    async def partition_stopper() -> None:
        seen.record("partition scheduler stopped")

    async def start_partitions(interval: int) -> Any:
        assert interval == 900
        seen.record("partition scheduler started")
        return partition_stopper

    async def permission_watch() -> None:
        await seen.serve("spicedb_watch")

    fakes = {
        "app.api.health.reset_shutdown_flag": seen.call("readiness reset"),
        "app.api.health.set_shutdown_flag": seen.call("readiness down"),
        "app.core.lifespan.init_database": seen.call("database opened"),
        "app.core.lifespan.wait_db": seen.wait("database awaited"),
        "app.core.lifespan.engine": _Engine(),
        "app.core.lifespan.register_event_listeners": seen.wait(
            "event listeners registered"
        ),
        "app.core.lifespan.warm_cache": seen.wait("cache warmed"),
        "app.core.lifespan.ensure_partitions_exist": seen.wait(
            "partitions ensured", True
        ),
        "app.core.lifespan.start_partition_management_scheduler": start_partitions,
        "app.core.lifespan.shutdown_cache": seen.wait("cache closed"),
        "app.core.lifespan.shutdown_observability": seen.call("observability stopped"),
        "app.services.webpush.cleanup": seen.call("web push cleaned"),
        "app.core.nats_broker.set_app": lambda app: seen.record(
            "task bus unbound" if app is None else "task bus bound"
        ),
        "app.core.nats_broker.broker": _Broker(seen),
        "app.api.ws.connection_manager.ConnectionManager": seen.call(
            "connection manager created", "manager"
        ),
        "app.api.ws.presence.start_presence_pubsub": seen.wait("presence started"),
        "app.api.ws.presence.stop_presence_pubsub": seen.wait("presence stopped"),
        "app.core.feature_flags.initialize_feature_flags": seen.wait(
            "feature flags started"
        ),
        "app.core.feature_flags.shutdown_feature_flags": seen.wait(
            "feature flags stopped"
        ),
        "app.services.event_handlers.configure_event_handlers": seen.call(
            "event handlers configured"
        ),
        "app.core.events.event_bus.set_dlq": seen.call("dead letter queue attached"),
        "app.core.spicedb_watch.start_permission_watch": permission_watch,
        "app.services.quarantine.QuarantineService": _Quarantine,
        "app.utils.files._get_storage_backend": object,
        "app.core.ratelimit.start_memory_cleanup_task": seen.call(
            "rate limit cleanup started"
        ),
        "app.core.ratelimit.stop_memory_cleanup_task": seen.wait(
            "rate limit cleanup stopped"
        ),
        "app.core.spicedb.close_global_spicedb_channel": seen.wait(
            "spicedb channel closed"
        ),
        "app.services.geolocation.shutdown_geolocation_service": seen.call(
            "geolocation stopped"
        ),
        "app.auth.security.close_hibp_client": seen.wait("breach check client closed"),
        "app.core.ratelimit.strategies.base.close_shared_clients": seen.wait(
            "rate limit stores closed"
        ),
        "app.core.database.dispose_database": seen.wait("database closed"),
    }
    for target, fake in fakes.items():
        monkeypatch.setattr(target, fake)
    monkeypatch.setattr(lifespan_module, "_LISTENERS_REGISTERED", False)
    monkeypatch.setattr(lifespan_module, "_SCHEDULER_STOP", asyncio.Event())
    yield seen

    # A test that failed half way must not leave workers on the shared loop.
    left = seen.started_tasks()
    for task in left:
        task.cancel()
    await asyncio.gather(*left, return_exceptions=True)


def _application(operator: Operator) -> FastAPI:
    app = FastAPI()
    app.state.dishka_container = _Container(operator)
    return app


async def _serve_once(app: FastAPI, operator: Operator) -> set[str]:
    """Run one lifespan and return the workers that ran while it served requests."""
    async with lifespan_module.lifespan(app):
        operator.events.append("serving")
        await asyncio.sleep(0)
        names = {task.get_name() for task in app.state.background_tasks}
        running = {n for n in names if n != "periodic_scheduler"}
        running.discard("quarantine_retention_worker")
        assert operator.running == running
    return names


def _nothing_left_running(app: FastAPI, operator: Operator) -> None:
    assert operator.running == set()
    assert getattr(app.state, "background_tasks", set()) == set()
    assert operator.started_tasks() == set()


async def test_an_api_process_opens_then_closes_its_services_in_order(
    operator: Operator,
) -> None:
    app = _application(operator)

    with captured_log_events(lifespan_module, "_logger") as logged:
        workers = await _serve_once(app, operator)

    assert operator.events == [*START, *WORKERS_WIRED, "serving", *STOP, *DATABASE_STOP]
    assert workers == API_WORKERS
    assert app.state.connection_manager == "manager"
    assert [entry for entry in logged if entry["log_level"] != "debug"] == [
        {
            "event": "DI container validation passed (%d services)",
            "log_level": "info",
            "positional_args": (2,),
        }
    ]
    _nothing_left_running(app, operator)


@pytest.mark.parametrize(
    ("overrides", "expected_workers"),
    [
        (
            {"app_process_role": "worker"},
            {"periodic_scheduler", "outbox_worker", "nats_worker"},
        ),
        ({"embedded_outbox_worker_enabled": False}, API_WORKERS - {"outbox_worker"}),
    ],
)
async def test_the_process_role_and_switches_choose_the_workers(
    operator: Operator,
    monkeypatch: pytest.MonkeyPatch,
    overrides: dict[str, Any],
    expected_workers: set[str],
) -> None:
    for name, value in overrides.items():
        monkeypatch.setattr(settings, name, value)
    app = _application(operator)

    assert await _serve_once(app, operator) == expected_workers
    _nothing_left_running(app, operator)


async def test_the_change_capture_worker_replaces_polling_and_is_stopped_first(
    operator: Operator, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "embedded_cdc_outbox_worker_enabled", True)
    monkeypatch.setattr(
        lifespan_module,
        "require_supported_cdc_transport",
        operator.call("transport checked"),
    )
    brokers: list[Any] = []

    def build(*, nats_broker: Any) -> _CdcWorker:
        brokers.append(nats_broker)
        return _CdcWorker(operator, "cdc_outbox_worker")

    monkeypatch.setattr(lifespan_module, "CdcOutboxWorker", build)
    app = _application(operator)

    workers = await _serve_once(app, operator)

    assert workers == API_WORKERS - {"outbox_worker"} | {"cdc_outbox_worker"}
    assert brokers == [app.state.dishka_container.services[NatsTaskBroker][1]]
    assert operator.events[0] == "transport checked"
    stop = operator.events[operator.events.index("serving") + 1 :]
    assert stop[:3] == [
        "readiness down",
        "cdc asked to stop, running=True",
        "di container closed",
    ]
    _nothing_left_running(app, operator)


async def test_the_testing_environment_starts_no_worker_and_keeps_the_database(
    operator: Operator, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "environment", "testing")
    app = _application(operator)

    assert await _serve_once(app, operator) == set()

    assert "cache warmed" not in operator.events
    assert "partition scheduler started" not in operator.events
    assert operator.events[-2:] == [
        "task bus closed",
        "task bus unbound",
    ]
    assert not set(DATABASE_STOP) & set(operator.events)
    _nothing_left_running(app, operator)


@pytest.mark.parametrize(
    "step",
    [
        "database opened",
        "task bus bound",
        "feature flags started",
        "presence started",
        "event listeners registered",
        "task bus resolved",
        "rate limit cleanup started",
    ],
)
async def test_a_failed_start_closes_everything_and_leaves_nothing_running(
    operator: Operator, step: str
) -> None:
    operator.failing.add(step)
    app = _application(operator)

    with pytest.raises(_Failure, match=step):
        await _serve_once(app, operator)

    failed_at = operator.events.index(step)
    assert "serving" not in operator.events
    stop = [event for event in operator.events[failed_at + 1 :] if event in STOP]
    expected = [
        e
        for e in STOP
        if e != "partition scheduler stopped"
        or "partition scheduler started" in operator.events
    ]
    assert stop == expected
    database_opened = step != "database opened"
    assert ("database closed" in operator.events) is database_opened
    _nothing_left_running(app, operator)


@pytest.mark.parametrize(
    ("step", "warning"),
    [
        ("partitions ensured", "Partition init failed: %s"),
        ("cache warmed", "Warm cache failed: %s"),
    ],
)
async def test_an_optional_step_that_fails_is_reported_and_the_app_still_serves(
    operator: Operator, step: str, warning: str
) -> None:
    operator.failing.add(step)
    app = _application(operator)

    with captured_log_events(lifespan_module, "_logger") as logged:
        workers = await _serve_once(app, operator)

    assert "serving" in operator.events
    assert workers == API_WORKERS
    warnings = [entry for entry in logged if entry["log_level"] == "warning"]
    assert [entry["event"] for entry in warnings] == [warning]
    assert [str(value) for value in warnings[0]["positional_args"]] == [step]
    _nothing_left_running(app, operator)


async def test_listeners_are_registered_once_for_repeated_starts(
    operator: Operator, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        "app.core.di_provider.create_dishka_container",
        lambda: _Container(operator),
    )
    app = _application(operator)

    await _serve_once(app, operator)
    first_container = app.state.dishka_container
    await _serve_once(app, operator)

    assert operator.events.count("event listeners registered") == 1
    assert operator.events.count("event handlers configured") == 1
    assert app.state.dishka_container is not first_container
    _nothing_left_running(app, operator)


@pytest.mark.parametrize(
    ("environment", "development", "testing"),
    [
        (" Development ", True, False),
        ("TESTING", True, True),
        ("test", True, True),
        ("staging", False, False),
        ("production", False, False),
    ],
)
def test_the_environment_name_is_read_in_any_case_and_padding(
    monkeypatch: pytest.MonkeyPatch,
    environment: str,
    development: bool,
    testing: bool,
) -> None:
    monkeypatch.setattr(settings, "environment", environment)

    assert lifespan_module._is_development_environment() is development
    assert lifespan_module._is_testing_environment() is testing


async def test_a_failed_quarantine_sweep_is_reported_and_retried_after_the_interval(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sweeps: list[int] = []
    pauses: list[float] = []

    class _Service:
        async def sweep_once(self) -> None:
            sweeps.append(len(pauses))
            if len(sweeps) == 1:
                raise ConnectionError("storage offline")

    async def pause(seconds: float) -> None:
        pauses.append(seconds)
        if len(pauses) == 2:
            raise asyncio.CancelledError

    monkeypatch.setattr(lifespan_module.asyncio, "sleep", pause)

    with (
        captured_log_events(lifespan_module, "_logger") as logged,
        pytest.raises(asyncio.CancelledError),
    ):
        await lifespan_module._quarantine_retention_loop(
            _Service(), interval_seconds=45.0
        )

    assert (sweeps, pauses) == ([0, 1], [45.0, 45.0])
    assert logged == [
        {
            "event": "Quarantine retention sweep failed",
            "log_level": "warning",
            "error_type": "ConnectionError",
        }
    ]


HOURLY = {
    "cleanup_stories_task",
    "cleanup_password_reset_tokens_task",
    "cleanup_email_change_tokens_task",
    "cleanup_mfa_challenges_task",
    "refresh_business_gauges_task",
}
SIX_HOURLY = {"cleanup_sessions_task"}
NIGHTLY = {
    "cleanup_notifications_task",
    "cleanup_dead_letter_jobs_task",
    "cleanup_privacy_artifacts_task",
    "cleanup_event_images_task",
}


class _Cleanup:
    def __init__(self, name: str, kicked: list[str], error: Exception | None) -> None:
        self.name = name
        self.kicked = kicked
        self.error = error

    async def kick(self) -> None:
        self.kicked.append(self.name)
        if self.error:
            raise self.error


@dataclass
class Scheduler:
    """The scheduler loop with its clock and its waits replaced."""

    kicked: list[str] = field(default_factory=list)
    waits: list[float] = field(default_factory=list)
    budgets: list[float] = field(default_factory=list)
    zones: list[Any] = field(default_factory=list)
    jitter_range: list[tuple[float, float]] = field(default_factory=list)

    async def run(
        self,
        monkeypatch: pytest.MonkeyPatch,
        moments: list[datetime.datetime],
        *,
        failing: str | None = None,
    ) -> list[set[str]]:
        """Wake once per moment and return what each wake-up started."""
        from app.tasks import cleanups

        for name in HOURLY | SIX_HOURLY | NIGHTLY:
            error = RuntimeError("broken") if name == failing else None
            monkeypatch.setattr(cleanups, name, _Cleanup(name, self.kicked, error))

        rounds: list[set[str]] = []
        clock = list(moments)
        zones = self.zones

        class _Clock(datetime.datetime):
            @classmethod
            def now(cls, tz: Any = None) -> datetime.datetime:
                zones.append(tz)
                return clock.pop(0)

        async def wait(awaitable: Any, timeout: float) -> None:
            awaitable.close()
            if self.waits:
                rounds.append(set(self.kicked))
                assert len(self.kicked) == len(rounds[-1])
                self.kicked.clear()
            self.waits.append(timeout)
            if clock:
                raise TimeoutError

        real_timeout = asyncio.timeout

        def budget(delay: float) -> Any:
            self.budgets.append(delay)
            return real_timeout(delay)

        def uniform(low: float, high: float) -> float:
            self.jitter_range.append((low, high))
            return 17.5

        monkeypatch.setattr(datetime, "datetime", _Clock)
        monkeypatch.setattr(lifespan_module.asyncio, "wait_for", wait)
        monkeypatch.setattr(lifespan_module.asyncio, "timeout", budget)
        monkeypatch.setattr(lifespan_module.random, "uniform", uniform)
        monkeypatch.setattr(lifespan_module, "_SCHEDULER_STOP", asyncio.Event())
        await lifespan_module._periodic_scheduler_loop()
        return rounds


def _at(day: int, hour: int, minute: int = 0) -> datetime.datetime:
    return datetime.datetime(2026, 3, day, hour, minute, tzinfo=datetime.UTC)


@pytest.mark.parametrize(
    ("hour", "expected"),
    [
        (0, HOURLY | SIX_HOURLY),
        (1, HOURLY),
        (2, HOURLY | NIGHTLY),
        (3, HOURLY),
        (6, HOURLY | SIX_HOURLY),
        (12, HOURLY | SIX_HOURLY),
    ],
)
async def test_the_hour_of_the_day_chooses_the_cleanups(
    monkeypatch: pytest.MonkeyPatch, hour: int, expected: set[str]
) -> None:
    assert await Scheduler().run(monkeypatch, [_at(4, hour)]) == [expected]


async def test_the_scheduler_waits_a_random_minute_then_hourly(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    scheduler = Scheduler()

    with captured_log_events(lifespan_module, "_logger") as logged:
        rounds = await scheduler.run(monkeypatch, [_at(4, 1), _at(4, 1, 30), _at(5, 1)])

    # The second wake-up falls into an hour that already ran; a day later the
    # same hour of the clock runs again.
    assert rounds == [HOURLY, set(), HOURLY]
    assert scheduler.jitter_range == [(0, 60)]
    assert scheduler.waits == [17.5, 3600, 3600, 3600]
    assert scheduler.budgets == [300] * 10
    assert scheduler.zones == [datetime.UTC] * 3
    assert logged == [
        {
            "event": "Periodic scheduler: initial jitter %.1f s",
            "log_level": "debug",
            "positional_args": (17.5,),
        }
    ]


async def test_a_stop_during_the_first_wait_starts_no_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    scheduler = Scheduler()

    assert await scheduler.run(monkeypatch, []) == []
    assert scheduler.kicked == []
    assert scheduler.waits == [17.5]


async def test_a_failed_cleanup_is_reported_and_counted_while_the_others_run(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    counted: list[str] = []
    monkeypatch.setattr("app.core.metrics.record_background_task_error", counted.append)

    with captured_log_events(lifespan_module, "_logger") as logged:
        rounds = await Scheduler().run(
            monkeypatch, [_at(4, 1)], failing="cleanup_stories_task"
        )

    assert rounds == [HOURLY]
    assert counted == ["_Cleanup"]
    assert [entry for entry in logged if entry["log_level"] == "error"] == [
        {
            "event": "Cleanup failed for %s",
            "log_level": "error",
            "positional_args": ("_Cleanup",),
            "exc_info": True,
        }
    ]


class _SigningSettings:
    def __init__(self, environment: str, registry: dict[str, str]) -> None:
        self.environment = environment
        self.jwt_signing_key_registry = registry
        self.jwt_signing_active_secret = secrets.token_urlsafe(16)


async def test_every_private_key_is_derived_off_the_event_loop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    derived: list[tuple[str, str, bool]] = []
    loop_thread = threading.get_ident()

    def derive(kid: str, secret: str) -> None:
        derived.append((kid, secret, threading.get_ident() != loop_thread))

    monkeypatch.setattr("app.auth.security._get_cached_public_key_pem", derive)
    monkeypatch.setattr(
        lifespan_module,
        "settings",
        _SigningSettings(
            "production",
            {"old": "a PRIVATE KEY", "shared": "hmac", "new": "b PRIVATE KEY"},
        ),
    )

    await lifespan_module._prewarm_jwt_public_key_cache()

    assert derived == [
        ("old", "a PRIVATE KEY", True),
        ("new", "b PRIVATE KEY", True),
    ]


@pytest.mark.parametrize("environment", ["development", "production"])
async def test_an_unusable_private_key_stops_the_start_outside_development(
    monkeypatch: pytest.MonkeyPatch, environment: str
) -> None:
    failure = ValueError("not a key")

    def derive(kid: str, secret: str) -> None:
        raise failure

    monkeypatch.setattr("app.auth.security._get_cached_public_key_pem", derive)
    monkeypatch.setattr(
        lifespan_module,
        "settings",
        _SigningSettings(environment, {"main": "a PRIVATE KEY"}),
    )

    with captured_log_events(lifespan_module, "_logger") as logged:
        if environment == "production":
            with pytest.raises(RuntimeError) as caught:
                await lifespan_module._prewarm_jwt_public_key_cache()
            assert str(caught.value) == (
                "JWT signing key kid='main' is not a usable RSA private key"
            )
            assert caught.value.__cause__ is failure
            assert logged == []
        else:
            await lifespan_module._prewarm_jwt_public_key_cache()
            assert logged == [
                {
                    "event": "JWT key pre-warm failed for kid=%r: %s",
                    "log_level": "warning",
                    "positional_args": ("main", failure),
                }
            ]


@pytest.mark.parametrize(
    ("overrides", "event"),
    [
        (
            {"embedded_outbox_worker_enabled": False},
            "Embedded OutboxWorker disabled; expecting a standalone worker",
        ),
        (
            {"embedded_cdc_outbox_worker_enabled": True},
            "Embedded CdcOutboxWorker enabled; polling OutboxWorker suppressed",
        ),
        (
            {"environment": "testing"},
            "Background workers (Outbox, NATS) disabled in testing environment",
        ),
    ],
)
async def test_the_start_says_which_delivery_workers_it_left_out(
    operator: Operator,
    monkeypatch: pytest.MonkeyPatch,
    overrides: dict[str, Any],
    event: str,
) -> None:
    for name, value in overrides.items():
        monkeypatch.setattr(settings, name, value)
    monkeypatch.setattr(
        lifespan_module, "require_supported_cdc_transport", lambda: None
    )
    monkeypatch.setattr(
        lifespan_module,
        "CdcOutboxWorker",
        lambda **_: _CdcWorker(operator, "cdc_outbox_worker"),
    )
    app = _application(operator)
    earlier = asyncio.create_task(operator.serve("earlier"), name="earlier")
    app.state.background_tasks = {earlier}

    with captured_log_events(lifespan_module, "_logger") as logged:
        await lifespan_module._startup_background_workers(app)

    assert [e for e in logged if e["log_level"] == "info"] == [
        {"event": event, "log_level": "info"}
    ]
    assert earlier in app.state.background_tasks


@pytest.mark.parametrize(
    ("enabled", "allowed"), [(False, True), (True, False)], ids=["off", "no-ddl"]
)
async def test_no_partition_scheduler_without_the_switch_or_the_right_to_create(
    operator: Operator,
    monkeypatch: pytest.MonkeyPatch,
    enabled: bool,
    allowed: bool,
) -> None:
    monkeypatch.setattr(settings, "environment", "testing")
    monkeypatch.setattr(settings, "partition_management_enabled", enabled)

    async def ensure() -> bool:
        operator.record("partitions ensured")
        return allowed

    monkeypatch.setattr(lifespan_module, "ensure_partitions_exist", ensure)
    app = _application(operator)

    await lifespan_module._startup_background_workers(app)

    assert operator.events == (["partitions ensured"] if enabled else [])
    assert not hasattr(app.state, "partition_stopper")
    assert app.state.background_tasks == set()


async def test_a_development_start_reports_each_problem_and_goes_on(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    unreachable = ConnectionError("no database")
    broken = OSError("no migrations")
    monkeypatch.setattr(settings, "environment", "development")

    async def wait_db(**_: Any) -> None:
        raise unreachable

    def migrations(_path: str) -> None:
        raise broken

    monkeypatch.setattr(lifespan_module, "wait_db", wait_db)
    monkeypatch.setattr("alembic.config.Config", migrations)

    with captured_log_events(lifespan_module, "_logger") as logged:
        await lifespan_module._verify_database_readiness()

    assert logged == [
        {
            "event": "Database unavailable: %s. Continuing (degraded mode).",
            "log_level": "warning",
            "positional_args": (unreachable,),
        },
        {
            "event": "Migration head check skipped/failed: %s",
            "log_level": "warning",
            "positional_args": (broken,),
        },
    ]


async def test_an_unreachable_database_stops_a_production_start(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    unreachable = ConnectionError("no database")
    monkeypatch.setattr(settings, "environment", "production")

    async def wait_db(**_: Any) -> None:
        raise unreachable

    monkeypatch.setattr(lifespan_module, "wait_db", wait_db)

    with pytest.raises(ConnectionError) as caught:
        await lifespan_module._verify_database_readiness()

    assert caught.value is unreachable


async def test_a_development_start_names_the_services_it_cannot_resolve(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "environment", "development")

    class _Broken:
        async def get(self, service: type) -> None:
            raise RuntimeError("not wired")

    app = FastAPI()
    app.state.dishka_container = _Broken()

    with captured_log_events(lifespan_module, "_logger") as logged:
        await lifespan_module._validate_di_container(app)

    assert logged == [
        {
            "event": "DI container smoke-test FAILED:\n"
            "  - BaseCache: not wired\n"
            "  - OutboxWorker: not wired",
            "log_level": "warning",
        }
    ]


@pytest.mark.parametrize(
    ("markers", "expected"),
    [
        ({"_lifespan_db_initialized": True}, DATABASE_STOP),
        ({}, []),
    ],
    ids=["opened", "never-opened"],
)
async def test_a_bare_application_stops_and_closes_only_what_was_opened(
    operator: Operator, markers: dict[str, bool], expected: list[str]
) -> None:
    app = FastAPI()
    for name, value in markers.items():
        setattr(app.state, name, value)

    await lifespan_module._shutdown_subsystems(app)

    assert (
        operator.events
        == [
            event
            for event in STOP
            if event not in {"di container closed", "partition scheduler stopped"}
        ]
        + expected
    )
