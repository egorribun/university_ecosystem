"""Behavioural tests for static and object storage edge cases."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from botocore.exceptions import ClientError

from app.services import storage
from app.services.storage import S3Storage, StaticFSStorage, StoredObject
from tests.helpers.log_events import captured_log_events

_DEFAULT_ORIGIN = "http://localhost:8000"
_PREFIX_ERROR = "Listing prefix must be plain path segments ending in '/'"
_UTC_STAMP = datetime(2030, 1, 2, 3, 4, 5, tzinfo=UTC)


def _static_storage(
    base_dir: Path,
    base_url: str = "/static",
    *,
    static_origin: str = _DEFAULT_ORIGIN,
) -> StaticFSStorage:
    return StaticFSStorage(base_dir, base_url=base_url, static_origin=static_origin)


def _client_error(
    response: dict[str, object], operation: str = "HeadObject"
) -> ClientError:
    return ClientError(response, operation)


class _FakeS3Store:
    """In-memory object store recording calls made at the S3 client boundary."""

    def __init__(
        self,
        *,
        objects: dict[tuple[str, str], bytes] | None = None,
        pages: list[dict[str, object]] | None = None,
        head_error: Exception | None = None,
        list_error: Exception | None = None,
        delete_error: Exception | None = None,
    ) -> None:
        self.objects: dict[tuple[str, str], bytes] = (
            dict(objects) if objects is not None else {}
        )
        self.pages: list[dict[str, object]] = list(pages) if pages is not None else []
        self.head_error = head_error
        self.list_error = list_error
        self.delete_error = delete_error
        self.calls: list[tuple[str, str, str]] = []
        self.list_calls: list[dict[str, object]] = []

    def _record(self, operation: str, bucket: str, key: str) -> None:
        self.calls.append((operation, bucket, key))

    async def delete_object(self, *, Bucket: str, Key: str) -> None:
        self._record("delete_object", Bucket, Key)
        if self.delete_error is not None:
            raise self.delete_error
        self.objects.pop((Bucket, Key), None)

    async def head_object(self, *, Bucket: str, Key: str) -> None:
        self._record("head_object", Bucket, Key)
        if self.head_error is not None:
            raise self.head_error
        if (Bucket, Key) not in self.objects:
            raise _client_error({"Error": {"Code": "404"}})

    async def list_objects_v2(self, **kwargs: object) -> dict[str, object]:
        self.list_calls.append(dict(kwargs))
        if self.list_error is not None:
            raise self.list_error
        if not self.pages:
            raise AssertionError(f"Unexpected list_objects_v2 call: {kwargs!r}")
        return self.pages.pop(0)


def _s3_storage(
    store: _FakeS3Store,
    *,
    bucket: str = "media",
    base_url: str | None = None,
    endpoint_url: str | None = None,
) -> S3Storage:
    return S3Storage(
        bucket=bucket,
        client=store,
        base_url=base_url,
        endpoint_url=endpoint_url,
    )


def _write_dated(path: Path, data: bytes, when: datetime) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    stamp = when.timestamp()
    os.utime(path, (stamp, stamp))


class _FakeDirEntry:
    """Directory entry stub that enforces bool follow_symlinks semantics."""

    def __init__(
        self,
        name: str,
        *,
        file_when_following: bool = False,
        file_without_following: bool = False,
        direct_mtime: datetime = _UTC_STAMP,
        direct_size: int = 0,
        target_mtime: datetime = _UTC_STAMP + timedelta(days=1),
        target_size: int = 999,
    ) -> None:
        self.name = name
        self._file_when_following = file_when_following
        self._file_without_following = file_without_following
        self._direct_mtime = direct_mtime
        self._direct_size = direct_size
        self._target_mtime = target_mtime
        self._target_size = target_size
        self.is_file_flags: list[bool] = []
        self.stat_flags: list[bool] = []

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        if not isinstance(follow_symlinks, bool):
            raise TypeError("follow_symlinks must be a bool")
        self.is_file_flags.append(follow_symlinks)
        return (
            self._file_when_following
            if follow_symlinks
            else self._file_without_following
        )

    def stat(self, *, follow_symlinks: bool = True) -> SimpleNamespace:
        if not isinstance(follow_symlinks, bool):
            raise TypeError("follow_symlinks must be a bool")
        if not self._file_without_following:
            raise AssertionError("stat must not be called for skipped entry")
        self.stat_flags.append(follow_symlinks)
        if follow_symlinks:
            return SimpleNamespace(
                st_mtime=self._target_mtime.timestamp(),
                st_size=self._target_size,
            )
        return SimpleNamespace(
            st_mtime=self._direct_mtime.timestamp(),
            st_size=self._direct_size,
        )


def test_canonical_file_url_rejects_symlink_component_in_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    storage_root = tmp_path / "storage"
    backend = _static_storage(storage_root)
    real_is_symlink = Path.is_symlink

    def fake_is_symlink(path: Path) -> bool:
        if path == storage_root / "chat_uploads":
            return True
        return real_is_symlink(path)

    monkeypatch.setattr(Path, "is_symlink", fake_is_symlink)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url("chat_uploads/note.txt")

    assert str(raised.value) == "Symlink detected in path at chat_uploads"
    assert not storage_root.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("backend_kind", ["s3", "static"])
@pytest.mark.parametrize(
    "prefix",
    [
        "/",
        "/docs/",
        "./",
        "docs\x00/",
        "docs\x1f/",
        "docs\n/",
        "docs\x7f/",
        "docs\\",
    ],
)
async def test_list_objects_rejects_invalid_prefixes_without_logging(
    backend_kind: str,
    prefix: str,
    tmp_path: Path,
) -> None:
    store = _FakeS3Store()
    backend: S3Storage | StaticFSStorage = (
        _s3_storage(store) if backend_kind == "s3" else _static_storage(tmp_path)
    )

    with captured_log_events(storage, "logger") as events:
        with pytest.raises(ValueError) as exc_info:
            await backend.list_objects(prefix, limit=1)

    assert str(exc_info.value) == _PREFIX_ERROR
    assert events == []
    if backend_kind == "s3":
        assert store.list_calls == []


@pytest.mark.asyncio
async def test_s3_list_objects_zero_limit_returns_empty_without_calling_store() -> None:
    store = _FakeS3Store()
    backend = _s3_storage(store)

    assert await backend.list_objects("docs/", limit=0) == []
    assert store.list_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", [1000, 1500])
async def test_s3_list_objects_clamps_max_keys(limit: int) -> None:
    store = _FakeS3Store(pages=[{"IsTruncated": False}])
    backend = _s3_storage(store)

    with captured_log_events(storage, "logger") as events:
        listed = await backend.list_objects("docs/", limit=limit)

    assert listed == []
    assert store.list_calls == [{"Bucket": "media", "Prefix": "docs/", "MaxKeys": 1000}]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("page", "limit", "expected"),
    [
        (
            {
                "IsTruncated": False,
                "NextContinuationToken": "unused-token",
                "Contents": [
                    {"Key": "docs/a.bin", "LastModified": _UTC_STAMP, "Size": 1},
                    {"Key": "docs/b.bin", "LastModified": _UTC_STAMP, "Size": 2},
                ],
            },
            4,
            [("docs/a.bin", _UTC_STAMP, 1), ("docs/b.bin", _UTC_STAMP, 2)],
        ),
        (
            {
                "IsTruncated": True,
                "NextContinuationToken": "",
                "Contents": [
                    {"Key": "docs/only.txt", "LastModified": _UTC_STAMP, "Size": 7}
                ],
            },
            4,
            [("docs/only.txt", _UTC_STAMP, 7)],
        ),
        (
            {
                "IsTruncated": True,
                "Contents": [
                    {"Key": "docs/only.bin", "LastModified": _UTC_STAMP, "Size": 1}
                ],
            },
            3,
            [("docs/only.bin", _UTC_STAMP, 1)],
        ),
        (
            {
                "IsTruncated": True,
                "NextContinuationToken": "never-used",
                "Contents": [
                    {"Key": "docs/one.bin", "LastModified": _UTC_STAMP, "Size": 1},
                    {"Key": "docs/two.bin", "LastModified": _UTC_STAMP, "Size": 2},
                ],
            },
            2,
            [("docs/one.bin", _UTC_STAMP, 1), ("docs/two.bin", _UTC_STAMP, 2)],
        ),
        ({}, 2, []),
    ],
    ids=[
        "not-truncated-with-stray-token",
        "truncated-with-empty-token",
        "truncated-without-token",
        "limit-reached-on-page-one",
        "missing-contents",
    ],
)
async def test_s3_list_objects_stops_at_page_and_limit_boundaries(
    page: dict[str, object],
    limit: int,
    expected: list[tuple[str, datetime, int]],
) -> None:
    store = _FakeS3Store(pages=[page])
    backend = _s3_storage(store)

    listed = await backend.list_objects("docs/", limit=limit)

    assert [(item.key, item.last_modified, item.size) for item in listed] == expected
    assert store.list_calls == [
        {"Bucket": "media", "Prefix": "docs/", "MaxKeys": limit}
    ]


@pytest.mark.asyncio
async def test_s3_list_objects_paginates_filters_direct_children_and_normalizes_utc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    naive_time = datetime(2030, 1, 2, 10, 0)
    offset_zone = timezone(timedelta(hours=3))
    offset_time = datetime(2030, 1, 2, 13, 0, tzinfo=offset_zone)
    store = _FakeS3Store(
        pages=[
            {
                "IsTruncated": True,
                "NextContinuationToken": "page-2-tok",
                "Contents": [
                    {"Key": "docs/", "LastModified": _UTC_STAMP, "Size": 0},
                    {
                        "Key": "docs/sub/nested.jpg",
                        "LastModified": _UTC_STAMP,
                        "Size": 5,
                    },
                    {"Key": "docs/naive.bin", "LastModified": naive_time, "Size": 11},
                    {"Key": "docs/aware.bin", "LastModified": offset_time, "Size": 22},
                ],
            },
            {
                "IsTruncated": False,
                "Contents": [
                    {"Key": "docs/third.bin", "LastModified": _UTC_STAMP, "Size": 33},
                    {"Key": "docs/fourth.bin", "LastModified": _UTC_STAMP, "Size": 44},
                ],
            },
        ]
    )
    backend = _s3_storage(store)
    timeouts: list[float | None] = []
    real_timeout = storage.asyncio.timeout

    def _record_timeout(delay: float | None) -> asyncio.Timeout:
        timeouts.append(delay)
        return real_timeout(delay)

    with monkeypatch.context() as patch:
        patch.setattr(storage.asyncio, "timeout", _record_timeout)
        listed = await backend.list_objects("docs/", limit=3)

    assert store.list_calls == [
        {"Bucket": "media", "Prefix": "docs/", "MaxKeys": 3},
        {
            "Bucket": "media",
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
    assert listed[2].last_modified == _UTC_STAMP


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_factory",
    [
        lambda: _client_error({"Error": {"Code": "403"}}, "ListObjectsV2"),
        lambda: ConnectionError("dropped"),
    ],
    ids=["client-forbidden", "connection"],
)
async def test_s3_list_objects_propagates_store_errors(
    error_factory: Callable[[], Exception],
) -> None:
    error = error_factory()
    store = _FakeS3Store(list_error=error)
    backend = _s3_storage(store)

    with captured_log_events(storage, "logger") as events:
        with pytest.raises(type(error)) as exc_info:
            await backend.list_objects("docs/", limit=3)

    assert exc_info.value is error
    assert store.list_calls == [{"Bucket": "media", "Prefix": "docs/", "MaxKeys": 3}]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_factory",
    [
        lambda: _client_error({"Error": {"Code": "404"}}, "DeleteObject"),
        lambda: ConnectionError("lost"),
    ],
    ids=["client-404", "connection"],
)
async def test_s3_quarantine_delete_propagates_delete_errors_before_head(
    error_factory: Callable[[], Exception],
) -> None:
    key = "quarantine/item.bin"
    failure = error_factory()
    store = _FakeS3Store(delete_error=failure)
    backend = _s3_storage(store)

    with pytest.raises(type(failure)) as err:
        await backend.delete_quarantine_key(key)

    assert err.value is failure
    assert store.calls == [("delete_object", "media", key)]


@pytest.mark.asyncio
async def test_list_objects_returns_empty_for_empty_and_file_prefixes(
    tmp_path: Path,
) -> None:
    (tmp_path / "empty").mkdir()
    (tmp_path / "plain").write_bytes(b"not a directory")
    backend = _static_storage(tmp_path)

    for prefix in ("empty/", "plain/"):
        assert await backend.list_objects(prefix, limit=5) == []


@pytest.mark.asyncio
async def test_list_objects_skips_directories_and_links_and_keeps_scanning(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    kept_stamp = datetime(2030, 5, 6, 7, 8, 9, tzinfo=UTC)
    _write_dated(tmp_path / "docs/kept.txt", b"inside", kept_stamp)
    _write_dated(tmp_path / "docs/sub/ignored.txt", b"nested", kept_stamp)
    backend = _static_storage(tmp_path)

    real_listed = await backend.list_objects("docs/", limit=5)

    assert len(real_listed) == 1
    real_item = real_listed[0]
    assert real_item == StoredObject("docs/kept.txt", kept_stamp, 6)
    assert real_item.last_modified.tzinfo is UTC
    assert real_item.size == 6

    subdir = _FakeDirEntry(
        "subdir",
        file_when_following=False,
        file_without_following=False,
    )
    link = _FakeDirEntry(
        "link.bin",
        file_when_following=True,
        file_without_following=False,
    )
    after = _FakeDirEntry(
        "after.bin",
        file_when_following=True,
        file_without_following=True,
        direct_mtime=_UTC_STAMP,
        direct_size=7,
        target_size=999,
    )
    entries = [subdir, link, after]

    @contextmanager
    def fake_scandir(_path: os.PathLike[str]) -> Iterator[list[_FakeDirEntry]]:
        yield entries

    with monkeypatch.context() as patch:
        patch.setattr(storage.os, "scandir", fake_scandir)
        listed = await backend.list_objects("docs/", limit=5)

    assert listed == [StoredObject("docs/after.bin", _UTC_STAMP, 7)]
    assert listed[0].last_modified == _UTC_STAMP
    assert listed[0].size == 7
    assert subdir.is_file_flags == [False]
    assert link.is_file_flags == [False]
    assert subdir.stat_flags == []
    assert link.stat_flags == []
    assert after.is_file_flags == [False]
    assert after.stat_flags == [False]


@pytest.mark.asyncio
async def test_list_objects_stops_at_exact_limit(tmp_path: Path) -> None:
    directory = tmp_path / "docs"
    directory.mkdir()
    for name in ("one.bin", "two.bin", "three.bin"):
        (directory / name).write_bytes(name.encode("utf-8"))

    backend = _static_storage(tmp_path)
    single = await backend.list_objects("docs/", limit=1)
    empty = await backend.list_objects("docs/", limit=0)

    assert isinstance(single, list)
    assert len(single) == 1
    assert single[0].key in {"docs/one.bin", "docs/two.bin", "docs/three.bin"}
    assert empty == []


@pytest.mark.asyncio
async def test_list_objects_rejects_symlinked_prefix_component(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    base = tmp_path / "base"
    target = base / "docs"
    real_is_symlink = Path.is_symlink

    def is_symlink(path: Path) -> bool:
        if path == target:
            return True
        return real_is_symlink(path)

    monkeypatch.setattr(Path, "is_symlink", is_symlink)

    with pytest.raises(ValueError, match=r"^Symlink detected in path at docs$"):
        await _static_storage(base).list_objects("docs/", limit=1)


@pytest.mark.asyncio
async def test_list_objects_propagates_scandir_os_error_without_logging(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    (tmp_path / "docs").mkdir()

    def fail_scandir(_path: os.PathLike[str]) -> Iterator[object]:
        raise PermissionError("denied")

    monkeypatch.setattr(storage.os, "scandir", fail_scandir)

    with captured_log_events(storage, "logger") as events:
        with pytest.raises(PermissionError, match=r"^denied$"):
            await _static_storage(tmp_path).list_objects("docs/", limit=5)

    assert events == []
