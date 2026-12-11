from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import FastAPI

import app.core.lifespan as lifespan_module
from app.core.lifespan import (
    _reset_closed_dishka_container,
    _shutdown_subsystems,
    lifespan,
)


def test_reset_closed_dishka_container_keeps_open_containers_and_sets_boolean_marker() -> (
    None
):
    """First startup and an open restart must retain the live root container."""
    for initial_marker in (None, False):
        app = FastAPI()
        original = MagicMock()
        app.state.dishka_container = original
        if initial_marker is not None:
            app.state._dishka_container_closed = initial_marker

        with patch("app.core.di_provider.create_dishka_container") as factory:
            _reset_closed_dishka_container(app)

        assert app.state.dishka_container is original
        assert app.state._dishka_container_closed is False
        factory.assert_not_called()


def test_reset_closed_dishka_container_replaces_only_a_closed_container() -> None:
    """A closed root is replaced once and becomes explicitly open again."""
    app = FastAPI()
    replacement = MagicMock()
    app.state.dishka_container = MagicMock()
    app.state._dishka_container_closed = True

    with patch(
        "app.core.di_provider.create_dishka_container", return_value=replacement
    ) as factory:
        _reset_closed_dishka_container(app)

    assert app.state.dishka_container is replacement
    assert app.state._dishka_container_closed is False
    factory.assert_called_once_with()


@pytest.mark.asyncio
async def test_shutdown_marks_container_closed_before_close_failure() -> None:
    """A failed close must still make the next lifespan recreate the root."""
    app = FastAPI()
    replacement = MagicMock()

    async def close_and_assert_marker() -> None:
        assert app.state._dishka_container_closed is True
        raise RuntimeError("container close failed")

    container = MagicMock()
    container.close = AsyncMock(side_effect=close_and_assert_marker)
    app.state.dishka_container = container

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
        pytest.raises(RuntimeError, match="container close failed"),
    ):
        await _shutdown_subsystems(app)

    assert app.state._dishka_container_closed is True
    with patch(
        "app.core.di_provider.create_dishka_container", return_value=replacement
    ) as factory:
        _reset_closed_dishka_container(app)

    assert app.state.dishka_container is replacement
    assert app.state._dishka_container_closed is False
    factory.assert_called_once_with()


@pytest.mark.asyncio
async def test_lifespan_recreates_closed_dishka_container() -> None:
    """A second ASGI lifespan must never reuse a closed application container."""
    app = FastAPI()
    old_container = MagicMock()
    replacement = MagicMock()
    app.state.dishka_container = old_container
    app.state._dishka_container_closed = True

    with (
        patch(
            "app.core.di_provider.create_dishka_container",
            return_value=replacement,
        ) as create_container,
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
        patch.object(lifespan_module, "_LISTENERS_REGISTERED", True),
    ):
        async with lifespan(app):
            assert app.state.dishka_container is replacement

    create_container.assert_called_once_with()
    assert app.state.dishka_container is replacement


@pytest.mark.asyncio
async def test_lifespan_resets_shutdown_flag_and_cleans_up_on_partial_startup_failure() -> (
    None
):
    """BE-CORE-013: lifespan resets shutdown flag and tears down on mid-startup error."""
    app = FastAPI()
    app.state.dishka_container = MagicMock()

    with (
        patch("app.api.health.reset_shutdown_flag") as mock_reset,
        patch("app.core.lifespan._startup_database_and_di", new_callable=AsyncMock),
        patch("app.core.lifespan._startup_websocket_and_flags", new_callable=AsyncMock),
        patch(
            "app.core.lifespan._validate_di_container",
            new_callable=AsyncMock,
            side_effect=RuntimeError("di validation boom"),
        ),
        patch(
            "app.core.lifespan._shutdown_subsystems", new_callable=AsyncMock
        ) as mock_shutdown,
    ):
        with pytest.raises(RuntimeError, match="di validation boom"):
            async with lifespan(app):
                pass

    mock_reset.assert_called_once_with()
    mock_shutdown.assert_awaited_once_with(app)


@pytest.mark.asyncio
async def test_lifespan_binds_nats_app_and_disposes_pools_in_production() -> None:
    """BE-CORE-013 & BE-CORE-014: bind nats_broker.set_app(app) and dispose pools on shutdown."""
    from app.core import nats_broker
    from app.core.lifespan import _startup_database_and_di

    app = FastAPI()
    container = MagicMock()
    container.close = AsyncMock()
    app.state.dishka_container = container

    with (
        patch("app.core.lifespan.init_database"),
        patch("app.core.lifespan.settings") as mock_settings,
        patch.object(nats_broker, "set_app") as mock_set_app,
    ):
        fernet_placeholder = "configured-fernet-value"
        mock_settings.spotify_token_secret = fernet_placeholder
        mock_settings.environment = "production"
        await _startup_database_and_di(app)
        mock_set_app.assert_called_once_with(app)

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
        patch(
            "app.core.nats_broker.broker.close", new_callable=AsyncMock
        ) as mock_nats_close,
        patch("app.core.nats_broker.set_app") as mock_nats_set_app,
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

    mock_nats_close.assert_awaited_once_with()
    mock_nats_set_app.assert_called_once_with(None)
    mock_rl_close.assert_awaited_once_with()
    mock_dispose_db.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_shutdown_subsystems_handles_missing_dishka_container():
    """BE-CORE-013: _shutdown_subsystems succeeds even if DI setup failed before setting container."""
    app = FastAPI()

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
    ):
        mock_settings.environment = "testing"
        await _shutdown_subsystems(app)

    assert getattr(app.state, "dishka_container", None) is None


@pytest.mark.asyncio
async def test_shutdown_skips_pool_disposal_when_lifespan_started_in_testing() -> None:
    """Do not dispose shared test DB pools if a test flips environment to production."""
    app = FastAPI()
    app.state._lifespan_db_initialized = True
    app.state._lifespan_started_in_testing = True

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

    mock_dispose_db.assert_not_awaited()
    mock_rl_close.assert_not_awaited()
