"""Public CLI, confirmation, and deletion tests for reclaiming event images."""

from __future__ import annotations

import argparse
import io
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.pool import NullPool

from app.management import reclaim_event_images
from app.management.reclaim_event_images import (
    ReclaimResult,
    delete_orphans,
    main,
    run,
)
from app.services.storage import StoredObject
from tests.helpers.log_events import captured_log_events

_NOW = datetime(2030, 1, 10, 12, 0, tzinfo=UTC)
_OLD = _NOW - timedelta(hours=30)
_OLDEST = _NOW - timedelta(hours=40)


class _FakeStorage:
    def __init__(self, *, fail_with: Exception | None = None) -> None:
        self.deleted: list[str] = []
        self._fail_with = fail_with

    async def delete_file(self, key: str) -> None:
        if self._fail_with is not None:
            raise self._fail_with
        self.deleted.append(key)

    async def exists(self, key: str) -> bool:
        return False


class _FakeDb:
    def __init__(self) -> None:
        self.commit = AsyncMock()
        self.rollback = AsyncMock()


def test_cli_help_lists_exact_description_and_option_text(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("COLUMNS", "200")
    monkeypatch.setenv("PYTHON_COLORS", "0")
    monkeypatch.setattr(
        reclaim_event_images.settings, "event_image_orphan_retention_hours", 24
    )

    with pytest.raises(SystemExit) as stopped:
        main(["--help"])

    assert stopped.value.code == 0
    lines = [" ".join(line.split()) for line in capsys.readouterr().out.splitlines()]
    assert "List, and on request delete, unreferenced event images." in lines
    assert "--delete delete (default: only report)" in lines
    assert (
        "--confirm CODE the code a dry run printed for its list "
        "(required without a terminal)"
    ) in lines
    assert "--list print the key of every such object" in lines
    grace_index = lines.index("--grace-hours GRACE_HOURS")
    assert lines[grace_index + 1] == (
        "leave uploads younger than this alone (at least 1, default: 24)"
    )


def test_main_rejects_zero_grace_hours_and_accepts_one_with_null_pool(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("PYTHON_COLORS", "0")

    with pytest.raises(SystemExit) as rejected:
        main(["--grace-hours", "0"])

    assert rejected.value.code == 2
    error_lines = capsys.readouterr().err.splitlines()
    assert (
        error_lines[-1].split(": ", 1)[1] == "error: --grace-hours must be at least 1"
    )

    class _FakeConnectionContext:
        async def __aenter__(self) -> object:
            return object()

        async def __aexit__(
            self,
            _exc_type: object,
            _exc: object,
            _tb: object,
        ) -> bool:
            return False

    class _FakeEngine:
        def connect(self) -> _FakeConnectionContext:
            return _FakeConnectionContext()

        async def dispose(self) -> None:
            return None

    class _FakeSession:
        def __init__(self, *, bind: object) -> None:
            self.bind = bind

        async def __aenter__(self) -> _FakeSession:
            return self

        async def __aexit__(
            self,
            _exc_type: object,
            _exc: object,
            _tb: object,
        ) -> bool:
            return False

    engine_calls: list[tuple[str, dict[str, object]]] = []

    def _create_engine(url: str, **kwargs: object) -> _FakeEngine:
        engine_calls.append((url, kwargs))
        return _FakeEngine()

    monkeypatch.setattr(reclaim_event_images, "configure_logging", lambda: None)
    monkeypatch.setattr(
        reclaim_event_images.settings,
        "database_url",
        "sqlite+aiosqlite:///:memory:",
    )
    monkeypatch.setattr(reclaim_event_images, "create_async_engine", _create_engine)
    monkeypatch.setattr(reclaim_event_images, "AsyncSession", _FakeSession)
    monkeypatch.setattr(
        reclaim_event_images, "_get_storage_backend", lambda: _FakeStorage()
    )
    monkeypatch.setattr(
        reclaim_event_images,
        "why_references_cannot_be_trusted",
        AsyncMock(return_value="row_security_active"),
    )

    assert main(["--grace-hours", "1"]) == 2
    assert len(engine_calls) == 1
    url, kwargs = engine_calls[0]
    assert url == "sqlite+aiosqlite:///:memory:"
    assert "poolclass" in kwargs
    assert kwargs["poolclass"] is NullPool
    assert "hide_parameters" in kwargs
    assert kwargs["hide_parameters"] is True


@pytest.mark.asyncio
async def test_dry_run_prints_sorted_confirmation_code_and_uses_full_list_limit(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    orphans = [
        StoredObject("events/b.png", _OLD, 20),
        StoredObject("events/a.png", _OLDEST, 10),
    ]
    find_calls: list[tuple[object, object, datetime, int]] = []

    async def _find(
        db: object, storage: object, *, cutoff: datetime, limit: int
    ) -> list[StoredObject]:
        find_calls.append((db, storage, cutoff, limit))
        return orphans

    db = _FakeDb()
    storage = _FakeStorage()
    monkeypatch.setattr(
        reclaim_event_images,
        "why_references_cannot_be_trusted",
        AsyncMock(return_value=None),
    )
    monkeypatch.setattr(reclaim_event_images, "find_unreferenced_event_images", _find)

    args = argparse.Namespace(delete=False, confirm=None, list=True, grace_hours=24)
    status = await run(args, db, storage, now=_NOW)

    assert status == 0
    assert find_calls == [(db, storage, _NOW - timedelta(hours=24), 10_000_000)]
    output_lines = capsys.readouterr().out.splitlines()
    assert (
        "To delete exactly these objects without a terminal, run again with: "
        "--grace-hours 24 --delete --confirm 09ab3e387a8a"
    ) in output_lines
    assert "Dry run: nothing was deleted." in output_lines


@pytest.mark.asyncio
async def test_delete_refuses_wrong_confirm_code_and_missing_terminal(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    orphans = [
        StoredObject("events/b.png", _OLD, 20),
        StoredObject("events/a.png", _OLDEST, 10),
    ]
    db = _FakeDb()
    storage = _FakeStorage()
    monkeypatch.setattr(
        reclaim_event_images,
        "why_references_cannot_be_trusted",
        AsyncMock(return_value=None),
    )
    monkeypatch.setattr(
        reclaim_event_images,
        "find_unreferenced_event_images",
        AsyncMock(return_value=orphans),
    )

    wrong_args = argparse.Namespace(
        delete=True, confirm="000000000000", list=False, grace_hours=24
    )
    assert await run(wrong_args, db, storage, now=_NOW) == 1
    assert capsys.readouterr().err == (
        "This is not the list that code was made for. Nothing was deleted.\n"
    )
    assert storage.deleted == []

    monkeypatch.setattr(reclaim_event_images.sys, "stdin", io.StringIO(""))
    no_tty_args = argparse.Namespace(
        delete=True, confirm=None, list=False, grace_hours=24
    )
    assert await run(no_tty_args, db, storage, now=_NOW) == 1
    assert capsys.readouterr().err == (
        "No terminal: run without --delete first and pass the code it prints "
        "as --confirm. Nothing was deleted.\n"
    )
    assert storage.deleted == []


@pytest.mark.asyncio
async def test_delete_orphans_counts_kept_items_and_logs_reclaimed_and_summary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    orphans = [
        StoredObject("events/a.png", _OLDEST, 11),
        StoredObject("events/b.png", _OLD, 22),
        StoredObject("events/c.png", _OLD, 33),
    ]
    referenced = {"events/a.png": True, "events/b.png": True, "events/c.png": False}

    async def _is_referenced(_db: object, key: str) -> bool:
        return referenced[key]

    audit_service = SimpleNamespace(create_log=AsyncMock())
    db = _FakeDb()
    storage = _FakeStorage()
    monkeypatch.setattr(reclaim_event_images, "is_referenced", _is_referenced)
    monkeypatch.setattr(
        reclaim_event_images, "get_secure_audit_service", lambda: audit_service
    )

    with captured_log_events(reclaim_event_images) as events:
        result = await delete_orphans(db, storage, orphans)

    assert result == ReclaimResult(
        deleted=1,
        kept_now_referenced=2,
        failed=0,
        not_attempted=0,
        stopped_by=None,
    )
    assert storage.deleted == ["events/c.png"]
    assert events == [
        {
            "event": "event_image_reclaimed",
            "log_level": "info",
            "key": "events/c.png",
            "size": 33,
        },
        {
            "event": "event_image_reclaim_finished",
            "log_level": "info",
            "stopped_by": None,
            "deleted": 1,
            "kept_now_referenced": 2,
            "failed": 0,
            "not_attempted": 0,
        },
    ]


@pytest.mark.asyncio
async def test_delete_orphans_stops_on_storage_error_and_logs_reason(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    orphans = [
        StoredObject("events/a.png", _OLDEST, 11),
        StoredObject("events/b.png", _OLD, 22),
    ]
    audit_service = SimpleNamespace(create_log=AsyncMock())
    db = _FakeDb()
    storage = _FakeStorage(fail_with=RuntimeError("boom"))
    monkeypatch.setattr(
        reclaim_event_images, "is_referenced", AsyncMock(return_value=False)
    )
    monkeypatch.setattr(
        reclaim_event_images, "get_secure_audit_service", lambda: audit_service
    )

    with captured_log_events(reclaim_event_images) as events:
        result = await delete_orphans(db, storage, orphans)

    assert result == ReclaimResult(
        deleted=0,
        kept_now_referenced=0,
        failed=1,
        not_attempted=1,
        stopped_by="RuntimeError",
    )
    assert events == [
        {
            "event": "event_image_reclaim_finished",
            "log_level": "info",
            "stopped_by": "RuntimeError",
            "deleted": 0,
            "kept_now_referenced": 0,
            "failed": 1,
            "not_attempted": 1,
        }
    ]
