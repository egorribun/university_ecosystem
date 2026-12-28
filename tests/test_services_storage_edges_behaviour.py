"""Behavioural tests for static and object storage edge cases."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Iterator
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

_CF_DEFAULT_ORIGIN = "http://localhost:8000"
_CF_UNSAFE_KEY = "Canonical attachment key contains unsafe URL characters"
_CF_UNSAFE_BASE = "Static base URL cannot identify a private attachment"


def _cf_storage(
    base_dir: Path,
    base_url: str = "/static",
    *,
    static_origin: str = _CF_DEFAULT_ORIGIN,
) -> StaticFSStorage:
    return StaticFSStorage(base_dir, base_url=base_url, static_origin=static_origin)


@pytest.mark.parametrize(
    ("base_url", "static_origin", "expected"),
    [
        (
            "/static",
            _CF_DEFAULT_ORIGIN,
            "http://localhost:8000/static/chat_uploads/note.txt",
        ),
        (
            "/static",
            "https://media.example.test",
            "https://media.example.test/static/chat_uploads/note.txt",
        ),
        (
            "/",
            _CF_DEFAULT_ORIGIN,
            "http://localhost:8000/chat_uploads/note.txt",
        ),
        (
            "",
            _CF_DEFAULT_ORIGIN,
            "http://localhost:8000/chat_uploads/note.txt",
        ),
        (
            "/media/",
            "https://media.example.test",
            "https://media.example.test/media/chat_uploads/note.txt",
        ),
        (
            "media",
            "https://media.example.test",
            "https://media.example.test/media/chat_uploads/note.txt",
        ),
        (
            "/BOX/",
            _CF_DEFAULT_ORIGIN,
            "http://localhost:8000/BOX/chat_uploads/note.txt",
        ),
        (
            "/XfilesX",
            _CF_DEFAULT_ORIGIN,
            "http://localhost:8000/XfilesX/chat_uploads/note.txt",
        ),
        (
            "/a//b",
            _CF_DEFAULT_ORIGIN,
            "http://localhost:8000/a//b/chat_uploads/note.txt",
        ),
        (
            "http://files.example.test/uploads",
            "https://ignored.example.test",
            "http://files.example.test/uploads/chat_uploads/note.txt",
        ),
        (
            "HTTP://Files.example.test:8080/Uploads/",
            "https://ignored.example.test",
            "http://Files.example.test:8080/Uploads/chat_uploads/note.txt",
        ),
        (
            "https://files.example.test/uploads",
            "https://ignored.example.test",
            "https://files.example.test/uploads/chat_uploads/note.txt",
        ),
        (
            "HTTPS://Files.example.test:443/Uploads",
            "https://ignored.example.test",
            "https://Files.example.test:443/Uploads/chat_uploads/note.txt",
        ),
        (
            "https://files.example.test",
            "https://ignored.example.test",
            "https://files.example.test/chat_uploads/note.txt",
        ),
        (
            "https://[::1]/uploads",
            "https://ignored.example.test",
            "https://[::1]/uploads/chat_uploads/note.txt",
        ),
        (
            "https://[::1]:8123/uploads",
            "https://ignored.example.test",
            "https://[::1]:8123/uploads/chat_uploads/note.txt",
        ),
        (
            "https://files.example.test/uploads%20name",
            "https://ignored.example.test",
            "https://files.example.test/uploads%20name/chat_uploads/note.txt",
        ),
    ],
)
def test_canonical_file_url_builds_identity_for_valid_bases(
    tmp_path: Path, base_url: str, static_origin: str, expected: str
) -> None:
    storage_root = tmp_path / "storage"
    backend = _cf_storage(storage_root, base_url, static_origin=static_origin)

    result = backend.canonical_file_url("chat_uploads/note.txt")

    assert result == expected
    assert not storage_root.exists()
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    ("relative_path", "expected_key"),
    [
        ("chat_uploads/note.txt", "chat_uploads/note.txt"),
        ("  /chat_uploads/note.txt/  ", "chat_uploads/note.txt"),
        ("DIR/A.TXT", "DIR/A.TXT"),
        ("dir/a.txt", "dir/a.txt"),
        ("Dir/A-1_b.PDF", "Dir/A-1_b.PDF"),
        ("0123456789", "0123456789"),
        ("a._-/b", "a._-/b"),
        ("..a/.hidden", "..a/.hidden"),
        ("a//b", "a/b"),
        ("a/./b", "a/b"),
    ],
)
def test_canonical_file_url_preserves_allowed_key_characters(
    tmp_path: Path, relative_path: str, expected_key: str
) -> None:
    storage_root = tmp_path / "storage"
    backend = _cf_storage(storage_root)

    result = backend.canonical_file_url(relative_path)

    assert result == f"http://localhost:8000/static/{expected_key}"
    assert not storage_root.exists()


@pytest.mark.parametrize(
    ("relative_path", "expected_message"),
    [
        ("", "Relative path must not be empty"),
        ("   ", "Relative path must not be empty"),
        (" / ", "Relative path must not be empty"),
        ("chat_uploads\\note.txt", "Relative path contains invalid characters"),
        ("chat_uploads/note\x00.txt", "Relative path contains invalid characters"),
        ("../outside.txt", "Relative path must not escape base directory"),
        ("chat_uploads/../note.txt", "Relative path must not escape base directory"),
        (".", "Relative path must not escape base directory"),
        ("/..", "Relative path must not escape base directory"),
    ],
)
def test_canonical_file_url_rejects_invalid_relative_paths(
    tmp_path: Path, relative_path: str, expected_message: str
) -> None:
    storage_root = tmp_path / "storage"
    backend = _cf_storage(storage_root)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url(relative_path)

    assert str(raised.value) == expected_message
    assert not storage_root.exists()


@pytest.mark.parametrize(
    "relative_path",
    [
        "chat_uploads/note?.txt",
        "chat_uploads/note#.txt",
        "chat_uploads/note%2Ftail.txt",
        "chat_uploads/note%3F.txt",
        "chat_uploads/note;params.txt",
        "chat_uploads/note b.txt",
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
    backend = _cf_storage(storage_root)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url(relative_path)

    assert str(raised.value) == _CF_UNSAFE_KEY
    assert not storage_root.exists()


@pytest.mark.parametrize(
    "base_url",
    [
        "/a\\b",
        "/a?b",
        "/a#b",
        "/a\x01b",
        "/a\x1bb",
        "/a\x7fb",
        "/a b",
        " /static",
        "/static ",
        "/a\u00a0b",
        "//files.example.test/uploads",
        "/static:v1",
        "ftp:files",
        "ftp://files.example.test/uploads",
        "http:/files.example.test/uploads",
        "http://",
        "https://files.example.test\\uploads",
        "https://files.example.test/uploads?download",
        "https://files.example.test/uploads#",
        "https://files.example.test/a\x01b",
        "https://files.example.test/a b",
    ],
)
def test_canonical_file_url_rejects_disallowed_base_url_shapes(
    tmp_path: Path, base_url: str
) -> None:
    storage_root = tmp_path / "storage"
    backend = _cf_storage(storage_root, base_url)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url("chat_uploads/note.txt")

    assert str(raised.value) == _CF_UNSAFE_BASE
    assert not storage_root.exists()


@pytest.mark.parametrize(
    "base_url",
    [
        "https://reader@files.example.test/uploads",
        "https://[::1]garbage/uploads",
        "https://[::1/uploads",
        "https://files.example.test:0/uploads",
        "https://files.example.test:65536/uploads",
        "https://files.example.test:invalid/uploads",
        "https://files.example.test:/uploads",
        "https:///uploads",
        "https://media%2eexample.test/uploads",
        "https://999.999.999.999/uploads",
    ],
)
def test_canonical_file_url_rejects_invalid_origin_in_absolute_base_url(
    tmp_path: Path, base_url: str
) -> None:
    storage_root = tmp_path / "storage"
    backend = _cf_storage(storage_root, base_url)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url("chat_uploads/note.txt")

    assert str(raised.value) == _CF_UNSAFE_BASE
    assert raised.value.__cause__ is None
    assert raised.value.__suppress_context__ is True
    assert not storage_root.exists()


def test_canonical_file_url_validates_key_before_base_url_and_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    storage_root = tmp_path / "storage"
    backend = _cf_storage(storage_root, "/a?b")

    def fail_resolve(_path: Path, strict: bool = False) -> Path:
        del strict
        raise AssertionError("Path resolution ran after invalid key")

    monkeypatch.setattr(Path, "resolve", fail_resolve)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url("chat_uploads/note?.txt")

    assert str(raised.value) == _CF_UNSAFE_KEY
    assert not storage_root.exists()


def test_canonical_file_url_rejects_resolved_path_outside_base_dir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    storage_root = tmp_path / "storage"
    outside = tmp_path / "outside"
    backend = _cf_storage(storage_root)
    real_resolve = Path.resolve

    def fake_resolve(path: Path, strict: bool = False) -> Path:
        if path.name == "note.txt":
            return real_resolve(outside / "note.txt", strict=False)
        return real_resolve(path, strict=strict)

    monkeypatch.setattr(Path, "resolve", fake_resolve)

    with pytest.raises(ValueError) as raised:
        backend.canonical_file_url("chat_uploads/note.txt")

    assert str(raised.value) == "Resolved path escapes base directory"
    assert not storage_root.exists()
    assert not outside.exists()


def test_canonical_file_url_rejects_symlink_component_in_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    storage_root = tmp_path / "storage"
    backend = _cf_storage(storage_root)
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


_S3L_NAIVE_STAMP = datetime(2030, 1, 2, 3, 4, 5)
_S3L_UTC_STAMP = datetime(2030, 1, 2, 3, 4, 5, tzinfo=UTC)
_S3L_NON_UTC_ZONE = timezone(timedelta(hours=2))
_S3L_NON_UTC_STAMP = datetime(2030, 1, 2, 5, 4, 5, tzinfo=_S3L_NON_UTC_ZONE)
_S3L_EMPTY_STAMP = datetime(2030, 1, 2, 6, 0, 0, tzinfo=UTC)


def _s3l_client_error(response: dict[str, object], operation: str) -> ClientError:
    return ClientError(response, operation)


def _s3l_build_error(kind: str) -> Exception:
    if kind == "boto_connection":
        return BotoConnectionError(error="offline")
    if kind == "connection":
        return ConnectionError("dropped")
    if kind == "timeout":
        return TimeoutError("timed out")
    if kind == "client_forbidden":
        return _s3l_client_error({"Error": {"Code": "403"}}, "ListObjectsV2")
    return RuntimeError("unexpected")


class _s3l_FakeS3Client:
    """In-memory boundary recording S3 head and listing requests."""

    def __init__(
        self,
        *,
        existing_keys: set[tuple[str, str]] | None = None,
        pages: list[dict[str, object]] | None = None,
        head_error: Exception | None = None,
        list_error: Exception | None = None,
    ) -> None:
        self.existing_keys: set[tuple[str, str]] = (
            set(existing_keys) if existing_keys is not None else set()
        )
        self.pages: list[dict[str, object]] = list(pages) if pages is not None else []
        self.head_error = head_error
        self.list_error = list_error
        self.head_calls: list[dict[str, object]] = []
        self.list_calls: list[dict[str, object]] = []

    async def head_object(self, *, Bucket: str, Key: str) -> None:
        self.head_calls.append({"Bucket": Bucket, "Key": Key})
        if self.head_error is not None:
            raise self.head_error
        if (Bucket, Key) not in self.existing_keys:
            raise _s3l_client_error({"Error": {"Code": "404"}}, "HeadObject")

    async def list_objects_v2(self, **kwargs: object) -> dict[str, object]:
        self.list_calls.append(dict(kwargs))
        if self.list_error is not None:
            raise self.list_error
        if not self.pages:
            raise AssertionError(f"Unexpected list_objects_v2 call: {kwargs!r}")
        return self.pages.pop(0)


def _s3l_make_storage(
    client: _s3l_FakeS3Client,
    *,
    bucket: str = "media",
    base_url: str | None = None,
) -> S3Storage:
    return S3Storage(bucket=bucket, client=client, base_url=base_url)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "address", "expected_key"),
    [
        (None, "docs/report.pdf", "docs/report.pdf"),
        (
            None,
            "https://media.s3.amazonaws.com/docs/report.pdf",
            "docs/report.pdf",
        ),
        (
            "https://cdn.example.com/assets",
            "https://cdn.example.com/assets/docs/report.pdf",
            "docs/report.pdf",
        ),
        (None, "s3://media/docs/report.pdf", "docs/report.pdf"),
        ("/assets", "/assets/docs/report.pdf", "docs/report.pdf"),
        ("/assets", "docs/report.pdf", "docs/report.pdf"),
    ],
)
async def test_s3_exists_returns_true_for_matching_address_forms(
    base_url: str | None,
    address: str,
    expected_key: str,
) -> None:
    client = _s3l_FakeS3Client(existing_keys={("media", expected_key)})
    backend = _s3l_make_storage(client, base_url=base_url)

    with captured_log_events(storage, "logger") as events:
        found = await backend.exists(address)

    assert found is True
    assert client.head_calls == [{"Bucket": "media", "Key": expected_key}]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "address",
    [
        "",
        "   ",
        " docs/report.pdf",
        "docs/report.pdf ",
        "docs/a\x00.pdf",
        "//media.s3.amazonaws.com/docs/report.pdf",
        "https://media.s3.amazonaws.com",
        "https://media.s3.amazonaws.com/docs/report.pdf?version=1",
        "https://media.s3.amazonaws.com/docs/report.pdf#section",
        "https://media.s3.amazonaws.com/docs/report.pdf;type=pdf",
        "http://media.s3.amazonaws.com/docs/report.pdf",
        "https://other.example.com/docs/report.pdf",
        "s3://other-bucket/docs/report.pdf",
        "ftp://media.s3.amazonaws.com/docs/report.pdf",
        "docs//report.pdf",
        "docs/./report.pdf",
        "docs/../report.pdf",
    ],
)
async def test_s3_exists_returns_false_without_calling_store_for_invalid_addresses(
    address: str,
) -> None:
    client = _s3l_FakeS3Client(existing_keys={("media", "docs/report.pdf")})
    backend = _s3l_make_storage(client)

    assert await backend.exists(address) is False
    assert client.head_calls == []


@pytest.mark.asyncio
async def test_s3_exists_guards_head_object_with_read_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_timeout = asyncio.timeout
    seen_deadlines: list[float | None] = []

    def _s3l_record_timeout(delay: float | None) -> asyncio.Timeout:
        seen_deadlines.append(delay)
        return real_timeout(delay)

    monkeypatch.setattr(asyncio, "timeout", _s3l_record_timeout)
    client = _s3l_FakeS3Client(existing_keys={("media", "docs/report.pdf")})
    backend = _s3l_make_storage(client)

    assert await backend.exists("docs/report.pdf") is True
    assert client.head_calls == [{"Bucket": "media", "Key": "docs/report.pdf"}]
    assert seen_deadlines == [15.0]


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["404", "NoSuchKey", "NotFound"])
async def test_s3_exists_returns_false_for_not_found_error_codes(code: str) -> None:
    client = _s3l_FakeS3Client(
        head_error=_s3l_client_error({"Error": {"Code": code}}, "HeadObject")
    )
    backend = _s3l_make_storage(client)

    with captured_log_events(storage, "logger") as events:
        found = await backend.exists("docs/missing.pdf")

    assert found is False
    assert client.head_calls == [{"Bucket": "media", "Key": "docs/missing.pdf"}]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response",
    [
        {},
        {"Error": {}},
        {"Error": {"Code": "403"}},
        {"Error": {"Code": "500"}},
        {"Error": {"Code": "nosuchkey"}},
        {"Error": {"Code": "NOSUCHKEY"}},
        {"Error": {"Code": "notfound"}},
        {"Error": {"Code": "NOTFOUND"}},
        {"error": {"Code": "404"}},
        {"Error": {"code": "404"}},
    ],
)
async def test_s3_exists_propagates_other_client_errors(
    response: dict[str, object],
) -> None:
    error = _s3l_client_error(response, "HeadObject")
    client = _s3l_FakeS3Client(head_error=error)
    backend = _s3l_make_storage(client)

    with captured_log_events(storage, "logger") as events:
        with pytest.raises(ClientError) as exc_info:
            await backend.exists("docs/report.pdf")

    assert exc_info.value is error
    assert client.head_calls == [{"Bucket": "media", "Key": "docs/report.pdf"}]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_kind",
    ["boto_connection", "connection", "timeout", "runtime"],
)
async def test_s3_exists_propagates_non_client_errors(error_kind: str) -> None:
    error = _s3l_build_error(error_kind)
    client = _s3l_FakeS3Client(head_error=error)
    backend = _s3l_make_storage(client)

    with captured_log_events(storage, "logger") as events:
        with pytest.raises(type(error)) as exc_info:
            await backend.exists("docs/report.pdf")

    assert exc_info.value is error
    assert client.head_calls == [{"Bucket": "media", "Key": "docs/report.pdf"}]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "prefix",
    [
        "",
        "/",
        "docs",
        "/docs/",
        "docs//sub/",
        "docs/./sub/",
        "docs/../sub/",
        "docs\\sub/",
        "docs/\x00/",
        "docs/\n/",
        "docs/\x7f/",
    ],
)
async def test_s3_list_objects_rejects_invalid_prefixes_before_calling_store(
    prefix: str,
) -> None:
    client = _s3l_FakeS3Client()
    backend = _s3l_make_storage(client)

    with pytest.raises(ValueError) as exc_info:
        await backend.list_objects(prefix, limit=5)

    assert str(exc_info.value) == (
        "Listing prefix must be plain path segments ending in '/'"
    )
    assert client.list_calls == []


@pytest.mark.asyncio
async def test_s3_list_objects_zero_limit_returns_empty_without_calling_store() -> None:
    client = _s3l_FakeS3Client()
    backend = _s3l_make_storage(client)

    assert await backend.list_objects("docs/", limit=0) == []
    assert client.list_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("limit", "expected_max_keys"),
    [
        (1, 1),
        (3, 3),
        (1000, 1000),
        (1500, 1000),
    ],
)
async def test_s3_list_objects_clamps_max_keys_and_handles_missing_contents(
    limit: int,
    expected_max_keys: int,
) -> None:
    client = _s3l_FakeS3Client(pages=[{"IsTruncated": False}])
    backend = _s3l_make_storage(client)

    with captured_log_events(storage, "logger") as events:
        listed = await backend.list_objects("docs/", limit=limit)

    assert listed == []
    assert client.list_calls == [
        {"Bucket": "media", "Prefix": "docs/", "MaxKeys": expected_max_keys}
    ]
    assert events == []


@pytest.mark.asyncio
async def test_s3_list_objects_filters_direct_children_and_normalizes_fields() -> None:
    client = _s3l_FakeS3Client(
        pages=[
            {
                "IsTruncated": False,
                "Contents": [
                    {
                        "Key": "uploads/images/",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 0,
                    },
                    {
                        "Key": "uploads/images/sub/ignored.png",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 10,
                    },
                    {
                        "Key": "uploads/images/naive.png",
                        "LastModified": _S3L_NAIVE_STAMP,
                        "Size": 42,
                    },
                    {
                        "Key": "uploads/images/a/b/ignored.png",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 20,
                    },
                    {
                        "Key": "uploads/images/offset.png",
                        "LastModified": _S3L_NON_UTC_STAMP,
                    },
                    {
                        "Key": "uploads/images/empty.png",
                        "LastModified": _S3L_EMPTY_STAMP,
                        "Size": 0,
                    },
                ],
            }
        ]
    )
    backend = _s3l_make_storage(client)

    listed = await backend.list_objects("uploads/images/", limit=10)

    assert all(isinstance(item, StoredObject) for item in listed)
    assert [
        (item.key, item.last_modified, item.size, item.last_modified.tzinfo)
        for item in listed
    ] == [
        ("uploads/images/naive.png", _S3L_UTC_STAMP, 42, UTC),
        (
            "uploads/images/offset.png",
            _S3L_NON_UTC_STAMP,
            0,
            _S3L_NON_UTC_ZONE,
        ),
        ("uploads/images/empty.png", _S3L_EMPTY_STAMP, 0, UTC),
    ]
    assert client.list_calls == [
        {"Bucket": "media", "Prefix": "uploads/images/", "MaxKeys": 10}
    ]


@pytest.mark.asyncio
async def test_s3_list_objects_stops_at_limit_within_single_page() -> None:
    client = _s3l_FakeS3Client(
        pages=[
            {
                "IsTruncated": False,
                "Contents": [
                    {
                        "Key": "docs/one.txt",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 1,
                    },
                    {
                        "Key": "docs/two.txt",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 2,
                    },
                    {
                        "Key": "docs/three.txt",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 3,
                    },
                ],
            }
        ]
    )
    backend = _s3l_make_storage(client)

    listed = await backend.list_objects("docs/", limit=2)

    assert [(item.key, item.size) for item in listed] == [
        ("docs/one.txt", 1),
        ("docs/two.txt", 2),
    ]
    assert client.list_calls == [{"Bucket": "media", "Prefix": "docs/", "MaxKeys": 2}]


@pytest.mark.asyncio
async def test_s3_list_objects_does_not_fetch_next_page_once_limit_is_reached() -> None:
    client = _s3l_FakeS3Client(
        pages=[
            {
                "IsTruncated": True,
                "NextContinuationToken": "page-two",
                "Contents": [
                    {
                        "Key": "docs/one.txt",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 1,
                    },
                    {
                        "Key": "docs/two.txt",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 2,
                    },
                ],
            }
        ]
    )
    backend = _s3l_make_storage(client)

    listed = await backend.list_objects("docs/", limit=2)

    assert [(item.key, item.size) for item in listed] == [
        ("docs/one.txt", 1),
        ("docs/two.txt", 2),
    ]
    assert client.list_calls == [{"Bucket": "media", "Prefix": "docs/", "MaxKeys": 2}]


@pytest.mark.asyncio
async def test_s3_list_objects_follows_continuation_tokens_across_pages(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_timeout = asyncio.timeout
    seen_deadlines: list[float | None] = []

    def _s3l_record_timeout(delay: float | None) -> asyncio.Timeout:
        seen_deadlines.append(delay)
        return real_timeout(delay)

    monkeypatch.setattr(asyncio, "timeout", _s3l_record_timeout)
    client = _s3l_FakeS3Client(
        pages=[
            {
                "IsTruncated": True,
                "NextContinuationToken": "page-two",
                "Contents": [
                    {
                        "Key": "docs/",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 0,
                    },
                    {
                        "Key": "docs/nested/hidden.txt",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 5,
                    },
                ],
            },
            {
                "IsTruncated": True,
                "NextContinuationToken": "page-three",
                "Contents": [
                    {
                        "Key": "docs/first.txt",
                        "LastModified": _S3L_UTC_STAMP,
                        "Size": 11,
                    },
                ],
            },
            {
                "IsTruncated": False,
                "NextContinuationToken": "unused-token",
                "Contents": [
                    {
                        "Key": "docs/second.txt",
                        "LastModified": _S3L_EMPTY_STAMP,
                        "Size": 22,
                    },
                ],
            },
        ]
    )
    backend = _s3l_make_storage(client)

    with captured_log_events(storage, "logger") as events:
        listed = await backend.list_objects("docs/", limit=5)

    assert [(item.key, item.last_modified, item.size) for item in listed] == [
        ("docs/first.txt", _S3L_UTC_STAMP, 11),
        ("docs/second.txt", _S3L_EMPTY_STAMP, 22),
    ]
    assert client.list_calls == [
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
    assert seen_deadlines == [15.0, 15.0, 15.0]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("truncated", "next_token"),
    [
        (True, None),
        (True, ""),
        (False, "unused-token"),
    ],
)
async def test_s3_list_objects_stops_when_not_truncated_or_token_missing(
    truncated: bool,
    next_token: str | None,
) -> None:
    page: dict[str, object] = {
        "IsTruncated": truncated,
        "Contents": [
            {
                "Key": "docs/only.txt",
                "LastModified": _S3L_UTC_STAMP,
                "Size": 7,
            },
        ],
    }
    if next_token is not None:
        page["NextContinuationToken"] = next_token
    client = _s3l_FakeS3Client(pages=[page])
    backend = _s3l_make_storage(client)

    listed = await backend.list_objects("docs/", limit=4)

    assert [(item.key, item.last_modified, item.size) for item in listed] == [
        ("docs/only.txt", _S3L_UTC_STAMP, 7)
    ]
    assert client.list_calls == [{"Bucket": "media", "Prefix": "docs/", "MaxKeys": 4}]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_kind",
    ["client_forbidden", "timeout", "connection"],
)
async def test_s3_list_objects_propagates_store_errors(error_kind: str) -> None:
    error = _s3l_build_error(error_kind)
    client = _s3l_FakeS3Client(list_error=error)
    backend = _s3l_make_storage(client)

    with captured_log_events(storage, "logger") as events:
        with pytest.raises(type(error)) as exc_info:
            await backend.list_objects("docs/", limit=3)

    assert exc_info.value is error
    assert client.list_calls == [{"Bucket": "media", "Prefix": "docs/", "MaxKeys": 3}]
    assert events == []


def _s3m_client_error(
    response: dict[str, object], operation: str = "HeadObject"
) -> ClientError:
    return ClientError(response, operation)


class _S3mBody:
    def __init__(self, data: bytes) -> None:
        self._data = data

    async def __aenter__(self) -> _S3mBody:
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


class _S3mStore:
    """In-memory object store recording calls made at the S3 client boundary."""

    def __init__(self, trace: list[tuple[object, ...]] | None = None) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.calls: list[tuple[str, str, str]] = []
        self.trace = trace
        self.head_error: Exception | None = None
        self.get_error: Exception | None = None
        self.delete_error: Exception | None = None
        self.keep_on_delete: bool = False

    def _record(self, operation: str, bucket: str, key: str) -> None:
        self.calls.append((operation, bucket, key))
        if self.trace is not None:
            self.trace.append((operation, bucket, key))

    async def delete_object(self, *, Bucket: str, Key: str) -> None:
        self._record("delete_object", Bucket, Key)
        if self.delete_error is not None:
            raise self.delete_error
        if not self.keep_on_delete:
            self.objects.pop((Bucket, Key), None)

    async def head_object(self, *, Bucket: str, Key: str) -> None:
        self._record("head_object", Bucket, Key)
        if self.head_error is not None:
            raise self.head_error
        if (Bucket, Key) not in self.objects:
            raise _s3m_client_error({"Error": {"Code": "404"}})

    async def get_object(self, *, Bucket: str, Key: str) -> dict[str, _S3mBody]:
        self._record("get_object", Bucket, Key)
        if self.get_error is not None:
            raise self.get_error
        if (Bucket, Key) not in self.objects:
            raise _s3m_client_error({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return {"Body": _S3mBody(self.objects[(Bucket, Key)])}


class _S3mRecordingTimeout:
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


def _s3m_backend(
    store: _S3mStore,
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


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "endpoint_url", "address", "expected_key"),
    [
        (None, None, "https://media.s3.amazonaws.com/docs/a.png", "docs/a.png"),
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
            "http://cdn.example.com/files/docs/a.png",
            "docs/a.png",
        ),
        (
            "http://cdn.example.com/files",
            None,
            "HTTP://cdn.example.com/files/docs/a.png",
            "docs/a.png",
        ),
        (
            "http://cdn.example.com",
            None,
            "http://cdn.example.com/docs/a.png",
            "docs/a.png",
        ),
        (
            None,
            "http://minio:9000/",
            "http://minio:9000/media/docs/a.png",
            "docs/a.png",
        ),
        (None, None, "s3://media/docs/a.png", "docs/a.png"),
        ("/media", None, "/media/docs/a.png", "docs/a.png"),
        (None, None, "docs/a.png", "docs/a.png"),
        ("/media", None, "docs/a.png", "docs/a.png"),
        (None, None, "docs/café/\x80 report.png", "docs/café/\x80 report.png"),
    ],
)
async def test_s3_url_valid_addresses_reach_exact_object(
    base_url: str | None,
    endpoint_url: str | None,
    address: str,
    expected_key: str,
) -> None:
    store = _S3mStore()
    store.objects[("media", expected_key)] = b"payload"
    backend = _s3m_backend(store, base_url=base_url, endpoint_url=endpoint_url)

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
        ("https://cdn.example.com/files", ""),
        ("https://cdn.example.com/files", "   "),
        ("https://cdn.example.com/files", " a.png"),
        ("https://cdn.example.com/files", "a.png "),
        ("https://cdn.example.com/files", "\ta.png"),
        ("https://cdn.example.com/files", "a.png\n"),
        ("https://cdn.example.com/files", "a\x00b.png"),
        ("https://cdn.example.com/files", "a\x1fb.png"),
        ("https://cdn.example.com/files", "a\x7fb.png"),
        ("https://cdn.example.com/files", "//cdn.example.com/files/a.png"),
        ("/media", "//media/a.png"),
        ("/media", "///media/a.png"),
        ("https://cdn.example.com/files", "https://cdn.example.com/files/a.png;v=1"),
        ("https://cdn.example.com/files", "https://cdn.example.com/files/a.png?v=1"),
        ("https://cdn.example.com/files", "https://cdn.example.com/files/a.png#top"),
        ("https://cdn.example.com/files", "s3://media/a.png?versionId=1"),
        ("https://cdn.example.com/files", "s3://media/a.png#frag"),
        ("https://cdn.example.com/files", "s3://media/a.png;v=1"),
        ("https://cdn.example.com/files", "a.png;v=1"),
        ("https://cdn.example.com/files", "a.png?v=1"),
        ("https://cdn.example.com/files", "a.png#top"),
        ("https://cdn.example.com/files", "http://cdn.example.com/files/a.png"),
        ("http://cdn.example.com/files", "https://cdn.example.com/files/a.png"),
        (
            "https://cdn.example.com:8443/files",
            "https://cdn.example.com:443/files/a.png",
        ),
        ("https://cdn.example.com/files", "https://other.example.com/files/a.png"),
        ("https://cdn.example.com/files", "https://cdn.example.com/files"),
        ("https://cdn.example.com/files", "https://cdn.example.com/files/"),
        ("https://cdn.example.com/files", "https://cdn.example.com/files-extra/a.png"),
        ("https://cdn.example.com/files", "https://cdn.example.com/other/a.png"),
        ("https://cdn.example.com", "https://cdn.example.com"),
        ("https://cdn.example.com", "https://cdn.example.com/"),
        ("https://cdn.example.com", "https://cdn.example.com//a.png"),
        ("/media", "/media"),
        ("/media", "/media/"),
        ("/media", "/media-extra/a.png"),
        ("/media", "/other/a.png"),
        ("/media", "/a.png"),
        ("/media", "/media//a.png"),
        ("https://cdn.example.com/files", "/files/a.png"),
        ("https://cdn.example.com/files", "s3://other/a.png"),
        ("https://cdn.example.com/files", "s3://media"),
        ("https://cdn.example.com/files", "s3://media/"),
        ("https://cdn.example.com/files", "s3://media//a.png"),
        ("https://cdn.example.com/files", "s3://media/a/../b.png"),
        ("https://cdn.example.com/files", "s3:a.png"),
        ("https://cdn.example.com/files", "file:docs/a.png"),
        ("https://cdn.example.com/files", "custom:a.png"),
        ("https://cdn.example.com/files", "ftp://cdn.example.com/files/a.png"),
        ("https://cdn.example.com/files", "a//b.png"),
        ("https://cdn.example.com/files", "a/./b.png"),
        ("https://cdn.example.com/files", "a/../b.png"),
        ("https://cdn.example.com/files", "a\\b.png"),
        ("https://cdn.example.com/files", "a/%2e%2e/b.png"),
        ("https://cdn.example.com/files", "a;b/c.png"),
        ("https://cdn.example.com/files", "a/"),
        ("https://cdn.example.com/files", "."),
        ("https://cdn.example.com/files", ".."),
    ],
)
async def test_s3_url_rejected_addresses_never_reach_store(
    base_url: str, address: str
) -> None:
    store = _S3mStore()
    backend = _s3m_backend(store, base_url=base_url)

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
async def test_s3_url_failed_delete_and_read_log_without_exposing_keys() -> None:
    address = "http://cdn.example.com/files/private/doc.pdf"
    store = _S3mStore()
    store.delete_error = ConnectionError("network down")
    store.get_error = ConnectionError("network down")
    backend = _s3m_backend(store, base_url="http://cdn.example.com/files")

    with captured_log_events(storage, "logger") as events:
        await backend.delete_file(address)
        with pytest.raises(FileNotFoundError) as err:
            await backend.read_file(address)

    assert str(err.value) == f"S3 file not found: {address}"
    assert store.calls == [
        ("delete_object", "media", "private/doc.pdf"),
        ("get_object", "media", "private/doc.pdf"),
    ]
    assert events == [
        {"event": "s3_delete_failed", "log_level": "warning"},
        {"event": "s3_read_failed", "log_level": "error"},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["404", "NoSuchKey", "NotFound"])
async def test_s3_quarantine_delete_missing_object_codes_confirm_absence(
    code: str,
) -> None:
    key = "quarantine/sub/item.bin"
    store = _S3mStore()
    store.objects[("media", key)] = b"bytes"
    store.head_error = _s3m_client_error(
        {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": 404}}
    )
    backend = _s3m_backend(store)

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
async def test_s3_quarantine_delete_accepts_space_and_non_ascii_keys() -> None:
    key = "quarantine/café/\x80 report.bin"
    store = _S3mStore()
    store.objects[("media", key)] = b"bytes"
    store.head_error = _s3m_client_error({"Error": {"Code": "404"}})
    backend = _s3m_backend(store)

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
async def test_s3_quarantine_delete_returns_false_when_object_remains_present() -> None:
    key = "quarantine/stuck.bin"
    store = _S3mStore()
    store.objects[("media", key)] = b"bytes"
    store.keep_on_delete = True
    backend = _s3m_backend(store)

    with captured_log_events(storage, "logger") as events:
        deleted = await backend.delete_quarantine_key(key)

    assert deleted is False
    assert ("media", key) in store.objects
    assert store.calls == [
        ("delete_object", "media", key),
        ("head_object", "media", key),
    ]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response",
    [
        {},
        {"Error": {}},
        {"Error": {"Code": "403"}},
        {"Error": {"Code": "500"}},
        {"Error": {"Code": "nosuchkey"}},
        {"Error": {"Code": "NOSUCHKEY"}},
        {"Error": {"Code": "notfound"}},
        {"Error": {"Code": "NOTFOUND"}},
    ],
)
async def test_s3_quarantine_delete_reraises_non_absence_head_errors(
    response: dict[str, object],
) -> None:
    key = "quarantine/item.bin"
    store = _S3mStore()
    failure = _s3m_client_error(response)
    store.head_error = failure
    backend = _s3m_backend(store)

    with captured_log_events(storage, "logger") as events:
        with pytest.raises(ClientError) as err:
            await backend.delete_quarantine_key(key)

    assert err.value is failure
    assert store.calls == [
        ("delete_object", "media", key),
        ("head_object", "media", key),
    ]
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error_kind", "expected_type"),
    [
        ("client_404", ClientError),
        ("client_403", ClientError),
        ("connection", ConnectionError),
        ("timeout", TimeoutError),
    ],
)
async def test_s3_quarantine_delete_propagates_delete_errors_before_head(
    error_kind: str, expected_type: type[Exception]
) -> None:
    key = "quarantine/item.bin"
    if error_kind == "client_404":
        failure: Exception = _s3m_client_error(
            {"Error": {"Code": "404"}}, "DeleteObject"
        )
    elif error_kind == "client_403":
        failure = _s3m_client_error({"Error": {"Code": "403"}}, "DeleteObject")
    elif error_kind == "connection":
        failure = ConnectionError("lost")
    else:
        failure = TimeoutError("slow")
    store = _S3mStore()
    store.delete_error = failure
    backend = _s3m_backend(store)

    with pytest.raises(expected_type) as err:
        await backend.delete_quarantine_key(key)

    assert err.value is failure
    assert store.calls == [("delete_object", "media", key)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error_type", "message"),
    [
        (ConnectionError, "lost"),
        (TimeoutError, "slow"),
        (RuntimeError, "broken"),
    ],
)
async def test_s3_quarantine_delete_propagates_non_client_head_errors(
    error_type: type[Exception], message: str
) -> None:
    key = "quarantine/item.bin"
    failure = error_type(message)
    store = _S3mStore()
    store.head_error = failure
    backend = _s3m_backend(store)

    with pytest.raises(error_type) as err:
        await backend.delete_quarantine_key(key)

    assert err.value is failure
    assert store.calls == [
        ("delete_object", "media", key),
        ("head_object", "media", key),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "key",
    [
        "",
        "quarantine/",
        "docs/a.bin",
        "quarantine2/a.bin",
        "other/quarantine/a.bin",
        "quarantine/../other/a.bin",
        "quarantine/./a.bin",
        "quarantine//a.bin",
        "quarantine/a/",
        "quarantine/a\\b.bin",
        "quarantine/a%20b.bin",
        "quarantine/a?v=1",
        "quarantine/a#1",
        "quarantine/a;1",
        "quarantine/a\x00b.bin",
        "quarantine/a\x1fb.bin",
        "quarantine/a\x7fb.bin",
        "quarantine/a.bin\n",
        " quarantine/a.bin",
    ],
)
async def test_s3_quarantine_delete_rejects_invalid_keys_before_reaching_store(
    key: str,
) -> None:
    store = _S3mStore()
    backend = _s3m_backend(store)

    with pytest.raises(ValueError) as err:
        await backend.delete_quarantine_key(key)

    assert str(err.value) == "Quarantine key must use the quarantine prefix"
    assert store.calls == []


@pytest.mark.asyncio
async def test_s3_quarantine_delete_runs_delete_then_head_inside_read_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    key = "quarantine/item.bin"
    trace: list[tuple[object, ...]] = []
    real_timeout = storage.asyncio.timeout

    def _s3m_record_timeout(delay: float | None) -> _S3mRecordingTimeout:
        return _S3mRecordingTimeout(real_timeout(delay), trace, delay)

    monkeypatch.setattr(storage.asyncio, "timeout", _s3m_record_timeout)
    store = _S3mStore(trace=trace)
    store.objects[("media", key)] = b"bytes"
    store.head_error = _s3m_client_error({"Error": {"Code": "404"}})
    backend = _s3m_backend(store)

    deleted = await backend.delete_quarantine_key(key)

    assert deleted is True
    assert trace == [
        ("timeout_enter", 15.0),
        ("delete_object", "media", key),
        ("head_object", "media", key),
        ("timeout_exit",),
    ]


_STL_ORIGIN = "http://localhost:8000"
_STL_PREFIX_ERROR = "Listing prefix must be plain path segments ending in '/'"


def _stl_storage(base: Path) -> StaticFSStorage:
    return StaticFSStorage(base, base_url="/static", static_origin=_STL_ORIGIN)


def _stl_write_dated(path: Path, data: bytes, when: datetime) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)
    stamp = when.timestamp()
    os.utime(path, (stamp, stamp))


class _stl_FakeStat:
    """Minimal stat record with explicit modification time and byte size."""

    def __init__(self, *, st_mtime: float, st_size: int) -> None:
        self.st_mtime = st_mtime
        self.st_size = st_size


class _stl_FakeDirEntry:
    """Directory entry standing in for links or entries swapped before stat."""

    def __init__(
        self,
        name: str,
        *,
        is_regular_no_follow: bool,
        is_regular_follow: bool,
        stat_no_follow: _stl_FakeStat,
        stat_follow: _stl_FakeStat | None = None,
    ) -> None:
        self.name = name
        self._is_regular_no_follow = is_regular_no_follow
        self._is_regular_follow = is_regular_follow
        self._stat_no_follow = stat_no_follow
        self._stat_follow = stat_no_follow if stat_follow is None else stat_follow
        self.is_file_flags: list[object] = []
        self.stat_flags: list[object] = []

    def is_file(self, *, follow_symlinks: bool = True) -> bool:
        self.is_file_flags.append(follow_symlinks)
        if follow_symlinks:
            return self._is_regular_follow
        return self._is_regular_no_follow

    def stat(self, *, follow_symlinks: bool = True) -> _stl_FakeStat:
        self.stat_flags.append(follow_symlinks)
        if follow_symlinks:
            return self._stat_follow
        return self._stat_no_follow


def _stl_prepend_entries(
    monkeypatch: pytest.MonkeyPatch,
    leading: list[_stl_FakeDirEntry],
) -> None:
    real_scandir = os.scandir

    @contextmanager
    def scandir(path: os.PathLike[str]) -> Iterator[list[object]]:
        with real_scandir(path) as real_entries:
            yield [*leading, *real_entries]

    monkeypatch.setattr(storage.os, "scandir", scandir)


@pytest.mark.asyncio
async def test_list_objects_returns_direct_regular_files_with_posix_metadata(
    tmp_path: Path,
) -> None:
    alpha_stamp = datetime(2030, 1, 2, 3, 4, 5, tzinfo=UTC)
    empty_stamp = datetime(2031, 6, 7, 8, 9, 10, tzinfo=UTC)
    hidden_stamp = datetime(2032, 11, 12, 13, 14, 15, tzinfo=UTC)
    nested_stamp = datetime(2033, 2, 3, 4, 5, 6, tzinfo=UTC)

    _stl_write_dated(tmp_path / "nested/sub/alpha.bin", b"hello storage", alpha_stamp)
    _stl_write_dated(tmp_path / "nested/sub/empty.txt", b"", empty_stamp)
    _stl_write_dated(tmp_path / "nested/sub/.hidden", b"ok", hidden_stamp)
    _stl_write_dated(tmp_path / "nested/sub/child/deeper.txt", b"deep", nested_stamp)
    _stl_write_dated(tmp_path / "nested/sibling.txt", b"outside", nested_stamp)

    expected = {
        "nested/sub/alpha.bin": (alpha_stamp, 13),
        "nested/sub/empty.txt": (empty_stamp, 0),
        "nested/sub/.hidden": (hidden_stamp, 2),
    }

    with captured_log_events(storage, "logger") as events:
        listed = await _stl_storage(tmp_path).list_objects("nested/sub/", limit=10)

    assert events == []
    assert isinstance(listed, list)
    assert len(listed) == 3
    by_key = {item.key: item for item in listed}
    assert set(by_key) == set(expected)
    for key, (expected_time, expected_size) in expected.items():
        item = by_key[key]
        assert isinstance(item, StoredObject)
        assert item == StoredObject(key, expected_time, expected_size)
        assert item.key == key
        assert item.last_modified == expected_time
        assert item.last_modified.tzinfo is UTC
        assert item.last_modified.utcoffset() == timedelta(0)
        assert item.size == expected_size


@pytest.mark.asyncio
async def test_list_objects_returns_empty_for_missing_empty_and_file_prefixes(
    tmp_path: Path,
) -> None:
    (tmp_path / "empty").mkdir()
    (tmp_path / "plain").write_bytes(b"not a directory")
    backend = _stl_storage(tmp_path)

    for prefix in ("missing/", "empty/", "plain/"):
        listed = await backend.list_objects(prefix, limit=5)
        assert isinstance(listed, list)
        assert listed == []


@pytest.mark.asyncio
async def test_list_objects_enforces_exact_limit_boundary(tmp_path: Path) -> None:
    first_stamp = datetime(2030, 3, 4, 5, 6, 7, tzinfo=UTC)
    second_stamp = datetime(2030, 3, 5, 5, 6, 7, tzinfo=UTC)
    third_stamp = datetime(2030, 3, 6, 5, 6, 7, tzinfo=UTC)

    _stl_write_dated(tmp_path / "batch/one.bin", b"one", first_stamp)
    _stl_write_dated(tmp_path / "batch/two.bin", b"three", second_stamp)
    _stl_write_dated(tmp_path / "batch/three.bin", b"seven!!", third_stamp)

    expected = {
        "batch/one.bin": (first_stamp, 3),
        "batch/two.bin": (second_stamp, 5),
        "batch/three.bin": (third_stamp, 7),
    }
    backend = _stl_storage(tmp_path)

    zero_page = await backend.list_objects("batch/", limit=0)
    assert isinstance(zero_page, list)
    assert zero_page == []

    partial = await backend.list_objects("batch/", limit=2)
    assert isinstance(partial, list)
    assert len(partial) == 2
    assert len({item.key for item in partial}) == 2
    for item in partial:
        expected_time, expected_size = expected[item.key]
        assert item.last_modified == expected_time
        assert item.last_modified.tzinfo is UTC
        assert item.size == expected_size

    exact = await backend.list_objects("batch/", limit=3)
    assert isinstance(exact, list)
    assert {item.key for item in exact} == set(expected)

    larger = await backend.list_objects("batch/", limit=10)
    assert isinstance(larger, list)
    assert {item.key for item in larger} == set(expected)


@pytest.mark.asyncio
async def test_list_objects_skips_directories_and_links_and_keeps_scanning(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    kept_stamp = datetime(2030, 5, 6, 7, 8, 9, tzinfo=UTC)
    _stl_write_dated(tmp_path / "docs/kept.txt", b"inside", kept_stamp)
    _stl_write_dated(tmp_path / "docs/sub/ignored.txt", b"nested", kept_stamp)

    dir_entry = _stl_FakeDirEntry(
        "virtual-dir",
        is_regular_no_follow=False,
        is_regular_follow=False,
        stat_no_follow=_stl_FakeStat(st_mtime=0.0, st_size=0),
    )
    link_entry = _stl_FakeDirEntry(
        "linked.txt",
        is_regular_no_follow=False,
        is_regular_follow=True,
        stat_no_follow=_stl_FakeStat(st_mtime=0.0, st_size=42),
    )
    _stl_prepend_entries(monkeypatch, [dir_entry, link_entry])

    listed = await _stl_storage(tmp_path).list_objects("docs/", limit=5)

    assert isinstance(listed, list)
    assert len(listed) == 1
    item = listed[0]
    assert item == StoredObject("docs/kept.txt", kept_stamp, 6)
    assert item.last_modified.tzinfo is UTC
    assert item.size == 6
    assert len(dir_entry.is_file_flags) == 1
    assert dir_entry.is_file_flags[0] is False
    assert dir_entry.stat_flags == []
    assert len(link_entry.is_file_flags) == 1
    assert link_entry.is_file_flags[0] is False
    assert link_entry.stat_flags == []


@pytest.mark.asyncio
async def test_list_objects_reads_entry_stat_without_following_links(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    (tmp_path / "docs").mkdir()
    link_stamp = datetime(2030, 2, 3, 4, 5, 6, tzinfo=UTC)
    target_stamp = datetime(2035, 8, 9, 10, 11, 12, tzinfo=UTC)
    raced_entry = _stl_FakeDirEntry(
        "raced.txt",
        is_regular_no_follow=True,
        is_regular_follow=True,
        stat_no_follow=_stl_FakeStat(st_mtime=link_stamp.timestamp(), st_size=11),
        stat_follow=_stl_FakeStat(st_mtime=target_stamp.timestamp(), st_size=99),
    )
    _stl_prepend_entries(monkeypatch, [raced_entry])

    listed = await _stl_storage(tmp_path).list_objects("docs/", limit=5)

    assert isinstance(listed, list)
    assert len(listed) == 1
    item = listed[0]
    assert item.key == "docs/raced.txt"
    assert item.last_modified == link_stamp
    assert item.last_modified.tzinfo is UTC
    assert item.size == 11
    assert len(raced_entry.is_file_flags) == 1
    assert raced_entry.is_file_flags[0] is False
    assert len(raced_entry.stat_flags) == 1
    assert raced_entry.stat_flags[0] is False


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("prefix", "filename"),
    [
        ("a/..b/", "item.txt"),
        ("a/.hidden/", "keep.txt"),
        ("my folder/", "doc.txt"),
        ("café/", "naïve.txt"),
    ],
)
async def test_list_objects_accepts_dotted_spaced_and_unicode_prefixes(
    prefix: str,
    filename: str,
    tmp_path: Path,
) -> None:
    stamp = datetime(2030, 7, 8, 9, 10, 11, tzinfo=UTC)
    _stl_write_dated(tmp_path / prefix / filename, b"data", stamp)

    listed = await _stl_storage(tmp_path).list_objects(prefix, limit=5)

    assert len(listed) == 1
    assert listed[0] == StoredObject(f"{prefix}{filename}", stamp, 4)
    assert listed[0].last_modified.tzinfo is UTC
    assert listed[0].size == 4


@pytest.mark.asyncio
async def test_list_objects_accepts_c1_character_in_missing_prefix(
    tmp_path: Path,
) -> None:
    listed = await _stl_storage(tmp_path).list_objects("docs/\x80/", limit=5)

    assert listed == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "prefix",
    [
        "",
        "/",
        "docs",
        "/docs/",
        "docs//sub/",
        "./",
        "docs/./sub/",
        "../",
        "docs/../sub/",
        "docs\\sub/",
        "docs\\",
        "docs\x00/",
        "docs\x1f/",
        "docs\x7f/",
    ],
)
async def test_list_objects_rejects_invalid_prefixes_without_logging(
    prefix: str,
    tmp_path: Path,
) -> None:
    with captured_log_events(storage, "logger") as events:
        with pytest.raises(ValueError) as error:
            await _stl_storage(tmp_path).list_objects(prefix, limit=1)

    assert str(error.value) == _STL_PREFIX_ERROR
    assert events == []


@pytest.mark.asyncio
async def test_list_objects_rejects_prefix_resolving_outside_base_dir(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_resolve = Path.resolve

    def resolve(path: Path, strict: bool = False) -> Path:
        if path.name == "docs":
            return real_resolve(tmp_path / "outside")
        return real_resolve(path, strict=strict)

    monkeypatch.setattr(Path, "resolve", resolve)

    with pytest.raises(ValueError, match=r"^Resolved path escapes base directory$"):
        await _stl_storage(tmp_path / "base").list_objects("docs/", limit=1)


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
        await _stl_storage(base).list_objects("docs/", limit=1)


@pytest.mark.asyncio
async def test_list_objects_reports_unresolvable_prefix_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_resolve = Path.resolve

    def resolve(path: Path, strict: bool = False) -> Path:
        if path.name == "docs":
            raise OSError("unreadable")
        return real_resolve(path, strict=strict)

    monkeypatch.setattr(Path, "resolve", resolve)

    with pytest.raises(ValueError, match=r"^Cannot resolve path: unreadable$"):
        await _stl_storage(tmp_path / "base").list_objects("docs/", limit=1)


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
            await _stl_storage(tmp_path).list_objects("docs/", limit=5)

    assert events == []


def test_canonical_file_url_accepts_literal_placeholder_names(tmp_path: Path) -> None:
    backend = StaticFSStorage(tmp_path, base_url="/static")
    assert backend.canonical_file_url("XXXX") == "http://localhost:8000/static/XXXX"
    assert backend.canonical_file_url("XX.XX") == "http://localhost:8000/static/XX.XX"


def test_canonical_file_url_rejects_absolute_candidate_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    backend = StaticFSStorage(tmp_path, base_url="/static")
    with monkeypatch.context() as mp:
        mp.setattr(Path, "is_absolute", lambda _self: True)
        with pytest.raises(ValueError, match=r"^Relative path must not be absolute$"):
            backend.canonical_file_url("folder/file.png")
