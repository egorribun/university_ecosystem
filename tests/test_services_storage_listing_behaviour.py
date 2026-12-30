"""Behaviour tests for directory and S3 object listing boundaries."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import storage
from app.services.storage import S3Storage, StaticFSStorage, StoredObject

_STAMP = datetime(2030, 1, 1, 12, 0, tzinfo=UTC)


class _DirEntry:
    """Directory entry stub that enforces bool follow_symlinks semantics."""

    def __init__(
        self,
        name: str,
        *,
        file_when_following: bool,
        file_without_following: bool,
        direct_mtime: datetime = _STAMP,
        direct_size: int = 0,
        target_mtime: datetime = _STAMP + timedelta(days=1),
        target_size: int = 999,
    ) -> None:
        self.name = name
        self._file_when_following = file_when_following
        self._file_without_following = file_without_following
        self._direct_mtime = direct_mtime
        self._direct_size = direct_size
        self._target_mtime = target_mtime
        self._target_size = target_size

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        if not isinstance(follow_symlinks, bool):
            raise TypeError("follow_symlinks must be a bool")
        return (
            self._file_when_following
            if follow_symlinks
            else self._file_without_following
        )

    def stat(self, *, follow_symlinks: bool = True) -> SimpleNamespace:
        if not isinstance(follow_symlinks, bool):
            raise TypeError("follow_symlinks must be a bool")
        if follow_symlinks:
            return SimpleNamespace(
                st_mtime=self._target_mtime.timestamp(),
                st_size=self._target_size,
            )
        return SimpleNamespace(
            st_mtime=self._direct_mtime.timestamp(),
            st_size=self._direct_size,
        )


class _FakeS3Client:
    """Minimal S3 client boundary recording list_objects_v2 arguments."""

    def __init__(self, pages: list[dict[str, object]]) -> None:
        self._pages = list(pages)
        self.calls: list[dict[str, object]] = []

    async def list_objects_v2(self, **kwargs: object) -> dict[str, object]:
        self.calls.append(dict(kwargs))
        return self._pages.pop(0)


@pytest.mark.asyncio
async def test_filesystem_list_objects_ignores_links_and_subdirectories_before_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    directory = tmp_path / "docs"
    directory.mkdir()
    (directory / "a-subdir").mkdir()
    (directory / "b-file.bin").write_bytes(b"data")

    real_listed = await StaticFSStorage(tmp_path).list_objects("docs/", limit=10)
    assert [item.key for item in real_listed] == ["docs/b-file.bin"]

    entries = [
        _DirEntry(
            "subdir",
            file_when_following=False,
            file_without_following=False,
        ),
        _DirEntry(
            "link.bin",
            file_when_following=True,
            file_without_following=False,
        ),
        _DirEntry(
            "after.bin",
            file_when_following=True,
            file_without_following=True,
            direct_mtime=_STAMP,
            direct_size=7,
            target_size=999,
        ),
    ]

    @contextmanager
    def fake_scandir(_path: Path) -> Iterator[list[_DirEntry]]:
        yield entries

    with monkeypatch.context() as patch:
        patch.setattr(storage.os, "scandir", fake_scandir)
        listed = await StaticFSStorage(tmp_path).list_objects("docs/", limit=10)

    assert len(listed) == 1
    assert listed[0] == StoredObject("docs/after.bin", _STAMP, 7)
    assert listed[0].last_modified == _STAMP
    assert listed[0].size == 7


@pytest.mark.asyncio
async def test_filesystem_list_objects_stops_at_exact_limit(tmp_path: Path) -> None:
    directory = tmp_path / "docs"
    directory.mkdir()
    for name in ("one.bin", "two.bin", "three.bin"):
        (directory / name).write_bytes(name.encode("utf-8"))

    backend = StaticFSStorage(tmp_path)
    single = await backend.list_objects("docs/", limit=1)
    empty = await backend.list_objects("docs/", limit=0)

    assert isinstance(single, list)
    assert len(single) == 1
    assert single[0].key in {"docs/one.bin", "docs/two.bin", "docs/three.bin"}
    assert empty == []


@pytest.mark.asyncio
async def test_s3_list_objects_paginates_filters_direct_children_and_normalizes_utc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    naive_time = datetime(2030, 1, 2, 10, 0)
    offset_zone = timezone(timedelta(hours=3))
    offset_time = datetime(2030, 1, 2, 13, 0, tzinfo=offset_zone)
    client = _FakeS3Client(
        [
            {
                "IsTruncated": True,
                "NextContinuationToken": "page-2-tok",
                "Contents": [
                    {"Key": "docs/", "LastModified": _STAMP, "Size": 0},
                    {"Key": "docs/sub/nested.jpg", "LastModified": _STAMP, "Size": 5},
                    {"Key": "docs/naive.bin", "LastModified": naive_time, "Size": 11},
                    {"Key": "docs/aware.bin", "LastModified": offset_time, "Size": 22},
                ],
            },
            {
                "IsTruncated": False,
                "Contents": [
                    {"Key": "docs/third.bin", "LastModified": _STAMP, "Size": 33},
                    {"Key": "docs/fourth.bin", "LastModified": _STAMP, "Size": 44},
                ],
            },
        ]
    )
    timeouts: list[float | None] = []
    real_timeout = storage.asyncio.timeout

    def _record_timeout(delay: float | None) -> asyncio.Timeout:
        timeouts.append(delay)
        return real_timeout(delay)

    with monkeypatch.context() as patch:
        patch.setattr(storage.asyncio, "timeout", _record_timeout)
        listed = await S3Storage(bucket="uploads", client=client).list_objects(
            "docs/", limit=3
        )

    assert client.calls == [
        {"Bucket": "uploads", "Prefix": "docs/", "MaxKeys": 3},
        {
            "Bucket": "uploads",
            "Prefix": "docs/",
            "MaxKeys": 3,
            "ContinuationToken": "page-2-tok",
        },
    ]
    assert timeouts == [storage._S3_READ_TIMEOUT, storage._S3_READ_TIMEOUT]
    assert all(delay is not None for delay in timeouts)
    assert isinstance(listed, list)
    assert len(listed) == 3
    assert [(item.key, item.size) for item in listed] == [
        ("docs/naive.bin", 11),
        ("docs/aware.bin", 22),
        ("docs/third.bin", 33),
    ]
    assert listed[0].last_modified == datetime(2030, 1, 2, 10, 0, tzinfo=UTC)
    assert listed[0].last_modified.tzinfo == UTC
    assert listed[1].last_modified == offset_time
    assert listed[1].last_modified.utcoffset() == timedelta(hours=3)
    assert listed[2].last_modified == _STAMP


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("page", "limit", "expected_keys"),
    [
        (
            {
                "IsTruncated": False,
                "NextContinuationToken": "should-stop",
                "Contents": [
                    {"Key": "docs/a.bin", "LastModified": _STAMP, "Size": 1},
                    {"Key": "docs/b.bin", "LastModified": _STAMP, "Size": 2},
                ],
            },
            3,
            ["docs/a.bin", "docs/b.bin"],
        ),
        (
            {
                "IsTruncated": True,
                "Contents": [
                    {"Key": "docs/only.bin", "LastModified": _STAMP, "Size": 1},
                ],
            },
            3,
            ["docs/only.bin"],
        ),
        (
            {
                "IsTruncated": True,
                "NextContinuationToken": "never-used",
                "Contents": [
                    {"Key": "docs/one.bin", "LastModified": _STAMP, "Size": 1},
                    {"Key": "docs/two.bin", "LastModified": _STAMP, "Size": 2},
                ],
            },
            2,
            ["docs/one.bin", "docs/two.bin"],
        ),
        ({}, 2, []),
    ],
    ids=[
        "not-truncated-with-stray-token",
        "truncated-without-token",
        "limit-reached-on-page-one",
        "missing-contents",
    ],
)
async def test_s3_list_objects_stops_at_page_and_limit_boundaries(
    page: dict[str, object],
    limit: int,
    expected_keys: list[str],
) -> None:
    client = _FakeS3Client([page])

    listed = await S3Storage(bucket="uploads", client=client).list_objects(
        "docs/", limit=limit
    )

    assert len(client.calls) == 1
    assert client.calls[0] == {
        "Bucket": "uploads",
        "Prefix": "docs/",
        "MaxKeys": limit,
    }
    assert [item.key for item in listed] == expected_keys
