"""Closure tests for UUID backfill mapping, batching, and rollback paths."""

from __future__ import annotations

import asyncio
import runpy
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import ClassVar
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID

import pytest
import pytest_asyncio
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from app.scripts import backfill_uuids
from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_get_user_id_map_skips_rows_without_uuid():
    session = AsyncMock()

    async def rows():
        yield SimpleNamespace(id=1, uuid_id=None)
        yield SimpleNamespace(id=2, uuid_id="uuid-2")

    session.stream.return_value = rows()

    fake_user = SimpleNamespace(id=MagicMock(), uuid_id=MagicMock())
    with (
        patch.object(backfill_uuids, "User", fake_user),
        patch.object(backfill_uuids, "select", return_value=MagicMock()),
    ):
        assert await backfill_uuids.get_user_id_map(session) == {2: "uuid-2"}


@pytest.mark.asyncio
async def test_backfill_own_uuids_normalizes_naive_timestamp_and_missing_field():
    class DummyModel:
        __tablename__ = "dummy"
        uuid_id = MagicMock()

    naive = datetime(2026, 1, 1, 12, 0)
    first = SimpleNamespace(uuid_id=None, created_at=naive)
    second = SimpleNamespace(uuid_id=None)
    empty = MagicMock()
    empty.scalars.return_value.all.return_value = []
    session = AsyncMock()
    result_first = MagicMock()
    result_first.scalars.return_value.all.return_value = [first]
    result_second = MagicMock()
    result_second.scalars.return_value.all.return_value = [second]
    session.execute.side_effect = [result_first, empty, result_second, empty]

    with (
        patch.object(
            backfill_uuids,
            "TABLES_OWN_ID",
            [(DummyModel, "created_at"), (DummyModel, None)],
        ),
        patch.object(backfill_uuids, "select", return_value=MagicMock()),
        patch.object(
            backfill_uuids, "generate_uuid7", side_effect=["uuid-1", "uuid-2"]
        ) as generate,
    ):
        await backfill_uuids.backfill_own_uuids(session)

    assert first.uuid_id == "uuid-1"
    assert second.uuid_id == "uuid-2"
    assert generate.call_args_list[0].args[0].tzinfo is UTC
    assert generate.call_args_list[1].args[0] is None


@pytest.mark.asyncio
async def test_backfill_foreign_uuids_counts_unknown_legacy_users_as_skipped():
    class DummyModel:
        __tablename__ = "dummy_fk"
        id = MagicMock()
        user_id = MagicMock()
        shadow_user_id = MagicMock()

    DummyModel.id.__gt__.return_value = MagicMock(name="after_page")

    linked = SimpleNamespace(id=10, user_id=1, shadow_user_id=None)
    skipped = SimpleNamespace(id=11, user_id=2, shadow_user_id=None)
    result = MagicMock()
    result.scalars.return_value.all.side_effect = [[linked, skipped], []]
    session = AsyncMock()
    session.execute.return_value = result

    with (
        patch.object(
            backfill_uuids,
            "TABLES_USER_FK",
            [(DummyModel, "user_id", "shadow_user_id")],
        ),
        patch.object(backfill_uuids, "select", return_value=MagicMock()),
    ):
        await backfill_uuids.backfill_foreign_uuids(session, {1: "uuid-1"})

    assert linked.shadow_user_id == "uuid-1"
    assert skipped.shadow_user_id is None
    assert session.commit.await_count == 2


@pytest.mark.asyncio
async def test_backfill_foreign_uuids_pages_past_unmapped_rows():
    class DummyModel:
        __tablename__ = "dummy_fk"
        id = MagicMock()
        user_id = MagicMock()
        shadow_user_id = MagicMock()

    DummyModel.id.__gt__.return_value = MagicMock(name="after_page")

    unmapped = SimpleNamespace(id=7, user_id=99, shadow_user_id=None)
    result = MagicMock()
    # A real database returns the unmapped row again unless the next page
    # starts after it; the keyset filter is what ends the scan.
    result.scalars.return_value.all.side_effect = [[unmapped], []]
    session = AsyncMock()
    session.execute.return_value = result
    select = MagicMock()

    with (
        patch.object(
            backfill_uuids,
            "TABLES_USER_FK",
            [(DummyModel, "user_id", "shadow_user_id")],
        ),
        patch.object(backfill_uuids, "select", select),
    ):
        await backfill_uuids.backfill_foreign_uuids(session, {})

    first, second = select.return_value.where.call_args_list
    assert len(first.args) == 2
    assert len(second.args) == 3
    DummyModel.id.__gt__.assert_called_once_with(7)
    assert second.args[2] is DummyModel.id.__gt__.return_value
    assert unmapped.shadow_user_id is None
    assert session.execute.await_count == 2


@pytest.mark.asyncio
async def test_main_rolls_back_after_backfill_failure():
    session = AsyncMock()
    session_context = MagicMock()
    session_context.__aenter__ = AsyncMock(return_value=session)
    session_context.__aexit__ = AsyncMock(return_value=False)

    with (
        patch.object(backfill_uuids, "async_session", return_value=session_context),
        patch.object(
            backfill_uuids,
            "backfill_own_uuids",
            new=AsyncMock(side_effect=RuntimeError("broken migration")),
        ),
        patch.object(backfill_uuids.logger, "error") as error,
    ):
        assert await backfill_uuids.main() == 1

    session.rollback.assert_awaited_once_with()
    error.assert_called_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("failed_phase", ["own", "map", "foreign", None])
async def test_main_status_preserves_phase_order_and_rollback(failed_phase):
    session = AsyncMock()
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=session)
    context.__aexit__ = AsyncMock(return_value=False)
    user_map = {1: "synthetic-uuid"}
    phases = {
        "own": AsyncMock(),
        "map": AsyncMock(return_value=user_map),
        "foreign": AsyncMock(),
    }
    if failed_phase is not None:
        phases[failed_phase].side_effect = RuntimeError("synthetic backfill failure")

    with (
        patch.object(backfill_uuids, "async_session", return_value=context),
        patch.object(backfill_uuids, "configure_logging"),
        patch.object(backfill_uuids, "backfill_own_uuids", phases["own"]),
        patch.object(backfill_uuids, "get_user_id_map", phases["map"]),
        patch.object(backfill_uuids, "backfill_foreign_uuids", phases["foreign"]),
        patch.object(backfill_uuids.logger, "info") as info,
        patch.object(backfill_uuids.logger, "error") as error,
    ):
        result = await backfill_uuids.main()

    assert result == (0 if failed_phase is None else 1)
    phases["own"].assert_awaited_once_with(session)
    if failed_phase == "own":
        phases["map"].assert_not_awaited()
    else:
        phases["map"].assert_awaited_once_with(session)
    if failed_phase in ("own", "map"):
        phases["foreign"].assert_not_awaited()
    else:
        phases["foreign"].assert_awaited_once_with(session, user_map)
    if failed_phase is None:
        session.rollback.assert_not_awaited()
        error.assert_not_called()
        info.assert_called_once_with("Backfill complete!")
    else:
        session.rollback.assert_awaited_once_with()
        error.assert_called_once()
        info.assert_not_called()
    context.__aexit__.assert_awaited_once_with(None, None, None)


@pytest.mark.parametrize("status", [0, 1])
def test_direct_entrypoint_propagates_main_status_without_extra_output(status, capsys):
    def run(coroutine):
        # The coroutine's own name survives mutmut's trampoline wrapper, whose
        # code object is named ``_trampoline_wrapper`` rather than ``main``.
        assert coroutine.__qualname__ == "main"
        coroutine.close()
        return status

    with patch.object(asyncio, "run", side_effect=run) as execute:
        with pytest.raises(SystemExit) as raised:
            runpy.run_path(str(Path(backfill_uuids.__file__)), run_name="__main__")

    assert raised.value.code == status
    execute.assert_called_once()
    output = capsys.readouterr()
    assert output.out == ""
    assert output.err == ""


class _Base(DeclarativeBase):
    pass


class _Account(_Base):
    __tablename__ = "backfill_accounts"

    id: Mapped[int] = mapped_column(primary_key=True)
    uuid_id: Mapped[str | None] = mapped_column(default=None)


class _Record(_Base):
    __tablename__ = "backfill_records"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int | None] = mapped_column(default=None)
    shadow_user_id: Mapped[str | None] = mapped_column(default=None)
    uuid_id: Mapped[str | None] = mapped_column(default=None)


@pytest.fixture
async def database():
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as connection:
        await connection.run_sync(_Base.metadata.create_all)
    async with async_sessionmaker(engine, expire_on_commit=False)() as session:
        yield session
    await engine.dispose()


def _events(entries):
    return [
        (entry["log_level"], entry["event"], entry.get("positional_args", ()))
        for entry in entries
    ]


@pytest.mark.asyncio
async def test_user_map_holds_every_account_that_has_a_uuid(database):
    database.add_all(
        [_Account(id=1, uuid_id="first"), _Account(id=2), _Account(id=3, uuid_id="c")]
    )
    await database.commit()

    with (
        patch.object(backfill_uuids, "User", _Account),
        patch.object(database, "stream", wraps=database.stream) as stream,
        captured_log_events(backfill_uuids) as entries,
    ):
        assert await backfill_uuids.get_user_id_map(database) == {1: "first", 3: "c"}

    assert stream.await_args.args[0].get_execution_options()["yield_per"] == 1000
    assert _events(entries) == [("info", "Building User ID map...", ())]


@pytest.mark.asyncio
async def test_own_uuids_are_written_in_pages_of_a_thousand(database):
    database.add_all([_Record(id=number) for number in range(1, 2002)])
    database.add(_Record(id=3000, uuid_id="kept"))
    await database.commit()
    numbers = iter(range(1, 2002))

    with (
        patch.object(backfill_uuids, "TABLES_OWN_ID", [(_Record, None)]),
        patch.object(
            backfill_uuids,
            "generate_uuid7",
            side_effect=lambda _ts: f"new-{next(numbers)}",
        ),
        patch.object(database, "commit", wraps=database.commit) as commit,
        captured_log_events(backfill_uuids) as entries,
    ):
        await backfill_uuids.backfill_own_uuids(database)

    stored = (await database.scalars(select(_Record.uuid_id))).all()
    assert len(set(stored)) == 2002
    assert None not in stored
    assert "kept" in stored
    assert commit.await_count == 3
    assert _events(entries) == [
        ("info", "Backfilling own UUIDs for %s...", ("backfill_records",)),
        ("info", "  Processed %s records for %s", (2001, "backfill_records")),
    ]


@pytest.mark.asyncio
async def test_foreign_uuids_are_linked_and_counted_across_pages(database):
    database.add_all(
        [_Record(id=number, user_id=1) for number in range(1, 1002)]
        + [_Record(id=number, user_id=2) for number in range(1002, 1005)]
        + [_Record(id=2000), _Record(id=2001, user_id=1, shadow_user_id="kept")]
    )
    await database.commit()
    # Without an explicit order SQLite answers in key order; reversed, the
    # keyset pages only cover every row when the query asks for the order.
    await database.execute(text("PRAGMA reverse_unordered_selects=ON"))

    with (
        patch.object(
            backfill_uuids,
            "TABLES_USER_FK",
            [(_Record, "user_id", "shadow_user_id")],
        ),
        patch.object(database, "commit", wraps=database.commit) as commit,
        captured_log_events(backfill_uuids) as entries,
    ):
        await backfill_uuids.backfill_foreign_uuids(database, {1: "linked"})

    stored = dict(
        (await database.execute(select(_Record.id, _Record.shadow_user_id))).all()
    )
    assert [stored[number] for number in (1, 1000, 1001)] == ["linked"] * 3
    assert [stored[number] for number in (1002, 1004, 2000, 2001)] == [
        None,
        None,
        None,
        "kept",
    ]
    # Two pages and the closing commit.
    assert commit.await_count == 3
    assert _events(entries) == [
        (
            "info",
            "Backfilling FKs for %s.%s...",
            ("backfill_records", "shadow_user_id"),
        ),
        (
            "info",
            "  Linked %s records (%s skipped) for %s",
            (1001, 3, "backfill_records"),
        ),
    ]


@pytest.mark.asyncio
async def test_a_failed_run_logs_the_cause():
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=AsyncMock())
    context.__aexit__ = AsyncMock(return_value=False)
    failure = RuntimeError("broken migration")

    with (
        patch.object(backfill_uuids, "async_session", return_value=context),
        patch.object(backfill_uuids, "configure_logging"),
        patch.object(
            backfill_uuids, "backfill_own_uuids", AsyncMock(side_effect=failure)
        ),
        captured_log_events(backfill_uuids) as entries,
    ):
        assert await backfill_uuids.main() == 1

    assert _events(entries) == [("error", "Backfill failed: %s", (failure,))]


class _LegacyAccount(_Base):
    __tablename__ = "accounts"

    id: Mapped[int] = mapped_column(primary_key=True)
    uuid_id: Mapped[UUID | None]


class _Post(_Base):
    __tablename__ = "posts"

    position: Mapped[int] = mapped_column(primary_key=True)
    id: Mapped[int] = mapped_column()
    uuid_id: Mapped[UUID | None]
    user_id: Mapped[int | None]
    shadow_user_id: Mapped[UUID | None]
    created_at: Mapped[datetime | None]

    # Rows are identified by "id", stored in another order than they are numbered.
    __mapper_args__: ClassVar = {"primary_key": [id]}


_PAGE = 1000


_OWNER = UUID("01890000-0000-7000-8000-000000000001")


_OTHER = UUID("01890000-0000-7000-8000-000000000002")


@pytest_asyncio.fixture
async def legacy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """One row more than a batch holds, in a database of its own."""
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'legacy.db'}")
    async with engine.begin() as connection:
        await connection.run_sync(_Base.metadata.create_all)
    monkeypatch.setattr(backfill_uuids, "User", _LegacyAccount)
    monkeypatch.setattr(backfill_uuids, "TABLES_OWN_ID", [(_Post, "created_at")])
    monkeypatch.setattr(
        backfill_uuids, "TABLES_USER_FK", [(_Post, "user_id", "shadow_user_id")]
    )
    async with AsyncSession(engine, expire_on_commit=False) as session:
        session.add_all(
            [_LegacyAccount(id=1, uuid_id=_OWNER), _LegacyAccount(id=2, uuid_id=None)]
        )
        rows = _PAGE + 1
        session.add_all(
            _Post(position=position, id=rows - position, user_id=2)
            for position in range(rows)
        )
        await session.commit()
        yield session
    await engine.dispose()


def _info(event: str, *arguments: object) -> dict[str, object]:
    line = {"event": event, "log_level": "info"}
    if arguments:
        line["positional_args"] = arguments
    return line


@pytest.mark.asyncio
async def test_the_user_map_streams_only_accounts_that_have_a_uuid(
    legacy: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    batches: list[object] = []
    stream = legacy.stream

    async def watched(statement):
        batches.append(statement.get_execution_options().get("yield_per"))
        return await stream(statement)

    monkeypatch.setattr(legacy, "stream", watched)

    with captured_log_events(backfill_uuids) as events:
        assert await backfill_uuids.get_user_id_map(legacy) == {1: _OWNER}

    assert batches == [_PAGE]
    assert events == [_info("Building User ID map...")]


@pytest.mark.asyncio
async def test_every_row_gets_its_own_uuid_one_batch_at_a_time(
    legacy: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    commits = AsyncMock(side_effect=legacy.commit)
    monkeypatch.setattr(legacy, "commit", commits)

    with captured_log_events(backfill_uuids) as events:
        await backfill_uuids.backfill_own_uuids(legacy)

    missing = select(func.count()).select_from(_Post).where(_Post.uuid_id.is_(None))
    assert await legacy.scalar(missing) == 0
    assert commits.await_count == 2
    assert events == [
        _info("Backfilling own UUIDs for %s...", "posts"),
        _info("  Processed %s records for %s", _PAGE + 1, "posts"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("user_map", "linked", "skipped"),
    [({}, 0, _PAGE + 1), ({2: _OTHER}, _PAGE + 1, 0)],
    ids=["unknown-owners", "known-owners"],
)
async def test_each_candidate_is_visited_once_and_counted(
    legacy: AsyncSession, user_map: dict, linked: int, skipped: int
) -> None:
    with captured_log_events(backfill_uuids) as events:
        await backfill_uuids.backfill_foreign_uuids(legacy, user_map)

    owned = select(func.count()).where(_Post.shadow_user_id == _OTHER)
    assert await legacy.scalar(owned) == linked
    assert events == [
        _info("Backfilling FKs for %s.%s...", "posts", "shadow_user_id"),
        _info("  Linked %s records (%s skipped) for %s", linked, skipped, "posts"),
    ]


@pytest.mark.asyncio
async def test_a_failed_backfill_is_reported_with_its_cause(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failure = RuntimeError("broken migration")
    context = MagicMock()
    context.__aenter__ = AsyncMock(return_value=AsyncMock())
    context.__aexit__ = AsyncMock(return_value=False)
    monkeypatch.setattr(backfill_uuids, "async_session", lambda: context)
    monkeypatch.setattr(backfill_uuids, "configure_logging", lambda: None)
    monkeypatch.setattr(
        backfill_uuids, "backfill_own_uuids", AsyncMock(side_effect=failure)
    )

    with captured_log_events(backfill_uuids) as events:
        assert await backfill_uuids.main() == 1

    assert events == [
        {
            "event": "Backfill failed: %s",
            "log_level": "error",
            "positional_args": (failure,),
        }
    ]
