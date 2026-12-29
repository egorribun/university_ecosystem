"""Behavioural tests for static and object storage edge cases."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from types import TracebackType

import pytest
from botocore.exceptions import ClientError
from botocore.exceptions import ConnectionError as BotoConnectionError

from app.services import storage
from app.services.storage import S3Storage, StaticFSStorage, StoredObject
from tests.helpers.log_events import captured_log_events

_DEFAULT_ORIGIN = "http://localhost:8000"
_CF_UNSAFE_KEY = "Canonical attachment key contains unsafe URL characters"
_CF_UNSAFE_BASE = "Static base URL cannot identify a private attachment"
_PREFIX_ERROR = "Listing prefix must be plain path segments ending in '/'"
_UTC_STAMP = datetime(2030, 1, 2, 3, 4, 5, tzinfo=UTC)
_NON_UTC_ZONE = timezone(timedelta(hours=2))
_NON_UTC_STAMP = datetime(2030, 1, 2, 5, 4, 5, tzinfo=_NON_UTC_ZONE)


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


class _FakeBody:
    def __init__(self, data: bytes) -> None:
        self._data = data

    async def __aenter__(self) -> _FakeBody:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> None:
        return None

    async def read(self, size: int | None = None) -> bytes:
        chunk = self._data if size is None else self._data[:size]
        self._data = self._data[len(chunk) :]
        return chunk


class _FakeS3Store:
    """In-memory object store recording calls made at the S3 client boundary."""

    def __init__(
        self,
        *,
        objects: dict[tuple[str, str], bytes] | None = None,
        pages: list[dict[str, object]] | None = None,
        trace: list[tuple[object, ...]] | None = None,
        head_error: Exception | None = None,
        list_error: Exception | None = None,
        delete_error: Exception | None = None,
    ) -> None:
        self.objects: dict[tuple[str, str], bytes] = (
            dict(objects) if objects is not None else {}
        )
        self.pages: list[dict[str, object]] = list(pages) if pages is not None else []
        self.trace = trace
        self.head_error = head_error
        self.list_error = list_error
        self.delete_error = delete_error
        self.calls: list[tuple[str, str, str]] = []
        self.list_calls: list[dict[str, object]] = []

    def _record(self, operation: str, bucket: str, key: str) -> None:
        self.calls.append((operation, bucket, key))
        if self.trace is not None:
            self.trace.append((operation, bucket, key))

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

    async def get_object(self, *, Bucket: str, Key: str) -> dict[str, _FakeBody]:
        self._record("get_object", Bucket, Key)
        if (Bucket, Key) not in self.objects:
            raise _client_error({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return {"Body": _FakeBody(self.objects[(Bucket, Key)])}

    async def list_objects_v2(self, **kwargs: object) -> dict[str, object]:
        self.list_calls.append(dict(kwargs))
        if self.trace is not None:
            self.trace.append(
                ("list_objects_v2", kwargs.get("Bucket"), kwargs.get("Prefix"))
            )
        if self.list_error is not None:
            raise self.list_error
        if not self.pages:
            raise AssertionError(f"Unexpected list_objects_v2 call: {kwargs!r}")
        return self.pages.pop(0)


class _RecordingTimeout:
    """Wraps a real asyncio timeout context to record its deadline and scope."""

    def __init__(
        self,
        inner: asyncio.Timeout,
        trace: list[tuple[object, ...]],
        delay: float | None,
    ) -> None:
        self._inner = inner
        self._trace = trace
        self._delay = delay

    async def __aenter__(self) -> asyncio.Timeout:
        self._trace.append(("timeout_enter", self._delay))
        return await self._inner.__aenter__()

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc_val: BaseException | None,
        exc_tb: TracebackType | None,
    ) -> bool | None:
        self._trace.append(("timeout_exit",))
        return await self._inner.__aexit__(exc_type, exc_val, exc_tb)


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
    """Directory entry standing in for non-regular entries during scanning."""

    def __init__(self, name: str) -> None:
        self.name = name
        self.is_file_flags: list[bool] = []

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        self.is_file_flags.append(follow_symlinks)
        return False

    def stat(self, *, follow_symlinks: bool = True) -> None:
        del follow_symlinks
        raise AssertionError("stat must not be called for skipped entry")


def _prepend_entries(
    monkeypatch: pytest.MonkeyPatch,
    leading: list[_FakeDirEntry],
) -> None:
    real_scandir = os.scandir

    @contextmanager
    def scandir(path: os.PathLike[str]) -> Iterator[list[object]]:
        with real_scandir(path) as real_entries:
            yield [*leading, *real_entries]

    monkeypatch.setattr(storage.os, "scandir", scandir)


@pytest.mark.parametrize(
    ("base_url", "static_origin", "relative_path", "expected"),
    [
        (
            "",
            _DEFAULT_ORIGIN,
            "chat_uploads/note.txt",
            "http://localhost:8000/chat_uploads/note.txt",
        ),
        (
            "media",
            "https://media.example.test",
            "chat_uploads/note.txt",
            "https://media.example.test/media/chat_uploads/note.txt",
        ),
        (
            "/a//b",
            _DEFAULT_ORIGIN,
            "chat_uploads/note.txt",
            "http://localhost:8000/a//b/chat_uploads/note.txt",
        ),
        (
            "https://files.example.test",
            "https://ignored.example.test",
            "chat_uploads/note.txt",
            "https://files.example.test/chat_uploads/note.txt",
        ),
        (
            "https://[::1]/uploads",
            "https://ignored.example.test",
            "chat_uploads/note.txt",
            "https://[::1]/uploads/chat_uploads/note.txt",
        ),
        (
            "https://[::1]:8123/uploads",
            "https://ignored.example.test",
            "chat_uploads/note.txt",
            "https://[::1]:8123/uploads/chat_uploads/note.txt",
        ),
        (
            "https://files.example.test/uploads%20name",
            "https://ignored.example.test",
            "chat_uploads/note.txt",
            "https://files.example.test/uploads%20name/chat_uploads/note.txt",
        ),
        (
            "/static",
            _DEFAULT_ORIGIN,
            "  /chat_uploads/note.txt/  ",
            "http://localhost:8000/static/chat_uploads/note.txt",
        ),
        (
            "/static",
            _DEFAULT_ORIGIN,
            "..a/.hidden",
            "http://localhost:8000/static/..a/.hidden",
        ),
        ("/static", _DEFAULT_ORIGIN, "a//b", "http://localhost:8000/static/a/b"),
        ("/static", _DEFAULT_ORIGIN, "a/./b", "http://localhost:8000/static/a/b"),
    ],
)
def test_canonical_file_url_builds_identity_for_valid_inputs(
    tmp_path: Path,
    base_url: str,
    static_origin: str,
    relative_path: str,
    expected: str,
) -> None:
    storage_root = tmp_path / "storage"
    backend = _static_storage(storage_root, base_url, static_origin=static_origin)

    result = backend.canonical_file_url(relative_path)

    assert result == expected
    assert not storage_root.exists()


@pytest.mark.parametrize(
    "relative_path",
    [
        "chat_uploads/note:final.txt",
        "chat_uploads/note+1.txt",
        "chat_uploads/note=1.txt",
        "chat_uploads/note&1.txt",
        "chat_uploads/note\x01.txt",
        "chat_uploads/note\x7f.txt",
        "chat_uploads/note\ntail.txt",
        "chat_uploads/café.txt",
    ],
)
def test_canonical_file_url_rejects_unsafe_url_characters_in_key(
    tmp_path: Path, relative_path: str
) -> None:
    storage_root = tmp_path / "storage"
    backend = _static_storage(storage_root)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url(relative_path)

    assert str(raised.value) == _CF_UNSAFE_KEY
    assert not storage_root.exists()


@pytest.mark.parametrize(
    ("base_url", "expect_suppressed_cause"),
    [
        ("/a\x1bb", False),
        (" /static", False),
        ("/static ", False),
        ("/a\u00a0b", False),
        ("/static:v1", False),
        ("http://", False),
        ("https://files.example.test\\uploads", False),
        ("https://files.example.test/a\x01b", False),
        ("https://files.example.test/a b", False),
        ("https://reader@files.example.test/uploads", True),
    ],
)
def test_canonical_file_url_rejects_disallowed_base_url_shapes(
    tmp_path: Path, base_url: str, expect_suppressed_cause: bool
) -> None:
    storage_root = tmp_path / "storage"
    backend = _static_storage(storage_root, base_url)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url("chat_uploads/note.txt")

    assert str(raised.value) == _CF_UNSAFE_BASE
    if expect_suppressed_cause:
        assert raised.value.__cause__ is None
        assert raised.value.__suppress_context__ is True
    assert not storage_root.exists()


def test_canonical_file_url_validates_key_before_base_url_and_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    storage_root = tmp_path / "storage"
    backend = _static_storage(storage_root, "/a?b")

    def fail_resolve(_path: Path, strict: bool = False) -> Path:
        del strict
        raise AssertionError("Path resolution ran after invalid key")

    monkeypatch.setattr(Path, "resolve", fail_resolve)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url("chat_uploads/note?.txt")

    assert str(raised.value) == _CF_UNSAFE_KEY
    assert not storage_root.exists()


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
@pytest.mark.parametrize(
    "operation", ["exists", "delete_quarantine_key", "list_objects"]
)
async def test_s3_operations_guard_calls_with_read_timeout(
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
) -> None:
    trace: list[tuple[object, ...]] = []
    real_timeout = storage.asyncio.timeout

    def record_timeout(delay: float | None) -> _RecordingTimeout:
        return _RecordingTimeout(real_timeout(delay), trace, delay)

    monkeypatch.setattr(storage.asyncio, "timeout", record_timeout)

    if operation == "exists":
        store = _FakeS3Store(
            objects={("media", "docs/report.pdf"): b"data"}, trace=trace
        )
        backend = _s3_storage(store)
        assert await backend.exists("docs/report.pdf") is True
        assert trace == [
            ("timeout_enter", 15.0),
            ("head_object", "media", "docs/report.pdf"),
            ("timeout_exit",),
        ]
    elif operation == "delete_quarantine_key":
        key = "quarantine/item.bin"
        store = _FakeS3Store(objects={("media", key): b"bytes"}, trace=trace)
        backend = _s3_storage(store)
        assert await backend.delete_quarantine_key(key) is True
        assert trace == [
            ("timeout_enter", 15.0),
            ("delete_object", "media", key),
            ("head_object", "media", key),
            ("timeout_exit",),
        ]
    else:
        one = {"Key": "docs/one.txt", "LastModified": _UTC_STAMP, "Size": 1}
        two = {"Key": "docs/two.txt", "LastModified": _UTC_STAMP, "Size": 2}
        store = _FakeS3Store(
            pages=[
                {
                    "IsTruncated": True,
                    "NextContinuationToken": "page-two",
                    "Contents": [one],
                },
                {"IsTruncated": False, "Contents": [two]},
            ],
            trace=trace,
        )
        backend = _s3_storage(store)
        listed = await backend.list_objects("docs/", limit=5)
        assert [item.key for item in listed] == ["docs/one.txt", "docs/two.txt"]
        assert trace == [
            ("timeout_enter", 15.0),
            ("list_objects_v2", "media", "docs/"),
            ("timeout_exit",),
            ("timeout_enter", 15.0),
            ("list_objects_v2", "media", "docs/"),
            ("timeout_exit",),
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["exists", "delete_quarantine_key"])
@pytest.mark.parametrize(
    "response",
    [
        {"Error": {"Code": "500"}},
        {"Error": {"Code": "nosuchkey"}},
        {"Error": {"Code": "NOSUCHKEY"}},
        {"Error": {"Code": "notfound"}},
        {"Error": {"Code": "NOTFOUND"}},
        {"error": {"Code": "404"}},
        {"Error": {"code": "404"}},
    ],
)
async def test_s3_propagates_non_absence_head_client_errors(
    operation: str,
    response: dict[str, object],
) -> None:
    error = _client_error(response)
    store = _FakeS3Store(head_error=error)
    backend = _s3_storage(store)

    with captured_log_events(storage, "logger") as events:
        with pytest.raises(ClientError) as exc_info:
            if operation == "exists":
                await backend.exists("docs/report.pdf")
            else:
                await backend.delete_quarantine_key("quarantine/item.bin")

    expected_calls = (
        [("head_object", "media", "docs/report.pdf")]
        if operation == "exists"
        else [
            ("delete_object", "media", "quarantine/item.bin"),
            ("head_object", "media", "quarantine/item.bin"),
        ]
    )
    assert exc_info.value is error
    assert store.calls == expected_calls
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operation", "error_factory"),
    [
        ("exists", lambda: BotoConnectionError(error="offline")),
        ("exists", lambda: RuntimeError("unexpected")),
        ("delete_quarantine_key", lambda: ConnectionError("lost")),
        ("delete_quarantine_key", lambda: TimeoutError("slow")),
        ("delete_quarantine_key", lambda: RuntimeError("broken")),
    ],
    ids=[
        "exists-boto-connection",
        "exists-runtime",
        "quarantine-connection",
        "quarantine-timeout",
        "quarantine-runtime",
    ],
)
async def test_s3_propagates_non_client_head_errors(
    operation: str,
    error_factory: Callable[[], Exception],
) -> None:
    error = error_factory()
    store = _FakeS3Store(head_error=error)
    backend = _s3_storage(store)

    with captured_log_events(storage, "logger") as events:
        with pytest.raises(type(error)) as exc_info:
            if operation == "exists":
                await backend.exists("docs/report.pdf")
            else:
                await backend.delete_quarantine_key("quarantine/item.bin")

    expected_calls = (
        [("head_object", "media", "docs/report.pdf")]
        if operation == "exists"
        else [
            ("delete_object", "media", "quarantine/item.bin"),
            ("head_object", "media", "quarantine/item.bin"),
        ]
    )
    assert exc_info.value is error
    assert store.calls == expected_calls
    assert events == []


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
async def test_s3_list_objects_filters_direct_children_and_normalizes_fields() -> None:
    store = _FakeS3Store(
        pages=[
            {
                "IsTruncated": False,
                "Contents": [
                    {"Key": "uploads/images/", "LastModified": _UTC_STAMP, "Size": 0},
                    {
                        "Key": "uploads/images/sub/ignored.png",
                        "LastModified": _UTC_STAMP,
                        "Size": 10,
                    },
                    {
                        "Key": "uploads/images/offset.png",
                        "LastModified": _NON_UTC_STAMP,
                    },
                ],
            }
        ]
    )
    backend = _s3_storage(store)

    listed = await backend.list_objects("uploads/images/", limit=10)

    assert [
        (item.key, item.last_modified, item.size, item.last_modified.tzinfo)
        for item in listed
    ] == [
        ("uploads/images/offset.png", _NON_UTC_STAMP, 0, _NON_UTC_ZONE),
    ]
    assert store.list_calls == [
        {"Bucket": "media", "Prefix": "uploads/images/", "MaxKeys": 10}
    ]


@pytest.mark.asyncio
async def test_s3_list_objects_follows_continuation_tokens_across_pages() -> None:
    second_stamp = datetime(2030, 1, 2, 6, 0, 0, tzinfo=UTC)
    store = _FakeS3Store(
        pages=[
            {
                "IsTruncated": True,
                "NextContinuationToken": "page-two",
                "Contents": [
                    {"Key": "docs/", "LastModified": _UTC_STAMP, "Size": 0},
                    {
                        "Key": "docs/nested/hidden.txt",
                        "LastModified": _UTC_STAMP,
                        "Size": 5,
                    },
                ],
            },
            {
                "IsTruncated": True,
                "NextContinuationToken": "page-three",
                "Contents": [
                    {"Key": "docs/first.txt", "LastModified": _UTC_STAMP, "Size": 11}
                ],
            },
            {
                "IsTruncated": False,
                "Contents": [
                    {
                        "Key": "docs/second.txt",
                        "LastModified": second_stamp,
                        "Size": 22,
                    }
                ],
            },
        ]
    )
    backend = _s3_storage(store)

    with captured_log_events(storage, "logger") as events:
        listed = await backend.list_objects("docs/", limit=5)

    assert [(item.key, item.last_modified, item.size) for item in listed] == [
        ("docs/first.txt", _UTC_STAMP, 11),
        ("docs/second.txt", second_stamp, 22),
    ]
    assert store.list_calls == [
        {"Bucket": "media", "Prefix": "docs/", "MaxKeys": 5},
        {
            "Bucket": "media",
            "Prefix": "docs/",
            "MaxKeys": 5,
            "ContinuationToken": "page-two",
        },
        {
            "Bucket": "media",
            "Prefix": "docs/",
            "MaxKeys": 5,
            "ContinuationToken": "page-three",
        },
    ]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("truncated", "next_token"), [(True, ""), (False, "unused-token")]
)
async def test_s3_list_objects_stops_when_not_truncated_or_token_missing(
    truncated: bool,
    next_token: str,
) -> None:
    store = _FakeS3Store(
        pages=[
            {
                "IsTruncated": truncated,
                "NextContinuationToken": next_token,
                "Contents": [
                    {"Key": "docs/only.txt", "LastModified": _UTC_STAMP, "Size": 7}
                ],
            }
        ]
    )
    backend = _s3_storage(store)

    listed = await backend.list_objects("docs/", limit=4)

    assert [(item.key, item.last_modified, item.size) for item in listed] == [
        ("docs/only.txt", _UTC_STAMP, 7)
    ]
    assert store.list_calls == [{"Bucket": "media", "Prefix": "docs/", "MaxKeys": 4}]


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
    ("base_url", "endpoint_url", "address", "expected_key"),
    [
        (
            "https://cdn.example.com:8443/files/",
            None,
            "https://cdn.example.com:8443/files/docs/a.png",
            "docs/a.png",
        ),
        (
            "https://cdn.example.com:8443/files",
            None,
            "HTTPS://cdn.example.com:8443/files/docs/a.png",
            "docs/a.png",
        ),
        (
            "http://cdn.example.com/files",
            None,
            "HTTP://cdn.example.com/files/docs/a.png",
            "docs/a.png",
        ),
        (
            None,
            "http://minio:9000/",
            "http://minio:9000/media/docs/a.png",
            "docs/a.png",
        ),
        (None, None, "docs/café/\x80 report.png", "docs/café/\x80 report.png"),
    ],
)
async def test_s3_url_valid_addresses_reach_exact_object(
    base_url: str | None,
    endpoint_url: str | None,
    address: str,
    expected_key: str,
) -> None:
    store = _FakeS3Store(objects={("media", expected_key): b"payload"})
    backend = _s3_storage(store, base_url=base_url, endpoint_url=endpoint_url)

    with captured_log_events(storage, "logger") as events:
        found = await backend.exists(address)
        data = await backend.read_file(address)
        await backend.delete_file(address)

    assert found is True
    assert data == b"payload"
    assert ("media", expected_key) not in store.objects
    assert store.calls == [
        ("head_object", "media", expected_key),
        ("get_object", "media", expected_key),
        ("delete_object", "media", expected_key),
    ]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "address"),
    [
        ("https://cdn.example.com/files", "a\x7fb.png"),
        ("/media", "//media/a.png"),
        ("http://cdn.example.com/files", "https://cdn.example.com/files/a.png"),
        ("https://cdn.example.com/files", "https://cdn.example.com/files/"),
        ("https://cdn.example.com", "https://cdn.example.com/"),
        ("/media", "/media/"),
        ("https://cdn.example.com/files", "s3://media"),
        ("https://cdn.example.com/files", "s3://media/"),
        ("https://cdn.example.com/files", "s3://media/a.png#frag"),
        ("https://cdn.example.com/files", "s3://media/a.png;v=1"),
        ("https://cdn.example.com/files", "s3:a.png"),
        ("https://cdn.example.com/files", "custom:a.png"),
        ("https://cdn.example.com/files", "a/"),
        ("https://cdn.example.com/files", "."),
        ("https://cdn.example.com/files", ".."),
        ("https://cdn.example.com/files", "https://cdn.example.com/files/a.png;v=1"),
        ("https://cdn.example.com/files", "https://cdn.example.com/files/a.png#top"),
    ],
)
async def test_s3_url_rejected_addresses_never_reach_store(
    base_url: str, address: str
) -> None:
    store = _FakeS3Store()
    backend = _s3_storage(store, base_url=base_url)

    with captured_log_events(storage, "logger") as events:
        found = await backend.exists(address)
        with pytest.raises(FileNotFoundError) as err:
            await backend.read_file(address)
        await backend.delete_file(address)

    assert found is False
    assert str(err.value) == f"S3 file not found: {address}"
    assert store.calls == []
    assert events == []


@pytest.mark.asyncio
async def test_s3_quarantine_delete_accepts_space_and_non_ascii_keys() -> None:
    key = "quarantine/café/\x80 report.bin"
    store = _FakeS3Store(
        objects={("media", key): b"bytes"},
        head_error=_client_error({"Error": {"Code": "404"}}),
    )
    backend = _s3_storage(store)

    with captured_log_events(storage, "logger") as events:
        deleted = await backend.delete_quarantine_key(key)

    assert deleted is True
    assert ("media", key) not in store.objects
    assert store.calls == [
        ("delete_object", "media", key),
        ("head_object", "media", key),
    ]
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
@pytest.mark.parametrize(
    "key",
    [
        "",
        "quarantine/",
        "quarantine2/a.bin",
        "other/quarantine/a.bin",
        " quarantine/a.bin",
        "quarantine/../other/a.bin",
        "quarantine/a\x00b.bin",
        "quarantine/a?v=1",
    ],
)
async def test_s3_quarantine_delete_rejects_invalid_keys_before_reaching_store(
    key: str,
) -> None:
    store = _FakeS3Store()
    backend = _s3_storage(store)

    with pytest.raises(ValueError) as err:
        await backend.delete_quarantine_key(key)

    assert str(err.value) == "Quarantine key must use the quarantine prefix"
    assert store.calls == []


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
async def test_list_objects_enforces_exact_limit_boundary(tmp_path: Path) -> None:
    first_stamp = datetime(2030, 3, 4, 5, 6, 7, tzinfo=UTC)
    second_stamp = datetime(2030, 3, 5, 5, 6, 7, tzinfo=UTC)
    third_stamp = datetime(2030, 3, 6, 5, 6, 7, tzinfo=UTC)

    _write_dated(tmp_path / "batch/one.bin", b"one", first_stamp)
    _write_dated(tmp_path / "batch/two.bin", b"three", second_stamp)
    _write_dated(tmp_path / "batch/three.bin", b"seven!!", third_stamp)

    expected = {
        "batch/one.bin": (first_stamp, 3),
        "batch/two.bin": (second_stamp, 5),
        "batch/three.bin": (third_stamp, 7),
    }
    backend = _static_storage(tmp_path)

    assert await backend.list_objects("batch/", limit=0) == []

    partial = await backend.list_objects("batch/", limit=2)
    assert len(partial) == 2
    assert len({item.key for item in partial}) == 2
    for item in partial:
        expected_time, expected_size = expected[item.key]
        assert item.last_modified == expected_time
        assert item.size == expected_size

    exact = await backend.list_objects("batch/", limit=3)
    assert {item.key for item in exact} == set(expected)


@pytest.mark.asyncio
async def test_list_objects_skips_directories_and_links_and_keeps_scanning(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    kept_stamp = datetime(2030, 5, 6, 7, 8, 9, tzinfo=UTC)
    _write_dated(tmp_path / "docs/kept.txt", b"inside", kept_stamp)
    _write_dated(tmp_path / "docs/sub/ignored.txt", b"nested", kept_stamp)

    dir_entry = _FakeDirEntry("virtual-dir")
    link_entry = _FakeDirEntry("linked.txt")
    _prepend_entries(monkeypatch, [dir_entry, link_entry])

    listed = await _static_storage(tmp_path).list_objects("docs/", limit=5)

    assert len(listed) == 1
    item = listed[0]
    assert item == StoredObject("docs/kept.txt", kept_stamp, 6)
    assert item.last_modified.tzinfo is UTC
    assert item.size == 6
    assert len(dir_entry.is_file_flags) == 1
    assert dir_entry.is_file_flags[0] is False
    assert len(link_entry.is_file_flags) == 1
    assert link_entry.is_file_flags[0] is False


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("prefix", "filename"),
    [
        ("a/.hidden/", "keep.txt"),
        ("my folder/", "doc.txt"),
        ("café/", "naïve.txt"),
        ("docs/\x80/", None),
    ],
)
async def test_list_objects_accepts_dotted_spaced_unicode_and_c1_prefixes(
    prefix: str,
    filename: str | None,
    tmp_path: Path,
) -> None:
    if filename is None:
        assert await _static_storage(tmp_path).list_objects(prefix, limit=5) == []
        return

    stamp = datetime(2030, 7, 8, 9, 10, 11, tzinfo=UTC)
    _write_dated(tmp_path / prefix / filename, b"data", stamp)

    listed = await _static_storage(tmp_path).list_objects(prefix, limit=5)

    assert len(listed) == 1
    assert listed[0] == StoredObject(f"{prefix}{filename}", stamp, 4)
    assert listed[0].last_modified.tzinfo is UTC
    assert listed[0].size == 4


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
