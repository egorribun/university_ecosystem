from __future__ import annotations

from collections.abc import Iterator
from types import SimpleNamespace

import pytest

from app.utils import migrations


class _RecordingConnection:
    def __init__(self, rows: list[tuple[str]]) -> None:
        self._rows = rows
        self.statements: list[object] = []

    async def execute(self, statement: object) -> list[tuple[str]]:
        self.statements.append(statement)
        return self._rows


@pytest.fixture(autouse=True)
def _clean_migration_cache() -> Iterator[None]:
    migrations.reset_migration_cache()
    yield
    migrations.reset_migration_cache()


@pytest.mark.asyncio
async def test_migrations_are_current_refreshes_an_expired_entry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(migrations.time, "monotonic", lambda: 100.0)
    monkeypatch.setattr(
        migrations,
        "get_alembic_script",
        lambda: SimpleNamespace(get_heads=lambda: ["rev_head"]),
    )
    migrations._migration_cache["expires_at"] = 100.0
    migrations._migration_cache["result"] = (False, {"stale"}, {"old"})

    connection = _RecordingConnection([("rev_head",)])
    result = await migrations.migrations_are_current(conn=connection)

    assert result == (True, {"rev_head"}, {"rev_head"})
    assert len(connection.statements) == 1


@pytest.mark.asyncio
async def test_migrations_are_current_cache_expires_after_sixty_seconds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clock = [100.0]
    monkeypatch.setattr(migrations.time, "monotonic", lambda: clock[0])
    monkeypatch.setattr(
        migrations,
        "get_alembic_script",
        lambda: SimpleNamespace(get_heads=lambda: ["rev_head"]),
    )

    initial_conn = _RecordingConnection([("rev_head",)])
    cached_conn = _RecordingConnection([("rev_old",)])
    refreshed_conn = _RecordingConnection([("rev_old",)])

    first = await migrations.migrations_are_current(conn=initial_conn)
    clock[0] = 159.0
    second = await migrations.migrations_are_current(conn=cached_conn)
    clock[0] = 160.0
    third = await migrations.migrations_are_current(conn=refreshed_conn)

    assert first == (True, {"rev_head"}, {"rev_head"})
    assert second == (True, {"rev_head"}, {"rev_head"})
    assert cached_conn.statements == []
    assert third == (False, {"rev_old"}, {"rev_head"})
    assert len(refreshed_conn.statements) == 1


@pytest.mark.asyncio
async def test_migrations_are_current_raises_exact_error_without_conn_or_engine(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        migrations,
        "get_alembic_script",
        lambda: SimpleNamespace(get_heads=lambda: ["rev_head"]),
    )

    with pytest.raises(ValueError) as exc_info:
        await migrations.migrations_are_current()

    assert str(exc_info.value) == "Either conn or engine must be provided"
