"""The status table the infrastructure health check prints."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable
from types import SimpleNamespace, TracebackType
from unittest.mock import AsyncMock, MagicMock

import pytest
from rich.table import Table

from app.cli import infra
from app.cli.infra import check_infra
from app.deps.cache import RedisCache
from app.services import storage


class _StubCache:
    pass


class _RecordingConsole:
    def __init__(self) -> None:
        self.tables: list[Table] = []

    def print(self, renderable: object) -> None:
        assert isinstance(renderable, Table)
        self.tables.append(renderable)


class _FakeConnCtx:
    def __init__(self, execute_fn: AsyncMock) -> None:
        self._conn = SimpleNamespace(execute=execute_fn)

    async def __aenter__(self) -> SimpleNamespace:
        return self._conn

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False


def _table_rows(table: Table) -> list[tuple[object, ...]]:
    return list(zip(*(list(column.cells) for column in table.columns), strict=True))


def _install_ok_engine(
    monkeypatch: pytest.MonkeyPatch,
) -> list[str]:
    executed_sql: list[str] = []

    async def _execute(statement: object) -> None:
        executed_sql.append(str(statement))

    execute_mock = AsyncMock(side_effect=_execute)
    fake_engine = SimpleNamespace(connect=lambda: _FakeConnCtx(execute_mock))
    monkeypatch.setattr(infra, "engine", fake_engine)
    return executed_sql


@pytest.mark.asyncio
async def test_check_infra_all_online_minio_renders_full_table_and_timeouts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    console = _RecordingConsole()
    monkeypatch.setattr(infra, "console", console)
    executed_sql = _install_ok_engine(monkeypatch)

    fake_redis_client = SimpleNamespace(ping=AsyncMock(return_value=True))
    redis_cache = MagicMock(spec=RedisCache)
    redis_cache.get_client = AsyncMock(return_value=fake_redis_client)
    monkeypatch.setattr(infra, "get_cache", lambda: redis_cache)

    nats_service = SimpleNamespace(connect=AsyncMock(), close=AsyncMock())
    monkeypatch.setattr(infra, "get_nats_service", lambda: nats_service)

    fake_settings = SimpleNamespace(storage_backend="minio")
    monkeypatch.setattr(infra, "settings", fake_settings)

    seen_settings: list[object] = []
    fake_backend = SimpleNamespace(exists=AsyncMock(return_value=True))

    def _get_backend(cfg: object) -> SimpleNamespace:
        seen_settings.append(cfg)
        return fake_backend

    monkeypatch.setattr(storage, "get_storage_backend", _get_backend)

    recorded_timeouts: list[float | None] = []
    real_wait_for = asyncio.wait_for

    async def _spy_wait_for(
        awaitable: Awaitable[object],
        timeout: float | None = None,
    ) -> object:
        recorded_timeouts.append(timeout)
        return await real_wait_for(awaitable, timeout=timeout)

    monkeypatch.setattr(infra.asyncio, "wait_for", _spy_wait_for)

    await check_infra()

    assert executed_sql == ["SELECT 1"]
    fake_redis_client.ping.assert_awaited_once_with()
    assert seen_settings == [fake_settings]
    fake_backend.exists.assert_awaited_once_with("__infra_health_probe__")
    assert recorded_timeouts == [5.0, 5.0]
    assert len(console.tables) == 1
    table = console.tables[0]
    assert table.title == "Infrastructure Health Status"
    assert [(col.header, col.style, col.justify) for col in table.columns] == [
        ("Component", "cyan", "left"),
        ("Status", "bold", "left"),
        ("Details", "", "right"),
    ]
    assert _table_rows(table) == [
        ("PostgreSQL", "[green]ONLINE[/]", "Connected successfully"),
        ("Redis (Cache)", "[green]ONLINE[/]", "Ping successful"),
        ("NATS", "[green]ONLINE[/]", "Connected successfully"),
        ("S3 Storage", "[green]ONLINE[/]", "Backend: minio"),
    ]


@pytest.mark.asyncio
async def test_check_infra_reports_component_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    console = _RecordingConsole()
    monkeypatch.setattr(infra, "console", console)

    def _fail_connect() -> object:
        raise RuntimeError("db down")

    monkeypatch.setattr(infra, "engine", SimpleNamespace(connect=_fail_connect))

    redis_cache = MagicMock(spec=RedisCache)
    redis_cache.get_client = AsyncMock(side_effect=RuntimeError("redis offline"))
    monkeypatch.setattr(infra, "get_cache", lambda: redis_cache)

    nats_service = SimpleNamespace(
        connect=AsyncMock(side_effect=RuntimeError("nats down")),
        close=AsyncMock(),
    )
    monkeypatch.setattr(infra, "get_nats_service", lambda: nats_service)

    monkeypatch.setattr(infra, "settings", SimpleNamespace(storage_backend="s3"))
    monkeypatch.setattr(
        storage,
        "get_storage_backend",
        MagicMock(side_effect=RuntimeError("s3 down")),
    )

    await check_infra()

    assert len(console.tables) == 1
    assert _table_rows(console.tables[0]) == [
        ("PostgreSQL", "[red]OFFLINE[/]", "db down"),
        ("Redis (Cache)", "[red]OFFLINE[/]", "redis offline"),
        ("NATS", "[red]OFFLINE[/]", "nats down"),
        ("S3 Storage", "[red]OFFLINE[/]", "s3 down"),
    ]


@pytest.mark.asyncio
async def test_check_infra_reports_redis_offline_when_the_ping_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    console = _RecordingConsole()
    monkeypatch.setattr(infra, "console", console)
    _install_ok_engine(monkeypatch)
    client = SimpleNamespace(ping=AsyncMock(side_effect=ConnectionError("no pong")))
    redis_cache = MagicMock(spec=RedisCache)
    redis_cache.get_client = AsyncMock(return_value=client)
    monkeypatch.setattr(infra, "get_cache", lambda: redis_cache)
    monkeypatch.setattr(
        infra,
        "get_nats_service",
        lambda: SimpleNamespace(connect=AsyncMock(), close=AsyncMock()),
    )
    monkeypatch.setattr(infra, "settings", SimpleNamespace(storage_backend="local"))

    await check_infra()

    assert _table_rows(console.tables[0])[1] == (
        "Redis (Cache)",
        "[red]OFFLINE[/]",
        "no pong",
    )


@pytest.mark.asyncio
async def test_check_infra_reports_timeouts_and_skipped_redis(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    console = _RecordingConsole()
    monkeypatch.setattr(infra, "console", console)
    _install_ok_engine(monkeypatch)

    monkeypatch.setattr(infra, "get_cache", lambda: _StubCache())

    nats_service = SimpleNamespace(
        connect=AsyncMock(side_effect=TimeoutError()),
        close=AsyncMock(),
    )
    monkeypatch.setattr(infra, "get_nats_service", lambda: nats_service)

    monkeypatch.setattr(infra, "settings", SimpleNamespace(storage_backend="s3"))
    fake_backend = SimpleNamespace(exists=AsyncMock(side_effect=TimeoutError()))
    monkeypatch.setattr(storage, "get_storage_backend", lambda _cfg: fake_backend)

    await check_infra()

    assert len(console.tables) == 1
    assert _table_rows(console.tables[0]) == [
        ("PostgreSQL", "[green]ONLINE[/]", "Connected successfully"),
        ("Redis (Cache)", "[yellow]SKIPPED[/]", "Using _StubCache"),
        ("NATS", "[red]OFFLINE[/]", "Connection timed out (5s)"),
        ("S3 Storage", "[red]OFFLINE[/]", "Connection timed out (5s)"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("fake_settings", "expected_detail"),
    [
        (SimpleNamespace(storage_backend="local"), "Backend: local"),
        (SimpleNamespace(), "Backend: unknown"),
    ],
    ids=["local-backend", "missing-backend-attr"],
)
async def test_check_infra_skips_non_s3_and_missing_storage_backend(
    monkeypatch: pytest.MonkeyPatch,
    fake_settings: object,
    expected_detail: str,
) -> None:
    console = _RecordingConsole()
    monkeypatch.setattr(infra, "console", console)
    _install_ok_engine(monkeypatch)
    monkeypatch.setattr(infra, "get_cache", lambda: _StubCache())
    monkeypatch.setattr(
        infra,
        "get_nats_service",
        lambda: SimpleNamespace(connect=AsyncMock(), close=AsyncMock()),
    )
    monkeypatch.setattr(infra, "settings", fake_settings)

    await check_infra()

    assert len(console.tables) == 1
    rows = _table_rows(console.tables[0])
    assert rows[-1] == ("S3 Storage", "[yellow]SKIPPED[/]", expected_detail)
