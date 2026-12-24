import asyncio
import datetime
import secrets
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import FastAPI
from sqlalchemy.exc import DBAPIError, SQLAlchemyError

from app.core.lifespan import (
    _handle_schema_and_extensions,
    _periodic_scheduler_loop,
    _prewarm_jwt_public_key_cache,
    _shutdown_subsystems,
    _start_quarantine_retention_worker,
    _startup_background_workers,
    _startup_database_and_di,
    _startup_websocket_and_flags,
    _validate_di_container,
    _verify_database_readiness,
    lifespan,
)
from app.workers.outbox import OutboxWorker


class _MissingVectorError(Exception):
    sqlstate = "0A000"


@pytest.mark.asyncio
async def test_startup_database_and_di_initializes_the_database_and_broker() -> None:
    app = FastAPI()
    with (
        patch("app.core.lifespan.init_database") as mock_init_db,
        patch("app.core.nats_broker.set_app") as mock_set_app,
    ):
        await _startup_database_and_di(app)

    mock_init_db.assert_called_once_with()
    mock_set_app.assert_called_once_with(app)
    assert app.state._lifespan_db_initialized is True


@pytest.mark.asyncio
async def test_startup_websocket_and_flags() -> None:
    app = FastAPI()
    with (
        patch("app.api.ws.connection_manager.ConnectionManager") as mock_cm_class,
        patch(
            "app.api.ws.presence.start_presence_pubsub", new_callable=AsyncMock
        ) as mock_pubsub,
        patch(
            "app.core.feature_flags.initialize_feature_flags", new_callable=AsyncMock
        ) as mock_flags,
    ):
        mock_cm = MagicMock()
        mock_cm_class.return_value = mock_cm

        await _startup_websocket_and_flags(app)
        assert app.state.connection_manager is mock_cm
        mock_pubsub.assert_awaited_once()
        mock_flags.assert_awaited_once()


@pytest.mark.asyncio
async def test_verify_database_readiness_testing() -> None:
    # Environment in testing/dev: should log a warning on DB failure but not raise
    with (
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock) as mock_wait_db,
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.environment = "testing"
        mock_wait_db.side_effect = TimeoutError("DB timeout")

        await _verify_database_readiness()
        mock_logger.warning.assert_called_once()

    # Environment in production: should raise on DB failure
    with (
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock) as mock_wait_db,
        patch("app.core.lifespan.settings") as mock_settings,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_wait_db.side_effect = TimeoutError("DB timeout")

        with pytest.raises(TimeoutError):
            await _verify_database_readiness()


@pytest.mark.asyncio
async def test_verify_database_readiness_alembic_head_check() -> None:
    # Head check is run when env is NOT in testing/test
    with (
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock),
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("app.core.lifespan._logger") as mock_logger,
        patch("alembic.config.Config"),
        patch("alembic.script.ScriptDirectory.from_config") as mock_script_dir,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False

        # Setup Alembic mocks
        mock_scripts = MagicMock()
        mock_scripts.get_current_head.return_value = "head_rev"
        mock_script_dir.return_value = mock_scripts

        # Setup connection dialect/execution context mocks
        mock_conn = AsyncMock()
        mock_dialect = MagicMock()
        mock_dialect.name = "postgresql"
        mock_conn.dialect = mock_dialect
        mock_conn.run_sync = AsyncMock(return_value="mismatched_rev")

        mock_connect_context = MagicMock()
        mock_connect_context.__aenter__.return_value = mock_conn
        mock_engine.connect.return_value = mock_connect_context

        # DB schema mismatch should raise RuntimeError in production
        with pytest.raises(RuntimeError, match="DB schema mismatch"):
            await _verify_database_readiness()

        # In dev environment, it should warn instead of raising
        mock_settings.environment = "development"
        await _verify_database_readiness()
        mock_logger.warning.assert_called_once()

    # Success case: current == head
    with (
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock),
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("alembic.config.Config"),
        patch("alembic.script.ScriptDirectory.from_config") as mock_script_dir,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False

        mock_scripts = MagicMock()
        mock_scripts.get_current_head.return_value = "head_rev"
        mock_script_dir.return_value = mock_scripts

        mock_conn = AsyncMock()
        mock_dialect = MagicMock()
        mock_dialect.name = "postgresql"
        mock_conn.dialect = mock_dialect
        mock_conn.run_sync = AsyncMock(return_value="head_rev")

        mock_connect_context = MagicMock()
        mock_connect_context.__aenter__.return_value = mock_conn
        mock_engine.connect.return_value = mock_connect_context

        # Should not raise any error
        await _verify_database_readiness()

    # If dialect is sqlite (non-postgresql), Alembic head check is skipped
    with (
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock),
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False

        mock_conn = AsyncMock()
        mock_dialect = MagicMock()
        mock_dialect.name = "sqlite"
        mock_conn.dialect = mock_dialect

        mock_connect_context = MagicMock()
        mock_connect_context.__aenter__.return_value = mock_conn
        mock_engine.connect.return_value = mock_connect_context

        await _verify_database_readiness()


@pytest.mark.asyncio
async def test_verify_database_readiness_reads_revision_inside_run_sync() -> None:
    """Alembic must not use a sync connection after SQLAlchemy leaves run_sync."""
    inside_run_sync = False
    sync_conn = MagicMock()
    migration_context = MagicMock()

    def get_current_revision() -> str:
        assert inside_run_sync, "current revision was read outside run_sync"
        return "head_rev"

    migration_context.get_current_revision.side_effect = get_current_revision

    async def run_sync(callback):
        nonlocal inside_run_sync
        inside_run_sync = True
        try:
            return callback(sync_conn)
        finally:
            inside_run_sync = False

    mock_conn = AsyncMock()
    mock_conn.dialect.name = "postgresql"
    mock_conn.run_sync.side_effect = run_sync

    with (
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock),
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("alembic.config.Config"),
        patch("alembic.script.ScriptDirectory.from_config") as mock_script_dir,
        patch(
            "alembic.runtime.migration.MigrationContext.configure",
            return_value=migration_context,
        ) as configure,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_script_dir.return_value.get_current_head.return_value = "head_rev"
        mock_engine.connect.return_value.__aenter__.return_value = mock_conn

        await _verify_database_readiness()

    configure.assert_called_once_with(sync_conn)


@pytest.mark.asyncio
async def test_handle_schema_and_extensions_disabled() -> None:
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
    ):
        mock_settings.auto_create_schema = False
        await _handle_schema_and_extensions()

    mock_engine.begin.assert_not_called()


@pytest.mark.asyncio
async def test_handle_schema_and_extensions_pgvector_fail() -> None:
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("app.core.lifespan.runtime_flags") as mock_flags,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.auto_create_schema = True
        mock_settings.environment = "testing"
        mock_settings.semantic_search_enabled = False

        mock_conn = AsyncMock()
        mock_conn.dialect.name = "postgresql"
        mock_conn.begin_nested = MagicMock()
        mock_conn.execute.side_effect = DBAPIError(
            None, None, _MissingVectorError("extension fail")
        )

        mock_begin_context = MagicMock()
        mock_begin_context.__aenter__.return_value = mock_conn
        mock_engine.begin.return_value = mock_begin_context

        await _handle_schema_and_extensions()
        mock_flags.disable.assert_called_once_with("semantic_search_enabled")
        (statement,) = mock_conn.execute.await_args.args
        assert str(statement) == "CREATE EXTENSION IF NOT EXISTS vector"
        mock_logger.warning.assert_called_once_with(
            "pgvector unavailable: %s", mock_conn.execute.side_effect
        )


@pytest.mark.asyncio
async def test_handle_schema_and_extensions_sqlite_computed_patch() -> None:
    # SQLite dialect should temporarily remove computed tsvector columns.
    mock_computed = MagicMock()
    mock_computed.sqltext = "to_tsvector('english')"

    mock_column = MagicMock()
    mock_column.computed = mock_computed
    mock_column.nullable = False

    mock_column2 = MagicMock()
    mock_column2.computed = None

    mock_table = MagicMock()
    mock_table.columns = [mock_column, mock_column2]

    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("app.core.lifespan.Base") as mock_base,
    ):
        mock_settings.auto_create_schema = True
        mock_settings.environment = "testing"

        mock_conn = AsyncMock()
        mock_conn.dialect.name = "sqlite"

        mock_begin_context = MagicMock()
        mock_begin_context.__aenter__.return_value = mock_conn
        mock_engine.begin.return_value = mock_begin_context

        mock_base.metadata.tables.values.return_value = [mock_table]

        observed_during_create_all: list[tuple[object | None, bool]] = []

        async def observe_temporary_patch(_create_all: object) -> None:
            observed_during_create_all.append(
                (mock_column.computed, mock_column.nullable)
            )

        mock_conn.run_sync.side_effect = observe_temporary_patch

        await _handle_schema_and_extensions()

        assert observed_during_create_all == [(None, True)]
        assert mock_column.computed is mock_computed
        assert mock_column.nullable is False
        mock_conn.run_sync.assert_called_once_with(mock_base.metadata.create_all)


@pytest.mark.asyncio
async def test_handle_schema_and_extensions_restores_sqlite_metadata_on_failure() -> (
    None
):
    mock_computed = MagicMock()
    mock_computed.sqltext = "to_tsvector('english')"

    mock_column = MagicMock()
    mock_column.computed = mock_computed
    mock_column.nullable = False

    mock_table = MagicMock()
    mock_table.columns = [mock_column]

    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("app.core.lifespan.Base") as mock_base,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.auto_create_schema = True
        mock_settings.environment = "testing"

        mock_conn = AsyncMock()
        mock_conn.dialect.name = "sqlite"
        mock_conn.run_sync.side_effect = SQLAlchemyError("create_all failed")

        mock_begin_context = MagicMock()
        mock_begin_context.__aenter__.return_value = mock_conn
        mock_engine.begin.return_value = mock_begin_context
        mock_base.metadata.tables.values.return_value = [mock_table]

        await _handle_schema_and_extensions()

        assert mock_column.computed is mock_computed
        assert mock_column.nullable is False
        mock_logger.warning.assert_called_once_with(
            "Auto-schema failed: %s", mock_conn.run_sync.side_effect
        )


@pytest.mark.asyncio
async def test_handle_schema_and_extensions_auto_schema_fail() -> None:
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.auto_create_schema = True
        mock_settings.environment = "testing"

        mock_engine.begin.side_effect = SQLAlchemyError("DB error")

        # In testing environment: warning logged, no error raised
        await _handle_schema_and_extensions()
        mock_logger.warning.assert_called_once()

        # In production environment: error raised
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        with pytest.raises(SQLAlchemyError):
            await _handle_schema_and_extensions()


@pytest.mark.asyncio
async def test_validate_di_container() -> None:
    app = FastAPI()
    mock_container = AsyncMock()
    app.state.dishka_container = mock_container

    # 1. Successful validation
    mock_container.get.side_effect = lambda svc_type: MagicMock()
    with patch("app.core.lifespan._logger") as mock_logger:
        await _validate_di_container(app)
        mock_logger.info.assert_called_once()

    # 2. Failed validation (raises in production, warns in testing)
    mock_container.get.side_effect = Exception("Resolution failed")

    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.environment = "testing"
        await _validate_di_container(app)
        mock_logger.warning.assert_called_once()

    with patch("app.core.lifespan.settings") as mock_settings:
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        with pytest.raises(RuntimeError, match="DI container smoke-test FAILED"):
            await _validate_di_container(app)


@pytest.mark.asyncio
async def test_prewarm_jwt_public_key_cache() -> None:
    mock_loop = MagicMock()
    mock_loop.run_in_executor = AsyncMock()

    # Ensure it iterates over keys and calls executor
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("asyncio.get_running_loop", return_value=mock_loop),
        patch("app.auth.security._auth_executor") as mock_executor,
        patch("app.auth.security._get_cached_public_key_pem") as mock_get_pem,
    ):
        mock_settings.jwt_signing_key_registry = {
            "kid1": "PRIVATE KEY data",
            "kid2": "some regular key data",  # won't trigger since it lacks "PRIVATE KEY"
        }

        await _prewarm_jwt_public_key_cache()
        mock_loop.run_in_executor.assert_called_once_with(
            mock_executor, mock_get_pem, "kid1", "PRIVATE KEY data"
        )

    # JWT pre-warm failure logs a warning
    mock_loop.run_in_executor.side_effect = Exception("executor crash")
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("asyncio.get_running_loop", return_value=mock_loop),
        patch("app.core.lifespan._logger") as mock_logger,
        patch("app.auth.security._auth_executor") as mock_executor,
        patch("app.auth.security._get_cached_public_key_pem") as mock_get_pem,
    ):
        mock_settings.environment = "development"
        mock_settings.jwt_signing_key_registry = {"kid1": "PRIVATE KEY data"}
        await _prewarm_jwt_public_key_cache()
        mock_logger.warning.assert_called_once()


@pytest.mark.asyncio
async def test_periodic_scheduler_loop_crashes() -> None:
    # Test that a failing cleanup task logs exception and records metric
    mock_task = MagicMock()
    mock_task.kick = AsyncMock(side_effect=Exception("cleanup crash"))

    with (
        patch("app.core.lifespan._SCHEDULER_STOP") as mock_stop,
        patch("app.core.lifespan._logger") as mock_logger,
        patch("app.core.metrics.record_background_task_error") as mock_metric,
        patch("datetime.datetime") as mock_datetime,
        patch("asyncio.wait_for", new_callable=AsyncMock) as mock_wait_for,
    ):
        # Stop scheduler immediately on the first check to prevent endless loop
        mock_stop.is_set.side_effect = [False, True]

        # Mock datetime to always return the same hour (skip run-once check)
        mock_now = datetime.datetime(2026, 7, 4, 2, 0, 0, tzinfo=datetime.UTC)
        mock_datetime.now.return_value = mock_now

        # Mock wait_for:
        # First call (jitter sleep) raises TimeoutError (normal delay done)
        # Second call (periodic sleep) returns True (signals stop)
        mock_wait_for.side_effect = [TimeoutError(), True]

        with (
            patch("app.tasks.cleanups.cleanup_stories_task", mock_task),
            patch("app.core.lifespan.random.uniform", return_value=0.0),
        ):  # avoid jitter delay
            await _periodic_scheduler_loop()

        mock_logger.exception.assert_called_once()
        mock_metric.assert_called_once_with(type(mock_task).__name__)


@pytest.mark.asyncio
async def test_periodic_scheduler_loop_jitter_stop() -> None:
    # Initial sleep_or_stop returns True (signals early stop)
    with patch("asyncio.wait_for", new_callable=AsyncMock) as mock_wait_for:

        async def stop_immediately(awaitable, timeout=None):
            # This fake returns before asyncio.wait_for can consume Event.wait().
            awaitable.close()
            return True

        mock_wait_for.side_effect = stop_immediately
        with patch("app.core.lifespan.random.uniform", return_value=0.0):
            await _periodic_scheduler_loop()

    assert mock_wait_for.await_args.kwargs["timeout"] == 0.0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("hour", "iterations", "extra_tasks"),
    [
        (6, 1, {"cleanup_sessions_task"}),
        (
            2,
            2,
            {
                "cleanup_notifications_task",
                "cleanup_dead_letter_jobs_task",
                "cleanup_privacy_artifacts_task",
                "cleanup_event_images_task",
            },
        ),
        (3, 1, set()),
    ],
)
async def test_periodic_scheduler_loop_hours(
    hour: int, iterations: int, extra_tasks: set[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.tasks import cleanups

    always = {
        "cleanup_stories_task",
        "cleanup_password_reset_tokens_task",
        "cleanup_email_change_tokens_task",
        "cleanup_mfa_challenges_task",
        "refresh_business_gauges_task",
    }
    optional = {
        "cleanup_sessions_task",
        "cleanup_notifications_task",
        "cleanup_dead_letter_jobs_task",
        "cleanup_privacy_artifacts_task",
        "cleanup_event_images_task",
    }
    tasks = {name: MagicMock(kick=AsyncMock()) for name in always | optional}
    for name, task in tasks.items():
        monkeypatch.setattr(cleanups, name, task)

    now = datetime.datetime(2026, 7, 4, hour, 0, tzinfo=datetime.UTC)
    timeouts = []

    async def elapse(awaitable, timeout=None):
        timeouts.append(timeout)
        awaitable.close()
        raise TimeoutError

    with (
        patch("app.core.lifespan._SCHEDULER_STOP") as mock_stop,
        patch("datetime.datetime") as mock_datetime,
        patch("asyncio.wait_for", elapse),
        patch("app.core.lifespan.random.uniform", return_value=0.0),
    ):
        mock_stop.is_set.side_effect = [False] * iterations + [True]
        mock_datetime.now.return_value = now
        await _periodic_scheduler_loop()

    assert timeouts == [0.0] + [3600] * iterations
    for name, task in tasks.items():
        if name in always | extra_tasks:
            task.kick.assert_awaited_once_with()
        else:
            task.kick.assert_not_awaited()


@pytest.mark.asyncio
async def test_startup_background_workers_production() -> None:
    app = FastAPI()
    # Do not set app.state.background_tasks to cover hasattr check and creation branch
    mock_container = AsyncMock()
    app.state.dishka_container = mock_container

    # Mock OutboxWorker and NatsTaskBroker as AsyncMocks
    mock_outbox = AsyncMock()
    mock_nats = AsyncMock()
    mock_nats.is_connected = True

    async def container_get_mock(svc_type):
        if svc_type == OutboxWorker:
            return mock_outbox
        from app.core.nats_broker import NatsTaskBroker

        if svc_type == NatsTaskBroker:
            return mock_nats
        return MagicMock()

    mock_container.get.side_effect = container_get_mock

    # 1. Success path (NATS connected)
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.ensure_partitions_exist", new_callable=AsyncMock),
        patch(
            "app.core.lifespan.start_partition_management_scheduler",
            new_callable=AsyncMock,
        ) as mock_sched,
    ):
        mock_settings.environment = "production"
        mock_settings.partition_management_enabled = True
        mock_settings.partition_management_interval_seconds = 3600
        # ``settings`` is a MagicMock, so every unset boolean reads truthy.
        # State the outbox choice explicitly: polling on, CDC off.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_sched.return_value = AsyncMock()

        await _startup_background_workers(app)

        # Background tasks set should contain: periodic_scheduler, outbox_worker, nats_worker
        task_names = {t.get_name() for t in app.state.background_tasks}
        assert "periodic_scheduler" in task_names
        assert "outbox_worker" in task_names
        assert "nats_worker" in task_names
        assert hasattr(app.state, "partition_stopper")

        # Clean up tasks
        for t in app.state.background_tasks:
            t.cancel()
        await asyncio.gather(*app.state.background_tasks, return_exceptions=True)

    # 2. Success path (NATS not connected)
    app2 = FastAPI()
    app2.state.dishka_container = mock_container
    mock_nats.is_connected = False
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.ensure_partitions_exist", new_callable=AsyncMock),
        patch(
            "app.core.lifespan.start_partition_management_scheduler",
            new_callable=AsyncMock,
        ) as mock_sched,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_settings.partition_management_enabled = True
        mock_sched.return_value = AsyncMock()

        await _startup_background_workers(app2)

        task_names = {t.get_name() for t in app2.state.background_tasks}
        assert "periodic_scheduler" in task_names
        assert "outbox_worker" in task_names
        assert "nats_worker" in task_names

        # Clean up tasks
        for t in app2.state.background_tasks:
            t.cancel()
        await asyncio.gather(*app2.state.background_tasks, return_exceptions=True)

    # 3. Fail path in partition manager
    app3 = FastAPI()
    app3.state.background_tasks = set()
    app3.state.dishka_container = mock_container
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch(
            "app.core.lifespan.ensure_partitions_exist",
            side_effect=Exception("partitions fail"),
        ),
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_settings.partition_management_enabled = True

        await _startup_background_workers(app3)
        mock_logger.warning.assert_called_once()

        for t in app3.state.background_tasks:
            t.cancel()
        await asyncio.gather(*app3.state.background_tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_lifespan_context_manager() -> None:
    app = FastAPI()

    # Mock all the initialization stages to isolate lifespan context manager
    with (
        patch(
            "app.core.lifespan._startup_database_and_di", new_callable=AsyncMock
        ) as mock_db_di,
        patch(
            "app.core.lifespan._startup_websocket_and_flags", new_callable=AsyncMock
        ) as mock_ws_flags,
        patch(
            "app.core.lifespan._validate_di_container", new_callable=AsyncMock
        ) as mock_di_val,
        patch(
            "app.core.lifespan._verify_database_readiness", new_callable=AsyncMock
        ) as mock_db_ready,
        patch(
            "app.core.lifespan._handle_schema_and_extensions", new_callable=AsyncMock
        ) as mock_schema,
        patch(
            "app.core.lifespan._startup_background_workers", new_callable=AsyncMock
        ) as mock_workers,
        patch("app.core.ratelimit.start_memory_cleanup_task") as mock_ratelimit_start,
        patch(
            "app.core.lifespan.warm_cache", new_callable=AsyncMock
        ) as mock_warm_cache,
        patch(
            "app.core.lifespan._prewarm_jwt_public_key_cache", new_callable=AsyncMock
        ) as mock_prewarm,
        patch(
            "app.core.lifespan._shutdown_subsystems", new_callable=AsyncMock
        ) as mock_shutdown,
        patch("app.core.lifespan.settings") as mock_settings,
    ):
        mock_settings.environment = "production"
        mock_settings.smtp_host = "relay.invalid"
        mock_settings.smtp_port = 587
        mock_settings.smtp_security = "starttls"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False

        async with lifespan(app):
            # Lifespan context entered
            mock_db_di.assert_awaited_once_with(app)
            mock_ws_flags.assert_awaited_once_with(app)
            mock_di_val.assert_awaited_once_with(app)
            mock_db_ready.assert_awaited_once()
            mock_schema.assert_awaited_once()
            mock_workers.assert_awaited_once_with(app)
            mock_ratelimit_start.assert_called_once()
            mock_warm_cache.assert_awaited_once()
            mock_prewarm.assert_awaited_once()
            mock_shutdown.assert_not_called()

        # Lifespan context exited
        mock_shutdown.assert_awaited_once_with(app)

    # Lifespan hot-reload registered check bypass, warm_cache fails, prewarm fails
    with (
        patch("app.core.lifespan._startup_database_and_di", new_callable=AsyncMock),
        patch("app.core.lifespan._startup_websocket_and_flags", new_callable=AsyncMock),
        patch("app.core.lifespan._validate_di_container", new_callable=AsyncMock),
        patch("app.core.lifespan._verify_database_readiness", new_callable=AsyncMock),
        patch(
            "app.core.lifespan._handle_schema_and_extensions", new_callable=AsyncMock
        ),
        patch("app.core.lifespan._startup_background_workers", new_callable=AsyncMock),
        patch("app.core.ratelimit.start_memory_cleanup_task"),
        patch("app.core.lifespan.warm_cache", side_effect=Exception("warm fail")),
        patch(
            "app.core.lifespan._prewarm_jwt_public_key_cache",
            side_effect=RuntimeError("prewarm fail"),
        ),
        patch("app.core.lifespan._shutdown_subsystems", new_callable=AsyncMock),
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.environment = "development"
        mock_settings.smtp_host = "relay.invalid"
        mock_settings.smtp_port = 587
        mock_settings.smtp_security = "starttls"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False

        # Force registration flag to be True
        import app.core.lifespan as lifespan_module

        lifespan_module._LISTENERS_REGISTERED = True

        async with lifespan(app):
            pass

        # Check logs warn on failures
        assert mock_logger.warning.call_count >= 2


@pytest.mark.asyncio
async def test_shutdown_subsystems() -> None:
    app = FastAPI()
    mock_container = AsyncMock()
    app.state.dishka_container = mock_container

    # Create actual background tasks to prevent gather TypeError
    async def dummy_coro():
        await asyncio.sleep(1)

    task1 = asyncio.create_task(dummy_coro())
    task2 = asyncio.create_task(dummy_coro())
    app.state.background_tasks = {task1, task2}
    # An embedded CDC worker must be asked to stop, closing its replication slot.
    cdc_worker = AsyncMock()
    app.state.cdc_outbox_worker = cdc_worker

    # Mock partition stopper
    mock_stopper = AsyncMock()
    app.state.partition_stopper = mock_stopper

    try:
        with (
            patch("app.api.health.set_shutdown_flag") as mock_probe,
            patch("app.core.lifespan._SCHEDULER_STOP") as mock_stop_event,
            patch(
                "app.api.ws.presence.stop_presence_pubsub", new_callable=AsyncMock
            ) as mock_presence,
            patch("app.core.lifespan.webpush.cleanup") as mock_webpush,
            patch(
                "app.core.lifespan.shutdown_cache", new_callable=AsyncMock
            ) as mock_cache,
            patch(
                "app.core.feature_flags.shutdown_feature_flags", new_callable=AsyncMock
            ) as mock_flags,
            patch(
                "app.core.ratelimit.stop_memory_cleanup_task", new_callable=AsyncMock
            ) as mock_ratelimit,
            patch(
                "app.core.spicedb.close_global_spicedb_channel", new_callable=AsyncMock
            ) as mock_spicedb,
            patch("app.core.lifespan.shutdown_observability") as mock_otel,
            patch("app.services.geolocation.shutdown_geolocation_service") as mock_geo,
            patch(
                "app.auth.security.close_hibp_client", new_callable=AsyncMock
            ) as mock_hibp,
        ):
            await _shutdown_subsystems(app)

            mock_probe.assert_called_once()
            mock_stop_event.set.assert_called_once()
            cdc_worker.stop.assert_awaited_once_with()

            assert task1.cancelled()
            assert task2.cancelled()

            mock_container.close.assert_awaited_once()
            assert app.state._dishka_container_closed is True
            mock_presence.assert_awaited_once()
            mock_webpush.assert_called_once()
            mock_cache.assert_awaited_once()
            mock_stopper.assert_awaited_once()
            mock_flags.assert_awaited_once()
            mock_ratelimit.assert_awaited_once()
            mock_spicedb.assert_awaited_once()
            mock_otel.assert_called_once()
            mock_geo.assert_called_once()
            mock_hibp.assert_awaited_once()
    finally:
        # Clean up tasks
        task1.cancel()
        task2.cancel()
        await asyncio.gather(task1, task2, return_exceptions=True)

    # Teardown branches: no background tasks, no partition stopper
    app_empty = FastAPI()
    app_empty.state.dishka_container = mock_container

    with (
        patch("app.api.health.set_shutdown_flag"),
        patch("app.core.lifespan._SCHEDULER_STOP"),
        patch("app.api.ws.presence.stop_presence_pubsub", new_callable=AsyncMock),
        patch("app.core.lifespan.webpush.cleanup"),
        patch("app.core.lifespan.shutdown_cache", new_callable=AsyncMock),
        patch("app.core.feature_flags.shutdown_feature_flags", new_callable=AsyncMock),
        patch("app.core.ratelimit.stop_memory_cleanup_task", new_callable=AsyncMock),
        patch("app.core.spicedb.close_global_spicedb_channel", new_callable=AsyncMock),
        patch("app.core.lifespan.shutdown_observability"),
        patch("app.services.geolocation.shutdown_geolocation_service"),
        patch("app.auth.security.close_hibp_client", new_callable=AsyncMock),
    ):
        await _shutdown_subsystems(app_empty)
        # Should complete without error when optional attrs are missing


@pytest.mark.asyncio
async def test_lifespan_edge_cases_coverage() -> None:
    from unittest.mock import AsyncMock, MagicMock, patch

    import pytest
    from fastapi import FastAPI

    from app.core.lifespan import (
        _handle_schema_and_extensions,
        _startup_background_workers,
        _validate_di_container,
        _verify_database_readiness,
        lifespan,
    )

    app = FastAPI()

    # 2. _verify_database_readiness wait_db timeout/failure in production env
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.wait_db", side_effect=TimeoutError("DB Timeout")),
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        with pytest.raises(TimeoutError):
            await _verify_database_readiness()

    # 3. _verify_database_readiness Alembic mismatch or error in production env
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock),
        patch("app.core.lifespan.engine") as mock_engine,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_conn = AsyncMock()
        mock_engine.connect.return_value.__aenter__.return_value = mock_conn
        mock_conn.dialect.name = "postgresql"
        mock_conn.run_sync.side_effect = RuntimeError("Alembic error")

        with (
            patch("alembic.config.Config"),
            patch("alembic.script.ScriptDirectory.from_config") as mock_dir,
        ):
            mock_dir.return_value.get_current_head.return_value = "head_rev"
            with pytest.raises(RuntimeError, match="Alembic error"):
                await _verify_database_readiness()

    # 4. _verify_database_readiness Alembic mismatch current != head
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock),
        patch("app.core.lifespan.engine") as mock_engine,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_conn = AsyncMock()
        mock_engine.connect.return_value.__aenter__.return_value = mock_conn
        mock_conn.dialect.name = "postgresql"
        mock_conn.run_sync.return_value = "current_rev"

        with (
            patch("alembic.config.Config"),
            patch("alembic.script.ScriptDirectory.from_config") as mock_dir,
        ):
            mock_dir.return_value.get_current_head.return_value = "head_rev"
            with pytest.raises(RuntimeError, match="DB schema mismatch"):
                await _verify_database_readiness()

    # 5. pgvector unavailable with semantic search already disabled
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("app.core.lifespan.runtime_flags") as mock_flags,
    ):
        mock_settings.auto_create_schema = True
        mock_settings.environment = "development"
        mock_settings.semantic_search_enabled = False
        mock_conn = AsyncMock()
        mock_engine.begin.return_value.__aenter__.return_value = mock_conn
        mock_conn.dialect.name = "postgresql"
        mock_conn.begin_nested = MagicMock()
        mock_conn.execute.side_effect = DBAPIError(
            None, None, _MissingVectorError("extension unavailable")
        )

        await _handle_schema_and_extensions()
        mock_flags.disable.assert_called_once_with("semantic_search_enabled")

    # 6. auto_schema failed raises exception in production env
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
    ):
        mock_settings.auto_create_schema = True
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_engine.begin.side_effect = RuntimeError("DB fail")
        with pytest.raises(RuntimeError, match="DB fail"):
            await _handle_schema_and_extensions()

    # 7. DI container validation fail raises in production env
    with patch("app.core.lifespan.settings") as mock_settings:
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_app = MagicMock()
        mock_container = AsyncMock()
        mock_app.state.dishka_container = mock_container
        mock_container.get.side_effect = Exception("DI Failure")

        with pytest.raises(RuntimeError, match="DI container smoke-test FAILED"):
            await _validate_di_container(mock_app)

    # 8. Partition management init fails warns in logs
    class MockState:
        def __init__(self):
            self.background_tasks = set()

    class MockApp:
        state = MockState()

    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch(
            "app.core.lifespan.ensure_partitions_exist",
            side_effect=Exception("Partition error"),
        ),
    ):
        mock_settings.environment = "testing"
        mock_settings.partition_management_enabled = True
        mock_app = MockApp()
        mock_settings.embedded_cdc_outbox_worker_enabled = False

        await _startup_background_workers(mock_app)
        assert not hasattr(mock_app.state, "partition_stopper")

    # 9. lifespan catch error in _prewarm_jwt_public_key_cache
    with (
        patch("app.core.lifespan._startup_database_and_di", new_callable=AsyncMock),
        patch("app.core.lifespan._startup_websocket_and_flags", new_callable=AsyncMock),
        patch("app.core.lifespan._validate_di_container", new_callable=AsyncMock),
        patch("app.core.lifespan._verify_database_readiness", new_callable=AsyncMock),
        patch(
            "app.core.lifespan._handle_schema_and_extensions", new_callable=AsyncMock
        ),
        patch("app.core.lifespan._startup_background_workers", new_callable=AsyncMock),
        patch("app.core.ratelimit.start_memory_cleanup_task"),
        patch("app.core.lifespan.warm_cache", new_callable=AsyncMock),
        patch(
            "app.core.lifespan._prewarm_jwt_public_key_cache",
            side_effect=RuntimeError("Prewarm fail"),
        ),
        patch("app.core.lifespan._shutdown_subsystems", new_callable=AsyncMock),
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.environment = "development"
        mock_settings.smtp_host = "relay.invalid"
        mock_settings.smtp_port = 587
        mock_settings.smtp_security = "starttls"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        async with lifespan(app):
            pass
        mock_logger.warning.assert_called_with(
            "JWT public key pre-warm failed: %s", mock_logger.warning.call_args[0][1]
        )


@pytest.mark.asyncio
async def test_periodic_scheduler_loop_execution() -> None:
    from unittest.mock import AsyncMock, MagicMock, patch

    from app.core.lifespan import _SCHEDULER_STOP, _periodic_scheduler_loop

    # Reset scheduler stop event
    _SCHEDULER_STOP.clear()

    # Create a mock task that raises an exception when kicked
    mock_task = MagicMock()

    # We want to set the stop event inside the kick so the loop terminates immediately
    async def mock_kick():
        _SCHEDULER_STOP.set()
        raise Exception("Mock cleanup failure")

    mock_task.kick = mock_kick

    # Patch cleanups imported inside the function
    with (
        patch("random.uniform", return_value=0.0),
        patch("app.tasks.cleanups.cleanup_stories_task", mock_task),
        patch("app.tasks.cleanups.cleanup_password_reset_tokens_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_email_change_tokens_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_mfa_challenges_task", AsyncMock()),
        patch("app.tasks.cleanups.refresh_business_gauges_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_sessions_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_notifications_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_dead_letter_jobs_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_privacy_artifacts_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_event_images_task", AsyncMock()),
        patch("app.core.metrics.record_background_task_error") as mock_record,
    ):
        await _periodic_scheduler_loop()
        mock_record.assert_called_once_with("MagicMock")

    # Test initial jitter stop requested branch
    _SCHEDULER_STOP.clear()
    with (
        patch("random.uniform", return_value=10.0),
        patch("app.core.lifespan._SCHEDULER_STOP.wait", new_callable=AsyncMock),
    ):
        # Trigger stop requested by setting event
        _SCHEDULER_STOP.set()
        await _periodic_scheduler_loop()


@pytest.mark.asyncio
async def test_prewarm_jwt_public_key_cache_error() -> None:
    from unittest.mock import AsyncMock, patch

    from app.core.lifespan import _prewarm_jwt_public_key_cache

    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("asyncio.get_running_loop") as mock_loop,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.environment = "development"
        mock_settings.jwt_signing_key_registry = {"kid1": "PRIVATE KEY data"}
        mock_loop.return_value.run_in_executor = AsyncMock(
            side_effect=Exception("Prewarm executor error")
        )

        await _prewarm_jwt_public_key_cache()
        mock_logger.warning.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("environment", ["production", "staging"])
async def test_prewarm_rejects_unparsable_private_key_outside_development(
    environment: str,
) -> None:
    from app.core.lifespan import _prewarm_jwt_public_key_cache

    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("asyncio.get_running_loop") as mock_loop,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.environment = environment
        mock_settings.jwt_signing_key_registry = {"kid1": "PRIVATE KEY data"}
        mock_loop.return_value.run_in_executor = AsyncMock(
            side_effect=ValueError("Could not deserialize key data")
        )

        with pytest.raises(RuntimeError, match=r"kid1.*not a usable RSA private key"):
            await _prewarm_jwt_public_key_cache()

    mock_logger.warning.assert_not_called()


@pytest.mark.asyncio
async def test_prewarm_resolves_the_active_signing_key() -> None:
    from app.core.lifespan import _prewarm_jwt_public_key_cache

    class _Settings:
        environment = "production"

        @property
        def jwt_signing_key_registry(self) -> dict[str, str]:
            return {"kid1": "hmac-key-material"}

        @property
        def jwt_signing_active_secret(self) -> str:
            raise RuntimeError(
                "JWT_ACTIVE_KID must match one of the configured JWT_SIGNING_KEYS"
            )

    with (
        patch("app.core.lifespan.settings", _Settings()),
        pytest.raises(RuntimeError, match="JWT_ACTIVE_KID"),
    ):
        await _prewarm_jwt_public_key_cache()


@pytest.mark.asyncio
async def test_startup_background_workers_partition_disabled() -> None:
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.ensure_partitions_exist") as ensure_partitions,
        patch(
            "app.core.lifespan.start_partition_management_scheduler"
        ) as start_partition_scheduler,
    ):
        mock_settings.environment = "testing"
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_settings.partition_management_enabled = False
        mock_app = FastAPI()
        mock_app.state.dishka_container = AsyncMock()

        await _startup_background_workers(mock_app)

    assert mock_app.state.background_tasks == set()
    ensure_partitions.assert_not_awaited()
    start_partition_scheduler.assert_not_awaited()
    mock_app.state.dishka_container.get.assert_not_awaited()


@pytest.mark.asyncio
async def test_startup_background_workers_can_disable_embedded_outbox() -> None:
    app = FastAPI()
    app.state.dishka_container = AsyncMock()
    mock_nats = AsyncMock()
    mock_nats.is_connected = False

    async def container_get_mock(svc_type):
        from app.core.nats_broker import NatsTaskBroker

        if svc_type == OutboxWorker:
            pytest.fail("embedded OutboxWorker must not be resolved when disabled")
        if svc_type == NatsTaskBroker:
            return mock_nats
        return MagicMock()

    app.state.dishka_container.get.side_effect = container_get_mock

    with (
        patch("app.core.lifespan.settings") as mock_settings,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_settings.embedded_outbox_worker_enabled = False
        mock_settings.partition_management_enabled = False

        await _startup_background_workers(app)

    task_names = {task.get_name() for task in app.state.background_tasks}
    assert "outbox_worker" not in task_names

    for task in app.state.background_tasks:
        task.cancel()
    await asyncio.gather(*app.state.background_tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_startup_background_workers_production_env() -> None:
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.ensure_partitions_exist", new_callable=AsyncMock),
        patch(
            "app.core.lifespan.start_partition_management_scheduler",
            new_callable=AsyncMock,
        ) as mock_scheduler,
    ):
        mock_settings.environment = "production"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_settings.partition_management_enabled = True
        mock_app = MagicMock()
        mock_app.state = MagicMock()
        mock_app.state.dishka_container = AsyncMock()
        mock_stopper = AsyncMock()
        mock_scheduler.return_value = mock_stopper

        await _startup_background_workers(mock_app)
        assert mock_app.state.partition_stopper == mock_stopper


@pytest.mark.asyncio
async def test_periodic_scheduler_loop_immediate_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    scheduler_stop = asyncio.Event()
    monkeypatch.setattr("app.core.lifespan._SCHEDULER_STOP", scheduler_stop)

    orig_wait_for = asyncio.wait_for
    timeouts = []

    async def mock_wait_for(fut, timeout=None):
        timeouts.append(timeout)
        if timeout == 0.0:
            fut.close()
            raise TimeoutError()
        return await orig_wait_for(fut, timeout)

    with (
        patch("random.uniform", return_value=0.0),
        patch("asyncio.wait_for", mock_wait_for),
        patch("app.tasks.cleanups.cleanup_stories_task") as cleanup_stories,
    ):
        cleanup_stories.kick = AsyncMock()
        scheduler_stop.set()
        await _periodic_scheduler_loop()

    assert timeouts == [0.0]
    cleanup_stories.kick.assert_not_awaited()


@pytest.mark.asyncio
async def test_periodic_scheduler_loop_all_hours(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _SCHEDULER_STOP = asyncio.Event()
    monkeypatch.setattr("app.core.lifespan._SCHEDULER_STOP", _SCHEDULER_STOP)
    mock_task = MagicMock()

    async def mock_kick():
        _SCHEDULER_STOP.set()

    mock_task.kick = AsyncMock(side_effect=mock_kick)

    mock_dt = MagicMock()
    mock_dt.now.return_value = datetime.datetime(2026, 1, 1, 2, 0, tzinfo=datetime.UTC)

    mock_dt_6 = MagicMock()
    mock_dt_6.now.return_value = datetime.datetime(
        2026, 1, 1, 6, 0, tzinfo=datetime.UTC
    )

    orig_wait_for = asyncio.wait_for

    async def mock_wait_for(fut, timeout=None):
        if timeout == 0.0 or timeout == 3600:
            fut.close()
            raise TimeoutError()
        return await orig_wait_for(fut, timeout)

    _SCHEDULER_STOP.clear()
    with (
        patch("random.uniform", return_value=0.0),
        patch("asyncio.wait_for", mock_wait_for),
        patch("datetime.datetime", mock_dt),
        patch("app.tasks.cleanups.cleanup_stories_task", mock_task),
        patch("app.tasks.cleanups.cleanup_password_reset_tokens_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_email_change_tokens_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_mfa_challenges_task", AsyncMock()),
        patch("app.tasks.cleanups.refresh_business_gauges_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_sessions_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_notifications_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_dead_letter_jobs_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_privacy_artifacts_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_event_images_task", AsyncMock()),
    ):
        await _periodic_scheduler_loop()
    mock_task.kick.assert_awaited_once_with()
    assert _SCHEDULER_STOP.is_set()

    _SCHEDULER_STOP.clear()
    mock_task.kick.reset_mock()
    with (
        patch("random.uniform", return_value=0.0),
        patch("asyncio.wait_for", mock_wait_for),
        patch("datetime.datetime", mock_dt_6),
        patch("app.tasks.cleanups.cleanup_stories_task", mock_task),
        patch("app.tasks.cleanups.cleanup_password_reset_tokens_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_email_change_tokens_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_mfa_challenges_task", AsyncMock()),
        patch("app.tasks.cleanups.refresh_business_gauges_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_sessions_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_notifications_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_dead_letter_jobs_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_privacy_artifacts_task", AsyncMock()),
        patch("app.tasks.cleanups.cleanup_event_images_task", AsyncMock()),
    ):
        await _periodic_scheduler_loop()
    mock_task.kick.assert_awaited_once_with()
    assert _SCHEDULER_STOP.is_set()


@pytest.mark.asyncio
async def test_lifespan_warm_cache_production() -> None:
    with (
        patch("app.core.lifespan._startup_database_and_di", new_callable=AsyncMock),
        patch("app.core.lifespan._startup_websocket_and_flags", new_callable=AsyncMock),
        patch("app.core.lifespan._validate_di_container", new_callable=AsyncMock),
        patch("app.core.lifespan._verify_database_readiness", new_callable=AsyncMock),
        patch(
            "app.core.lifespan._handle_schema_and_extensions", new_callable=AsyncMock
        ),
        patch("app.core.lifespan._startup_background_workers", new_callable=AsyncMock),
        patch("app.core.ratelimit.start_memory_cleanup_task"),
        patch(
            "app.core.lifespan._prewarm_jwt_public_key_cache", new_callable=AsyncMock
        ),
        patch("app.core.lifespan._shutdown_subsystems", new_callable=AsyncMock),
        patch("app.core.lifespan.warm_cache", new_callable=AsyncMock) as mock_warm,
        patch("app.core.lifespan.settings") as mock_settings,
    ):
        mock_settings.environment = "production"
        mock_settings.smtp_host = "relay.invalid"
        mock_settings.smtp_port = 587
        mock_settings.smtp_security = "starttls"
        # ``settings`` is a MagicMock, so every unset boolean reads
        # truthy. State the outbox choice explicitly.
        mock_settings.embedded_outbox_worker_enabled = True
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        app = FastAPI()
        async with lifespan(app):
            pass
        mock_warm.assert_called_once()


@pytest.mark.asyncio
async def test_lifespan_warm_cache_testing() -> None:
    with (
        patch("app.core.lifespan._startup_database_and_di", new_callable=AsyncMock),
        patch("app.core.lifespan._startup_websocket_and_flags", new_callable=AsyncMock),
        patch("app.core.lifespan._validate_di_container", new_callable=AsyncMock),
        patch("app.core.lifespan._verify_database_readiness", new_callable=AsyncMock),
        patch(
            "app.core.lifespan._handle_schema_and_extensions", new_callable=AsyncMock
        ),
        patch("app.core.lifespan._startup_background_workers", new_callable=AsyncMock),
        patch("app.core.ratelimit.start_memory_cleanup_task"),
        patch(
            "app.core.lifespan._prewarm_jwt_public_key_cache", new_callable=AsyncMock
        ),
        patch("app.core.lifespan._shutdown_subsystems", new_callable=AsyncMock),
        patch("app.core.lifespan.warm_cache", new_callable=AsyncMock) as mock_warm,
        patch("app.core.lifespan.settings") as mock_settings,
    ):
        mock_settings.environment = "testing"
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        app = FastAPI()
        async with lifespan(app):
            pass
        mock_warm.assert_not_called()


@pytest.mark.asyncio
async def test_startup_skips_partition_scheduler_without_ddl_authority() -> None:
    """A runtime login that cannot create tables starts no partition scheduler."""
    app = FastAPI()
    app.state.dishka_container = AsyncMock()
    mock_nats = AsyncMock()
    mock_nats.is_connected = False

    async def container_get_mock(svc_type):
        from app.core.nats_broker import NatsTaskBroker

        if svc_type == NatsTaskBroker:
            return mock_nats
        return MagicMock()

    app.state.dishka_container.get.side_effect = container_get_mock

    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch(
            "app.core.lifespan.ensure_partitions_exist",
            new_callable=AsyncMock,
            return_value=False,
        ) as mock_ensure,
        patch(
            "app.core.lifespan.start_partition_management_scheduler",
            new_callable=AsyncMock,
        ) as mock_scheduler,
    ):
        mock_settings.environment = "production"
        mock_settings.embedded_outbox_worker_enabled = False
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_settings.partition_management_enabled = True
        mock_settings.app_process_role = "worker"

        await _startup_background_workers(app)

        mock_ensure.assert_awaited_once_with()
        assert not hasattr(app.state, "partition_stopper")
        mock_scheduler.assert_not_called()

        for task in app.state.background_tasks:
            task.cancel()
        await asyncio.gather(*app.state.background_tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_startup_background_workers_partition_enabled_testing_env() -> None:
    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.ensure_partitions_exist", new_callable=AsyncMock),
        patch(
            "app.core.lifespan.start_partition_management_scheduler",
            new_callable=AsyncMock,
        ) as mock_scheduler,
    ):
        mock_settings.environment = "testing"
        mock_settings.embedded_cdc_outbox_worker_enabled = False
        mock_settings.partition_management_enabled = True

        class MockState:
            pass

        mock_app = MagicMock()
        mock_app.state = MockState()

        await _startup_background_workers(mock_app)
        assert not hasattr(mock_app.state, "partition_stopper")
        mock_scheduler.assert_not_called()


@pytest.mark.asyncio
async def test_lifespan_rejects_unsupported_cdc_before_startup_resources() -> None:
    app = FastAPI()
    with (
        patch("app.core.lifespan.settings") as settings,
        patch("app.core.lifespan._SCHEDULER_STOP") as scheduler_stop,
        patch("app.core.lifespan._reset_closed_dishka_container") as reset,
        patch("app.core.lifespan._startup_database_and_di", new=AsyncMock()) as startup,
    ):
        settings.embedded_cdc_outbox_worker_enabled = True

        with pytest.raises(RuntimeError, match="CDC outbox transport is unsupported"):
            async with lifespan(app):
                pytest.fail("unsupported CDC must not enter the lifespan")

        scheduler_stop.clear.assert_not_called()
        reset.assert_not_called()
        startup.assert_not_awaited()


def _jwt_lifespan_settings(environment: str, key_path: str) -> object:
    """Real JWT registry logic behind the few startup attributes lifespan reads."""
    from app.core.config.mixins.jwt_settings import JwtSettingsMixin

    return type(
        "JwtLifespanConfig",
        (JwtSettingsMixin,),
        {
            "jwt_signing_keys": "",
            "jwt_active_kid": None,
            "algorithm": "RS256",
            "jwt_private_key_path": key_path,
            "secret_key": secrets.token_urlsafe(48),
            "environment": environment,
            "embedded_cdc_outbox_worker_enabled": False,
            "smtp_host": "relay.invalid",
            "smtp_port": 587,
        },
    )()


@pytest.mark.asyncio
@pytest.mark.parametrize("environment", ["production", "staging"])
async def test_lifespan_aborts_when_jwt_key_is_unreadable_outside_development(
    environment: str, tmp_path
) -> None:
    config = _jwt_lifespan_settings(environment, str(tmp_path / "missing.pem"))
    with (
        patch("app.core.lifespan.settings", config),
        patch("app.core.lifespan.validate_api_smtp_configuration"),
        patch("app.core.lifespan._reset_closed_dishka_container") as reset,
        patch("app.core.lifespan._startup_database_and_di", new=AsyncMock()) as startup,
        patch("app.core.lifespan._shutdown_subsystems", new=AsyncMock()),
    ):
        with pytest.raises(RuntimeError, match="Failed to load JWT_PRIVATE_KEY_PATH"):
            async with lifespan(FastAPI()):
                pytest.fail("an unusable signing key must not enter the lifespan")

        reset.assert_not_called()
        startup.assert_not_awaited()


@pytest.mark.asyncio
async def test_lifespan_aborts_when_jwt_key_is_not_a_private_key_outside_development(
    tmp_path,
) -> None:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa

    # Valid PEM framing around a corrupted DER body.
    generated = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    lines = (
        generated.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        .decode("ascii")
        .splitlines()
    )
    lines[1] = "A" * len(lines[1])
    key_file = tmp_path / "jwt.pem"
    key_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
    config = _jwt_lifespan_settings("production", str(key_file))
    with (
        patch("app.core.lifespan.settings", config),
        patch("app.core.lifespan.validate_api_smtp_configuration"),
        patch("app.core.lifespan._startup_database_and_di", new=AsyncMock()) as startup,
        patch("app.core.lifespan._shutdown_subsystems", new=AsyncMock()),
    ):
        with pytest.raises(RuntimeError, match="not a usable RSA private key"):
            async with lifespan(FastAPI()):
                pytest.fail("an unparsable signing key must not enter the lifespan")

        startup.assert_not_awaited()


@pytest.mark.asyncio
async def test_lifespan_starts_in_development_when_jwt_key_file_is_missing(
    tmp_path,
) -> None:
    config = _jwt_lifespan_settings("development", str(tmp_path / "missing.pem"))
    app = FastAPI()
    startup = AsyncMock()
    shutdown = AsyncMock()
    with (
        patch("app.core.lifespan.settings", config),
        patch("app.core.lifespan.validate_api_smtp_configuration"),
        patch("app.core.lifespan._reset_closed_dishka_container"),
        patch("app.core.lifespan._startup_database_and_di", new=startup),
        patch("app.core.lifespan._startup_websocket_and_flags", new=AsyncMock()),
        patch("app.core.lifespan._validate_di_container", new=AsyncMock()),
        patch("app.core.lifespan._verify_database_readiness", new=AsyncMock()),
        patch("app.core.lifespan._handle_schema_and_extensions", new=AsyncMock()),
        patch("app.core.lifespan._startup_background_workers", new=AsyncMock()),
        patch("app.core.lifespan.register_event_listeners", new=AsyncMock()),
        patch("app.core.ratelimit.start_memory_cleanup_task"),
        patch("app.core.lifespan.warm_cache", new=AsyncMock()),
        patch("app.core.lifespan._shutdown_subsystems", new=shutdown),
        patch("app.core.lifespan._logger") as logger,
    ):
        async with lifespan(app):
            # Startup ran to completion: the missing key did not stop it.
            startup.assert_awaited_once_with(app)
            shutdown.assert_not_awaited()

        shutdown.assert_awaited_once_with(app)

    # Development falls back to the local secret instead of a key file, and the
    # pre-warm has no private key to derive, so lifespan itself stays silent.
    assert config.jwt_signing_key_registry == {"primary": config.secret_key}
    logger.warning.assert_not_called()


@pytest.mark.asyncio
async def test_cdc_outbox_worker_replaces_the_polling_worker_when_enabled() -> None:
    """CDC and polling deliver the same events, so only one may run.

    ``embedded_outbox_worker_enabled`` defaults to ``True``, so enabling CDC
    without suppressing polling would publish every DomainEvent to the same
    JetStream stream twice.
    """

    app = FastAPI()
    app.state.dishka_container = AsyncMock()
    mock_nats = AsyncMock()
    mock_nats.is_connected = False
    mock_cdc = MagicMock()
    started = asyncio.Event()

    async def _run_forever() -> None:
        started.set()
        await asyncio.sleep(3600)

    mock_cdc.run_forever = _run_forever
    mock_cdc.stop = AsyncMock()

    async def container_get(svc_type: type) -> object:
        from app.core.nats_broker import NatsTaskBroker

        if svc_type is NatsTaskBroker:
            return mock_nats
        if svc_type is OutboxWorker:
            raise AssertionError("polling OutboxWorker must not be resolved")
        return MagicMock()

    app.state.dishka_container.get.side_effect = container_get

    with (
        # Simulate a future supported driver; the real guard is covered in
        # test_cdc_safety.py and must reject this selection today.
        patch("app.core.lifespan.require_supported_cdc_transport"),
        patch("app.core.lifespan.settings") as mock_settings,
        patch(
            "app.core.lifespan.CdcOutboxWorker", return_value=mock_cdc
        ) as mock_cdc_cls,
        patch("app.core.lifespan._logger") as mock_logger,
    ):
        mock_settings.environment = "production"
        mock_settings.partition_management_enabled = False
        mock_settings.embedded_cdc_outbox_worker_enabled = True
        mock_settings.embedded_outbox_worker_enabled = True

        await _startup_background_workers(app)
        await asyncio.wait_for(started.wait(), timeout=5)

        mock_logger.info.assert_called_once_with(
            "Embedded CdcOutboxWorker enabled; polling OutboxWorker suppressed"
        )

        task_names = {task.get_name() for task in app.state.background_tasks}
        assert "cdc_outbox_worker" in task_names
        assert "outbox_worker" not in task_names
        assert app.state.cdc_outbox_worker is mock_cdc
        # The worker shares the application's broker rather than the module
        # global, so shutdown tears down one NATS connection, not two.
        assert mock_cdc_cls.call_args.kwargs["nats_broker"] is mock_nats

        for task in list(app.state.background_tasks):
            task.cancel()
        await asyncio.gather(*app.state.background_tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_shutdown_stops_the_cdc_worker_before_cancelling_tasks() -> None:
    """A bare cancel would strand the logical-replication slot.

    ``CdcOutboxWorker.stop()`` closes the replication connection and the
    fallback worker it may have started, so it must run before the task that
    owns them is cancelled.
    """

    app = FastAPI()
    app.state.dishka_container = AsyncMock()
    order: list[str] = []

    async def _never() -> None:
        try:
            await asyncio.sleep(3600)
        except asyncio.CancelledError:
            order.append("cancelled")
            raise

    task = asyncio.create_task(_never())
    # Let the task actually enter its body, or cancelling it would never reach
    # the handler and the ordering assertion would pass vacuously.
    await asyncio.sleep(0)
    app.state.background_tasks = {task}

    mock_cdc = MagicMock()

    async def _stop() -> None:
        order.append("stopped")

    mock_cdc.stop = _stop
    app.state.cdc_outbox_worker = mock_cdc

    try:
        with (
            patch("app.api.health.set_shutdown_flag"),
            patch("app.core.lifespan._SCHEDULER_STOP"),
            patch("app.api.ws.presence.stop_presence_pubsub", new_callable=AsyncMock),
            patch("app.core.lifespan.webpush.cleanup"),
            patch("app.core.lifespan.shutdown_cache", new_callable=AsyncMock),
            patch(
                "app.core.feature_flags.shutdown_feature_flags", new_callable=AsyncMock
            ),
            patch(
                "app.core.ratelimit.stop_memory_cleanup_task", new_callable=AsyncMock
            ),
            patch(
                "app.core.spicedb.close_global_spicedb_channel", new_callable=AsyncMock
            ),
            patch("app.core.lifespan.shutdown_observability"),
            patch("app.services.geolocation.shutdown_geolocation_service"),
            patch("app.auth.security.close_hibp_client", new_callable=AsyncMock),
        ):
            await _shutdown_subsystems(app)

        assert order == ["stopped", "cancelled"]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_shutdown_is_unaffected_when_no_cdc_worker_was_started() -> None:
    """The default deployment never sets ``app.state.cdc_outbox_worker``."""

    app = FastAPI()
    app.state.dishka_container = AsyncMock()
    app.state.background_tasks = set()

    with (
        patch("app.api.health.set_shutdown_flag"),
        patch("app.core.lifespan._SCHEDULER_STOP"),
        patch("app.api.ws.presence.stop_presence_pubsub", new_callable=AsyncMock),
        patch("app.core.lifespan.webpush.cleanup"),
        patch("app.core.lifespan.shutdown_cache", new_callable=AsyncMock),
        patch("app.core.feature_flags.shutdown_feature_flags", new_callable=AsyncMock),
        patch("app.core.ratelimit.stop_memory_cleanup_task", new_callable=AsyncMock),
        patch("app.core.spicedb.close_global_spicedb_channel", new_callable=AsyncMock),
        patch("app.core.lifespan.shutdown_observability"),
        patch("app.services.geolocation.shutdown_geolocation_service"),
        patch("app.auth.security.close_hibp_client", new_callable=AsyncMock),
    ):
        await _shutdown_subsystems(app)

    assert not hasattr(app.state, "cdc_outbox_worker")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("role", "expected"),
    [("api", True), ("worker", False), ("outbox", False)],
)
async def test_startup_runs_spicedb_watch_only_in_api_processes(
    role: str, expected: bool
) -> None:
    """ADR-020: the permission Watch stream belongs to request-serving processes."""
    app = FastAPI()
    app.state.dishka_container = AsyncMock()
    nats = AsyncMock()
    nats.is_connected = False

    async def container_get(svc_type):
        from app.core.nats_broker import NatsTaskBroker

        return nats if svc_type == NatsTaskBroker else AsyncMock()

    app.state.dishka_container.get.side_effect = container_get

    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.spicedb_watch.start_permission_watch", new=AsyncMock()),
    ):
        mock_settings.environment = "production"
        mock_settings.app_process_role = role
        mock_settings.partition_management_enabled = False
        mock_settings.embedded_outbox_worker_enabled = False
        mock_settings.embedded_cdc_outbox_worker_enabled = False

        await _startup_background_workers(app)

        names = {task.get_name() for task in app.state.background_tasks}
        assert ("spicedb_watch" in names) is expected

        for task in app.state.background_tasks:
            task.cancel()
        await asyncio.gather(*app.state.background_tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_startup_attaches_dead_letter_queue_to_event_bus() -> None:
    """Failed non-durable handlers must land in the DLQ instead of vanishing."""
    from app.core.event_dlq import dead_letter_queue
    from app.core.events import event_bus

    app = FastAPI()
    app.state.dishka_container = AsyncMock()
    nats = AsyncMock()
    nats.is_connected = False
    app.state.dishka_container.get.return_value = nats
    previous = event_bus._dlq

    try:
        with (
            patch("app.core.lifespan.settings") as mock_settings,
            patch("app.core.spicedb_watch.start_permission_watch", new=AsyncMock()),
        ):
            mock_settings.environment = "production"
            mock_settings.app_process_role = "worker"
            mock_settings.partition_management_enabled = False
            mock_settings.embedded_outbox_worker_enabled = False
            mock_settings.embedded_cdc_outbox_worker_enabled = False

            await _startup_background_workers(app)

            assert event_bus._dlq is dead_letter_queue
            for task in app.state.background_tasks:
                task.cancel()
            await asyncio.gather(*app.state.background_tasks, return_exceptions=True)
    finally:
        event_bus._dlq = previous


@pytest.mark.asyncio
async def test_di_connect_timeout_yields_broker_and_lifespan_worker_reconnects() -> (
    None
):
    """A startup timeout must leave the lifespan worker able to reconnect."""
    from types import SimpleNamespace

    from app.core.di.infrastructure import InfrastructureProvider
    from app.core.events import event_bus
    from app.core.nats_broker import NatsTaskBroker

    broker = NatsTaskBroker()
    jetstream = AsyncMock()
    subscription = AsyncMock()
    subscription.fetch.side_effect = asyncio.CancelledError()
    subscribed = asyncio.Event()
    scheduler_release = asyncio.Event()

    async def pull_subscribe(*, subject: str, durable: str) -> AsyncMock:
        assert broker._js is jetstream
        subscribed.set()
        return subscription

    jetstream.pull_subscribe.side_effect = pull_subscribe
    first_client = AsyncMock()
    second_client = AsyncMock()
    second_client.jetstream = MagicMock(return_value=jetstream)
    first_client.connect.side_effect = TimeoutError("controlled startup timeout")
    attempts = 0

    async def legacy_connect_impl(*args: object, **kwargs: object) -> AsyncMock:
        nonlocal attempts
        attempts += 1
        client = first_client if attempts == 1 else second_client
        await client.connect(*args, **kwargs)
        return client

    legacy_connect = AsyncMock(side_effect=legacy_connect_impl)
    previous_dlq = event_bus._dlq
    app = FastAPI()
    app.state.dishka_container = AsyncMock()
    provider_generator = InfrastructureProvider().nats_broker()

    async def idle_scheduler() -> None:
        await asyncio.wait_for(scheduler_release.wait(), timeout=1)

    try:
        with (
            patch("app.core.nats_broker.broker", broker),
            patch("app.core.nats_broker.nats.connect", new=legacy_connect),
            patch(
                "app.core.nats_broker.NATS",
                side_effect=[first_client, second_client],
            ) as nats_factory,
            patch("app.core.nats_broker._CONNECT_TIMEOUT_S", 0.01, create=True),
            patch(
                "app.core.nats_broker.settings",
                SimpleNamespace(
                    nats_url="nats://example.invalid",
                    nats_auth_token="synthetic-token",
                ),
            ),
            patch(
                "app.core.config.settings",
                SimpleNamespace(environment="production"),
            ),
        ):
            provided_broker = await asyncio.wait_for(
                provider_generator.__anext__(), timeout=1
            )
            assert provided_broker is broker
            assert broker._nc is None
            assert broker._js is None
            first_client.close.assert_awaited_once()

            app.state.dishka_container.get.return_value = provided_broker
            with (
                patch("app.core.lifespan.settings") as startup_settings,
                patch("app.core.lifespan._periodic_scheduler_loop", idle_scheduler),
            ):
                startup_settings.environment = "production"
                startup_settings.app_process_role = "worker"
                startup_settings.partition_management_enabled = False
                startup_settings.embedded_outbox_worker_enabled = False
                startup_settings.embedded_cdc_outbox_worker_enabled = False
                await asyncio.wait_for(_startup_background_workers(app), timeout=1)

            worker_tasks = [
                task
                for task in app.state.background_tasks
                if task.get_name() == "nats_worker"
            ]
            assert len(worker_tasks) == 1
            await asyncio.wait_for(subscribed.wait(), timeout=1)
            assert nats_factory.call_count + legacy_connect.await_count == 2
            assert first_client.connect.await_count == 1
            assert second_client.connect.await_count == 1
            jetstream.pull_subscribe.assert_awaited_once_with(
                subject="tasks.>", durable="python-worker"
            )
    finally:
        scheduler_release.set()
        tasks = list(getattr(app.state, "background_tasks", set()))
        for task in tasks:
            if not task.done():
                task.cancel()
        try:
            if tasks:
                await asyncio.wait_for(
                    asyncio.gather(*tasks, return_exceptions=True), timeout=1
                )
        finally:
            try:
                await asyncio.wait_for(provider_generator.aclose(), timeout=1)
            finally:
                event_bus._dlq = previous_dlq

    second_client.close.assert_awaited_once()


@pytest.mark.asyncio
async def test_di_no_servers_error_yields_broker_for_worker_retry() -> None:
    """A concrete NATS outage must not abort DI before the worker can retry."""
    from types import SimpleNamespace

    from nats.errors import NoServersError

    from app.core.di.infrastructure import InfrastructureProvider
    from app.core.nats_broker import NatsTaskBroker

    broker = NatsTaskBroker()
    client = AsyncMock()
    client.connect.side_effect = NoServersError()

    async def legacy_connect_impl(*args: object, **kwargs: object) -> AsyncMock:
        await client.connect(*args, **kwargs)
        return client

    legacy_connect = AsyncMock(side_effect=legacy_connect_impl)
    provider = InfrastructureProvider().nats_broker()

    try:
        with (
            patch("app.core.nats_broker.broker", broker),
            patch("app.core.nats_broker.nats.connect", new=legacy_connect),
            patch("app.core.nats_broker.NATS", return_value=client) as nats_factory,
            patch("app.core.nats_broker._CONNECT_TIMEOUT_S", 0.1, create=True),
            patch(
                "app.core.nats_broker.settings",
                SimpleNamespace(
                    nats_url="nats://example.invalid",
                    nats_auth_token=None,
                ),
            ),
            patch(
                "app.core.config.settings",
                SimpleNamespace(environment="production"),
            ),
        ):
            provided = await asyncio.wait_for(provider.__anext__(), timeout=1)
            assert provided is broker
            assert nats_factory.call_count + legacy_connect.await_count == 1
            client.close.assert_awaited_once()
    finally:
        await asyncio.wait_for(provider.aclose(), timeout=1)


@pytest.mark.parametrize("shutdown", ["aclose", "cancel"])
@pytest.mark.asyncio
async def test_infrastructure_provider_closes_broker_on_generator_shutdown(
    shutdown: str,
) -> None:
    from types import SimpleNamespace

    from app.core.di.infrastructure import InfrastructureProvider

    broker = AsyncMock()
    provider = InfrastructureProvider().nats_broker()

    with (
        patch("app.core.nats_broker.broker", broker),
        patch(
            "app.core.config.settings",
            SimpleNamespace(environment="testing"),
        ),
    ):
        assert await provider.__anext__() is broker
        if shutdown == "aclose":
            await provider.aclose()
        else:
            with pytest.raises(asyncio.CancelledError):
                await provider.athrow(asyncio.CancelledError)

    broker.close.assert_awaited_once_with()


@pytest.mark.parametrize(
    "error_kind",
    ["invalid_url", "authorization", "invalid_credentials", "bad_subject"],
)
async def test_di_propagates_permanent_nats_errors_before_yield(
    error_kind: str,
) -> None:
    """Configuration/auth/API errors must not be treated as an outage."""
    from types import SimpleNamespace

    import nats.errors
    from nats.aio.client import Client

    from app.core.di.infrastructure import InfrastructureProvider
    from app.core.nats_broker import NatsTaskBroker

    if error_kind == "invalid_url":
        # The pinned NATS client maps malformed URL ports to its generic Error.
        with pytest.raises(nats.errors.Error) as parsed_error:
            Client._parse_server_uri("nats://example.invalid:not-a-port")
        assert type(parsed_error.value) is nats.errors.Error
        error = parsed_error.value
    else:
        error_type = {
            "authorization": nats.errors.AuthorizationError,
            "invalid_credentials": nats.errors.InvalidUserCredentialsError,
            "bad_subject": nats.errors.BadSubjectError,
        }[error_kind]
        error = error_type()

    broker = NatsTaskBroker()
    connect = AsyncMock(side_effect=error)
    close = AsyncMock()
    provider = InfrastructureProvider().nats_broker()

    with (
        patch("app.core.nats_broker.broker", broker),
        patch.object(broker, "connect", new=connect),
        patch.object(broker, "close", new=close),
        patch(
            "app.core.config.settings",
            SimpleNamespace(environment="production"),
        ),
    ):
        try:
            with pytest.raises(type(error)) as raised_error:
                await asyncio.wait_for(provider.__anext__(), timeout=0.5)
            assert raised_error.value is error
        finally:
            # If a regression yields the broker, close the generator cleanly.
            await asyncio.wait_for(provider.aclose(), timeout=0.5)

    connect.assert_awaited_once_with()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failed_steps", "cancel_di"),
    [
        pytest.param(("container",), False, id="di-close-failure"),
        pytest.param(("cache",), False, id="later-async-finalizer-failure"),
        pytest.param(("webpush",), False, id="later-sync-finalizer-failure"),
        pytest.param((), False, id="successful-ordered-shutdown"),
        pytest.param(("container", "cache"), False, id="di-and-cache-failures"),
        pytest.param(("container",), True, id="di-finalizer-raised-cancellation"),
        pytest.param(
            ("container", "cache"), True, id="di-cancellation-and-cache-failure"
        ),
    ],
)
async def test_shutdown_attempts_independent_finalizers_in_order(
    monkeypatch: pytest.MonkeyPatch,
    failed_steps: tuple[str, ...],
    cancel_di: bool,
) -> None:
    app = FastAPI()
    order: list[str] = []
    failures: dict[str, BaseException] = {
        name: (
            asyncio.CancelledError("synthetic finalizer cancellation")
            if name == "container" and cancel_di
            else RuntimeError(f"synthetic {name} failure")
        )
        for name in failed_steps
    }

    async def background() -> None:
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            order.append("background-cancelled")
            raise

    task = asyncio.create_task(background())
    await asyncio.sleep(0)
    app.state.background_tasks = {task}

    def record(name: str) -> None:
        order.append(name)
        if name == "container":
            assert app.state._dishka_container_closed is True
            assert task.cancelled()
        if name in failures:
            raise failures[name]

    container = MagicMock()
    container.close = AsyncMock(side_effect=lambda: record("container"))
    app.state.dishka_container = container
    cdc_worker = MagicMock()
    cdc_worker.stop = AsyncMock(side_effect=lambda: record("cdc"))
    app.state.cdc_outbox_worker = cdc_worker
    app.state.partition_stopper = AsyncMock(side_effect=lambda: record("partition"))
    scheduler_stop = MagicMock()
    scheduler_stop.set.side_effect = lambda: record("scheduler")

    try:
        monkeypatch.setattr("app.core.lifespan._SCHEDULER_STOP", scheduler_stop)
        for target, name in (
            ("app.api.health.set_shutdown_flag", "readiness"),
            ("app.core.lifespan.webpush.cleanup", "webpush"),
            ("app.core.lifespan.shutdown_observability", "observability"),
            (
                "app.services.geolocation.shutdown_geolocation_service",
                "geolocation",
            ),
        ):
            monkeypatch.setattr(
                target, MagicMock(side_effect=lambda name=name: record(name))
            )
        for target, name in (
            ("app.api.ws.presence.stop_presence_pubsub", "presence"),
            ("app.core.lifespan.shutdown_cache", "cache"),
            ("app.core.feature_flags.shutdown_feature_flags", "flags"),
            ("app.core.ratelimit.stop_memory_cleanup_task", "ratelimit"),
            ("app.core.spicedb.close_global_spicedb_channel", "spicedb"),
            ("app.auth.security.close_hibp_client", "hibp"),
        ):
            monkeypatch.setattr(
                target, AsyncMock(side_effect=lambda name=name: record(name))
            )

        if not failed_steps:
            await _shutdown_subsystems(app)
        else:
            expected_primary = failures[failed_steps[-1]]
            with pytest.raises(type(expected_primary)) as caught:
                await _shutdown_subsystems(app)
            assert caught.value is expected_primary

            chain: list[BaseException] = []
            seen: set[int] = set()
            current: BaseException | None = caught.value
            while current is not None:
                assert id(current) not in seen, "cleanup exception chain cycles"
                seen.add(id(current))
                chain.append(current)
                current = current.__context__

            expected_chain = [failures[name] for name in reversed(failed_steps)]
            assert len(chain) == len(expected_chain)
            assert all(
                actual is expected
                for actual, expected in zip(chain, expected_chain, strict=True)
            )

        assert app.state._dishka_container_closed is True
        assert task.cancelled()
        assert order == [
            "readiness",
            "scheduler",
            "cdc",
            "background-cancelled",
            "container",
            "presence",
            "webpush",
            "cache",
            "partition",
            "flags",
            "ratelimit",
            "spicedb",
            "observability",
            "geolocation",
            "hibp",
        ]
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_start_quarantine_retention_worker_initializes_background_tasks() -> None:
    app = FastAPI()
    started = asyncio.Event()
    service = MagicMock(sweep_once=AsyncMock(side_effect=started.set))
    assert not hasattr(app.state, "background_tasks")

    task = _start_quarantine_retention_worker(
        app, service=service, interval_seconds=3600
    )
    try:
        assert app.state.background_tasks == {task}
        assert task.get_name() == "quarantine_retention_worker"
        async with asyncio.timeout(5):
            await started.wait()
        service.sweep_once.assert_awaited_once_with()
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    assert task.cancelled()


@pytest.mark.asyncio
async def test_periodic_scheduler_loop_applies_task_timeout_and_isolates_stalls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from contextlib import asynccontextmanager

    from app.tasks import cleanups

    recorded_delays: list[float | None] = []
    real_timeout = asyncio.timeout

    @asynccontextmanager
    async def spy_timeout(delay: float | None):
        recorded_delays.append(delay)
        async with real_timeout(delay) as cm:
            yield cm

    class _StalledCleanup:
        def __init__(self) -> None:
            self.calls = 0

        async def kick(self) -> None:
            self.calls += 1
            raise TimeoutError("simulated timeout")

    stalled = _StalledCleanup()
    base_names = (
        "cleanup_password_reset_tokens_task",
        "cleanup_email_change_tokens_task",
        "cleanup_mfa_challenges_task",
        "refresh_business_gauges_task",
    )
    siblings = {name: MagicMock(kick=AsyncMock()) for name in base_names}
    monkeypatch.setattr(cleanups, "cleanup_stories_task", stalled)
    for name, task in siblings.items():
        monkeypatch.setattr(cleanups, name, task)

    stop_event = asyncio.Event()
    monkeypatch.setattr("app.core.lifespan._SCHEDULER_STOP", stop_event)
    wait_calls = 0

    async def fake_wait_for(awaitable: object, timeout: float | None = None) -> bool:
        nonlocal wait_calls
        wait_calls += 1
        close = getattr(awaitable, "close", None)
        if close is not None:
            close()
        if wait_calls == 1:
            raise TimeoutError
        return True

    fixed_now = datetime.datetime(2026, 7, 4, 3, 0, 0, tzinfo=datetime.UTC)
    recorded_errors: list[str] = []

    with (
        patch("app.core.lifespan.random.uniform", return_value=0.0),
        patch("app.core.lifespan.asyncio.wait_for", side_effect=fake_wait_for),
        patch("app.core.lifespan.asyncio.timeout", side_effect=spy_timeout),
        patch("datetime.datetime") as mock_datetime,
        patch(
            "app.core.metrics.record_background_task_error",
            side_effect=recorded_errors.append,
        ),
    ):
        mock_datetime.now.return_value = fixed_now
        await _periodic_scheduler_loop()

    assert recorded_delays == [300, 300, 300, 300, 300]
    assert stalled.calls == 1
    assert recorded_errors == ["_StalledCleanup"]
    for task in siblings.values():
        task.kick.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_periodic_scheduler_loop_deduplicates_within_same_hour_and_runs_schedules(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.tasks import cleanups

    always = (
        "cleanup_stories_task",
        "cleanup_password_reset_tokens_task",
        "cleanup_email_change_tokens_task",
        "cleanup_mfa_challenges_task",
        "refresh_business_gauges_task",
    )
    six_hour = ("cleanup_sessions_task",)
    hour_two = (
        "cleanup_notifications_task",
        "cleanup_dead_letter_jobs_task",
        "cleanup_privacy_artifacts_task",
        "cleanup_event_images_task",
    )
    tasks = {name: MagicMock(kick=AsyncMock()) for name in always + six_hour + hour_two}
    for name, task in tasks.items():
        monkeypatch.setattr(cleanups, name, task)

    timestamps = iter(
        [
            datetime.datetime(2026, 7, 4, 0, 0, 0, tzinfo=datetime.UTC),
            datetime.datetime(2026, 7, 4, 0, 30, 0, tzinfo=datetime.UTC),
            datetime.datetime(2026, 7, 4, 1, 0, 0, tzinfo=datetime.UTC),
            datetime.datetime(2026, 7, 4, 2, 0, 0, tzinfo=datetime.UTC),
        ]
    )
    stop_event = asyncio.Event()
    monkeypatch.setattr("app.core.lifespan._SCHEDULER_STOP", stop_event)
    wait_calls = 0

    async def fake_wait_for(awaitable: object, timeout: float | None = None) -> bool:
        nonlocal wait_calls
        wait_calls += 1
        close = getattr(awaitable, "close", None)
        if close is not None:
            close()
        if wait_calls <= 4:
            raise TimeoutError
        return True

    with (
        patch("app.core.lifespan.random.uniform", return_value=0.0),
        patch("app.core.lifespan.asyncio.wait_for", side_effect=fake_wait_for),
        patch("datetime.datetime") as mock_datetime,
    ):
        mock_datetime.now.side_effect = lambda _tz=None: next(timestamps)
        await _periodic_scheduler_loop()

    for name in always:
        assert tasks[name].kick.await_count == 3
    for name in six_hour:
        assert tasks[name].kick.await_count == 1
    for name in hour_two:
        assert tasks[name].kick.await_count == 1


@pytest.mark.asyncio
async def test_validate_di_container_reports_all_failures_in_order() -> None:
    from app.deps.cache import BaseCache

    app = FastAPI()
    container = AsyncMock()
    app.state.dishka_container = container

    async def fail_both(svc_type: type) -> object:
        if svc_type is BaseCache:
            raise RuntimeError("cache offline")
        if svc_type is OutboxWorker:
            raise RuntimeError("outbox offline")
        raise AssertionError(f"Unexpected service type: {svc_type}")

    container.get.side_effect = fail_both
    with patch("app.core.lifespan.settings") as mock_settings:
        mock_settings.environment = "production"
        with pytest.raises(RuntimeError) as exc_info:
            await _validate_di_container(app)

    assert str(exc_info.value) == (
        "DI container smoke-test FAILED:\n"
        "  - BaseCache: cache offline\n"
        "  - OutboxWorker: outbox offline"
    )

    async def fail_outbox_only(svc_type: type) -> object:
        if svc_type is BaseCache:
            return object()
        raise RuntimeError("outbox offline")

    container.get.side_effect = fail_outbox_only
    with patch("app.core.lifespan.settings") as mock_settings:
        mock_settings.environment = "production"
        with pytest.raises(RuntimeError) as partial_exc:
            await _validate_di_container(app)

    assert str(partial_exc.value) == (
        "DI container smoke-test FAILED:\n  - OutboxWorker: outbox offline"
    )

    container.get.side_effect = fail_both
    with patch("app.core.lifespan.settings") as mock_settings:
        mock_settings.environment = "development"
        await _validate_di_container(app)


@pytest.mark.asyncio
async def test_verify_database_readiness_passes_retry_budget_timeout_and_mismatch_message() -> (
    None
):
    recorded_wait_for: list[float | None] = []
    recorded_wait_db: list[dict[str, object]] = []
    real_wait_for = asyncio.wait_for
    sync_conn_sentinel = object()
    configured_conns: list[object] = []
    alembic_paths: list[str] = []

    async def spy_wait_for(awaitable: object, timeout: float | None = None) -> object:
        recorded_wait_for.append(timeout)
        return await real_wait_for(awaitable, timeout=timeout)

    async def fake_wait_db(**kwargs: object) -> None:
        recorded_wait_db.append(kwargs)

    async def fake_run_sync(callback):
        return callback(sync_conn_sentinel)

    def fake_configure(conn: object) -> MagicMock:
        configured_conns.append(conn)
        ctx = MagicMock()
        ctx.get_current_revision.return_value = "rev_old"
        return ctx

    def fake_alembic_config(path: str) -> MagicMock:
        alembic_paths.append(path)
        return MagicMock()

    mock_conn = AsyncMock()
    mock_conn.dialect.name = "postgresql"
    mock_conn.run_sync.side_effect = fake_run_sync

    with (
        patch("app.core.lifespan.wait_db", side_effect=fake_wait_db),
        patch("app.core.lifespan.asyncio.wait_for", side_effect=spy_wait_for),
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("alembic.config.Config", side_effect=fake_alembic_config),
        patch("alembic.script.ScriptDirectory.from_config") as mock_script_dir,
        patch(
            "alembic.runtime.migration.MigrationContext.configure",
            side_effect=fake_configure,
        ),
    ):
        mock_settings.environment = "production"
        mock_script_dir.return_value.get_current_head.return_value = "rev_new"
        mock_engine.connect.return_value.__aenter__.return_value = mock_conn
        with pytest.raises(RuntimeError) as exc_info:
            await _verify_database_readiness()

    assert recorded_wait_db == [{"max_attempts": 10, "base_delay": 0.5}]
    assert recorded_wait_for == [35.0]
    assert alembic_paths == ["alembic.ini"]
    assert configured_conns == [sync_conn_sentinel]
    assert str(exc_info.value) == (
        "DB schema mismatch — current='rev_old', head='rev_new'."
    )


@pytest.mark.asyncio
async def test_verify_database_readiness_degrades_in_dev_and_skips_alembic_in_testing() -> (
    None
):
    with (
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock),
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
        patch("alembic.config.Config", side_effect=RuntimeError("alembic offline")),
    ):
        mock_settings.environment = "development"
        await _verify_database_readiness()
        mock_engine.connect.assert_not_called()

    with (
        patch("app.core.lifespan.wait_db", new_callable=AsyncMock),
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan.engine") as mock_engine,
    ):
        mock_settings.environment = "testing"
        await _verify_database_readiness()
        mock_engine.connect.assert_not_called()


@pytest.mark.asyncio
async def test_start_quarantine_retention_worker_uses_defaults_and_preserves_tasks() -> (
    None
):
    app = FastAPI()
    sentinel = object()
    app.state.background_tasks = {sentinel}
    storage_sentinel = object()
    service_sentinel = object()
    loop_args: list[tuple[object, float]] = []

    async def fake_loop(service: object, *, interval_seconds: float) -> None:
        loop_args.append((service, interval_seconds))

    with (
        patch(
            "app.utils.files._get_storage_backend", return_value=storage_sentinel
        ) as get_storage,
        patch(
            "app.services.quarantine.QuarantineService", return_value=service_sentinel
        ) as service_cls,
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.core.lifespan._quarantine_retention_loop", side_effect=fake_loop),
    ):
        mock_settings.storage_quarantine_sweep_interval_seconds = 123.0
        task = _start_quarantine_retention_worker(app)
        await task

    get_storage.assert_called_once_with()
    service_cls.assert_called_once_with(storage_sentinel)
    assert task.get_name() == "quarantine_retention_worker"
    assert loop_args == [(service_sentinel, 123.0)]
    assert sentinel in app.state.background_tasks
    assert task in app.state.background_tasks


@pytest.mark.asyncio
async def test_quarantine_retention_loop_survives_sweep_error_and_stops_on_cancel() -> (
    None
):
    from app.core.lifespan import _quarantine_retention_loop

    service = MagicMock()
    service.sweep_once = AsyncMock(side_effect=[RuntimeError("transient"), None])
    recorded_sleeps: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        recorded_sleeps.append(seconds)
        if len(recorded_sleeps) >= 2:
            raise asyncio.CancelledError

    with patch("app.core.lifespan.asyncio.sleep", side_effect=fake_sleep):
        with pytest.raises(asyncio.CancelledError):
            await _quarantine_retention_loop(service, interval_seconds=42.0)

    assert service.sweep_once.await_count == 2
    assert recorded_sleeps == [42.0, 42.0]


@pytest.mark.asyncio
async def test_startup_websocket_and_flags_orders_initialization_with_real_manager() -> (
    None
):
    from app.api.ws.connection_manager import ConnectionManager

    app = FastAPI()
    events: list[str] = []

    async def init_flags() -> None:
        events.append("flags")

    async def start_pubsub() -> None:
        events.append("presence")

    with (
        patch(
            "app.core.feature_flags.initialize_feature_flags", side_effect=init_flags
        ),
        patch("app.api.ws.presence.start_presence_pubsub", side_effect=start_pubsub),
    ):
        await _startup_websocket_and_flags(app)

    assert isinstance(app.state.connection_manager, ConnectionManager)
    assert events == ["flags", "presence"]


@pytest.mark.asyncio
async def test_shutdown_subsystems_clears_tasks_and_skips_uninitialized_db_disposal() -> (
    None
):
    app = FastAPI()
    app.state._lifespan_db_initialized = False
    task = asyncio.create_task(asyncio.Event().wait())
    app.state.background_tasks = {task}

    with (
        patch("app.core.lifespan.settings") as mock_settings,
        patch("app.api.health.set_shutdown_flag"),
        patch("app.core.lifespan._SCHEDULER_STOP"),
        patch("app.api.ws.presence.stop_presence_pubsub", new_callable=AsyncMock),
        patch("app.core.lifespan.webpush.cleanup"),
        patch("app.core.lifespan.shutdown_cache", new_callable=AsyncMock),
        patch("app.core.feature_flags.shutdown_feature_flags", new_callable=AsyncMock),
        patch("app.core.ratelimit.stop_memory_cleanup_task", new_callable=AsyncMock),
        patch("app.core.spicedb.close_global_spicedb_channel", new_callable=AsyncMock),
        patch("app.core.lifespan.shutdown_observability"),
        patch("app.services.geolocation.shutdown_geolocation_service"),
        patch("app.auth.security.close_hibp_client", new_callable=AsyncMock),
        patch("app.core.nats_broker.broker.close", new_callable=AsyncMock),
        patch("app.core.nats_broker.set_app"),
        patch(
            "app.core.ratelimit.strategies.base.close_shared_clients",
            new_callable=AsyncMock,
        ) as mock_rl_close,
        patch(
            "app.core.database.dispose_database", new_callable=AsyncMock
        ) as mock_dispose_db,
    ):
        mock_settings.environment = "production"
        await _shutdown_subsystems(app)

    assert app.state.background_tasks == set()
    assert task.cancelled()
    mock_dispose_db.assert_not_awaited()
    mock_rl_close.assert_not_awaited()
