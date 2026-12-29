"""Behaviour tests for stored object size metadata and S3 delete errors."""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest
from botocore.exceptions import BotoCoreError, HTTPClientError
from botocore.exceptions import ConnectionError as BotoConnectionError

from app.services import storage
from app.services.storage import S3Storage, StaticFSStorage, StoredObject
from tests.helpers.log_events import captured_log_events

STAMP = datetime(2030, 1, 1, 12, 0, tzinfo=UTC)


class _StatEntry:
    """Fake directory entry whose stat result depends on follow_symlinks."""

    def __init__(
        self,
        name: str,
        *,
        direct_mtime: datetime,
        direct_size: int,
        target_mtime: datetime,
        target_size: int,
    ) -> None:
        self.name = name
        self._direct_mtime = direct_mtime
        self._direct_size = direct_size
        self._target_mtime = target_mtime
        self._target_size = target_size

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        return True

    def stat(self, *, follow_symlinks: bool = True) -> SimpleNamespace:
        if follow_symlinks:
            return SimpleNamespace(
                st_mtime=self._target_mtime.timestamp(),
                st_size=self._target_size,
            )
        return SimpleNamespace(
            st_mtime=self._direct_mtime.timestamp(),
            st_size=self._direct_size,
        )


def test_stored_object_defaults_size_and_ignores_it_in_equality() -> None:
    default_item = StoredObject("docs/a.bin", STAMP)
    small_item = StoredObject("docs/a.bin", STAMP, 10)
    large_item = StoredObject("docs/a.bin", STAMP, 25)
    other_key = StoredObject("docs/b.bin", STAMP, 10)

    assert default_item.size == 0
    assert small_item.size == 10
    assert large_item.size == 25
    assert small_item == large_item
    assert small_item == default_item
    assert hash(small_item) == hash(large_item)
    assert small_item != other_key


@pytest.mark.asyncio
async def test_filesystem_list_objects_reports_exact_sizes_and_mtime(
    tmp_path: Path,
) -> None:
    directory = tmp_path / "docs"
    directory.mkdir()
    samples = [
        ("empty.bin", b"", STAMP),
        ("small.bin", b"hello", STAMP + timedelta(hours=2)),
        ("larger.bin", b"twelve bytes", STAMP + timedelta(hours=4)),
    ]
    for name, payload, mtime in samples:
        path = directory / name
        path.write_bytes(payload)
        atime = mtime + timedelta(days=1)
        os.utime(path, (atime.timestamp(), mtime.timestamp()))

    listed = await StaticFSStorage(tmp_path).list_objects("docs/", limit=10)

    by_key = {item.key: (item.last_modified, item.size) for item in listed}
    assert by_key == {
        f"docs/{name}": (mtime, len(payload)) for name, payload, mtime in samples
    }


@pytest.mark.asyncio
async def test_filesystem_list_objects_stats_entries_without_following_links(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "docs").mkdir()
    direct_mtime = STAMP
    target_mtime = STAMP + timedelta(days=2)
    entry = _StatEntry(
        "item.bin",
        direct_mtime=direct_mtime,
        direct_size=12,
        target_mtime=target_mtime,
        target_size=999,
    )

    @contextmanager
    def fake_scandir(_path: Any) -> Iterator[list[_StatEntry]]:
        yield [entry]

    monkeypatch.setattr(storage.os, "scandir", fake_scandir)

    listed = await StaticFSStorage(tmp_path).list_objects("docs/", limit=5)

    assert [(item.key, item.last_modified, item.size) for item in listed] == [
        ("docs/item.bin", direct_mtime, 12)
    ]


@pytest.mark.asyncio
async def test_s3_list_objects_reports_sizes_and_missing_default() -> None:
    client = AsyncMock()
    client.list_objects_v2 = AsyncMock(
        return_value={
            "IsTruncated": False,
            "Contents": [
                {"Key": "docs/sized.bin", "LastModified": STAMP, "Size": 123},
                {"Key": "docs/zero.bin", "LastModified": STAMP, "Size": 0},
                {"Key": "docs/missing.bin", "LastModified": STAMP},
            ],
        }
    )

    listed = await S3Storage(bucket="uploads", client=client).list_objects(
        "docs/", limit=10
    )

    assert [(item.key, item.last_modified, item.size) for item in listed] == [
        ("docs/sized.bin", STAMP, 123),
        ("docs/zero.bin", STAMP, 0),
        ("docs/missing.bin", STAMP, 0),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [
        BotoCoreError(),
        BotoConnectionError(error="lost"),
        HTTPClientError(error="reset"),
    ],
    ids=["base", "connection", "http-client"],
)
async def test_s3_delete_file_swallows_botocore_errors_and_logs_warning(
    error: BotoCoreError,
) -> None:
    client = AsyncMock()
    client.delete_object = AsyncMock(side_effect=error)
    backend = S3Storage(bucket="uploads", client=client)

    with captured_log_events(storage) as events:
        await backend.delete_file("docs/a.bin")

    client.delete_object.assert_awaited_once_with(Bucket="uploads", Key="docs/a.bin")
    assert events == [{"event": "s3_delete_failed", "log_level": "warning"}]


@pytest.mark.asyncio
async def test_s3_delete_file_propagates_unexpected_error() -> None:
    client = AsyncMock()
    client.delete_object = AsyncMock(side_effect=RuntimeError("unexpected"))
    backend = S3Storage(bucket="uploads", client=client)

    with captured_log_events(storage) as events:
        with pytest.raises(RuntimeError, match="unexpected"):
            await backend.delete_file("docs/a.bin")

    assert events == []
