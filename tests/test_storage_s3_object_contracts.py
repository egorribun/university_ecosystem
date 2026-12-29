"""What the S3 backend stores, serves and refuses, against an in-memory object store."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import aioboto3
import pytest
from botocore.exceptions import ClientError

from app.services import storage
from app.services.storage import S3Storage, StoredObject, get_storage_backend
from tests.helpers.log_events import captured_log_events

STAMP = datetime(2030, 1, 1, 12, 0, tzinfo=UTC)


def _client_error(response: dict[str, Any]) -> ClientError:
    return ClientError(response, "HeadObject")


class _Body:
    def __init__(self, data: bytes) -> None:
        self.data = data

    async def __aenter__(self) -> _Body:
        return self

    async def __aexit__(self, *_: object) -> None:
        return None

    async def read(self, size: int | None = None) -> bytes:
        chunk = self.data if size is None else self.data[:size]
        self.data = self.data[len(chunk) :]
        return chunk


class _Store:
    """The object store behind the client; every call yields to the loop once."""

    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], dict[str, Any]] = {}
        self.head_error: Exception | None = None
        self.put_error: Exception | None = None
        self.delete_error: Exception | None = None
        self.versioning: Any = {}
        self.page: Any = {"IsTruncated": False}

    async def put_object(self, **args: Any) -> None:
        await asyncio.sleep(0)
        if self.put_error is not None:
            raise self.put_error
        self.objects[args["Bucket"], args["Key"]] = args

    async def delete_object(self, *, Bucket: str, Key: str) -> None:
        await asyncio.sleep(0)
        if self.delete_error is not None:
            raise self.delete_error
        self.objects.pop((Bucket, Key), None)

    async def head_object(self, *, Bucket: str, Key: str) -> None:
        await asyncio.sleep(0)
        if self.head_error is not None:
            raise self.head_error
        if (Bucket, Key) not in self.objects:
            raise _client_error({"Error": {"Code": "404"}})

    async def get_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        await asyncio.sleep(0)
        if (Bucket, Key) not in self.objects:
            raise _client_error({"Error": {"Code": "NoSuchKey"}})
        return {"Body": _Body(self.objects[Bucket, Key]["Body"])}

    async def get_bucket_versioning(self, *, Bucket: str) -> Any:
        await asyncio.sleep(0)
        return self.versioning

    async def list_objects_v2(self, **_args: Any) -> Any:
        await asyncio.sleep(0)
        return self.page


def _backend(store: _Store, **options: Any) -> S3Storage:
    return S3Storage(bucket="media", client=store, **options)


class _ClientContext:
    async def __aenter__(self) -> _Store:
        return _Store()

    async def __aexit__(self, *_: object) -> None:
        return None


async def _connection_settings(
    monkeypatch: pytest.MonkeyPatch, backend: Any
) -> dict[str, Any]:
    """Return what the backend hands to the SDK when it opens a client."""
    seen: dict[str, Any] = {}

    class _Session:
        def client(self, service: str, **kwargs: Any) -> _ClientContext:
            seen.update(kwargs, service=service)
            return _ClientContext()

    monkeypatch.setattr(aioboto3, "Session", _Session)
    await backend.delete_file("probe.bin")
    return seen


def _settings(**values: Any) -> SimpleNamespace:
    return SimpleNamespace(
        **{
            "storage_s3_bucket": "media",
            "storage_static_origin": "http://localhost:8000",
            **values,
        }
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["s3", " MinIO "])
async def test_configured_s3_connection_reaches_the_sdk(
    name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    identity, phrase = uuid4().hex, uuid4().hex
    backend = get_storage_backend(
        _settings(
            storage_backend=name,
            storage_s3_region="eu-central-1",
            storage_s3_access_key_id=identity,
            storage_s3_secret_access_key=phrase,
            storage_s3_endpoint_url="http://minio:9000",
            storage_s3_base_url="https://cdn.example.com/media",
        )
    )

    seen = await _connection_settings(monkeypatch, backend)

    assert seen == {
        "service": "s3",
        "region_name": "eu-central-1",
        "aws_access_key_id": identity,
        "aws_secret_access_key": phrase,
        "endpoint_url": "http://minio:9000",
    }
    assert backend.base_url == "https://cdn.example.com/media"


@pytest.mark.asyncio
async def test_missing_s3_options_leave_the_sdk_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = get_storage_backend(_settings(storage_backend="s3"))

    seen = await _connection_settings(monkeypatch, backend)

    assert seen == {
        "service": "s3",
        "region_name": None,
        "aws_access_key_id": None,
        "aws_secret_access_key": None,
        "endpoint_url": None,
    }
    assert backend.base_url == "https://media.s3.amazonaws.com"


def test_unknown_backend_is_refused_with_its_configured_name() -> None:
    with pytest.raises(ValueError) as error:
        get_storage_backend(_settings(storage_backend="Database"))

    assert str(error.value) == "Unsupported storage backend: Database"


@pytest.mark.parametrize(
    ("options", "expected"),
    [
        ({"base_url": "https://cdn.example.com/BOX/"}, "https://cdn.example.com/BOX"),
        ({"endpoint_url": "http://minio:9000/"}, "http://minio:9000/media"),
        ({"endpoint_url": "/gateway/BOX"}, "/gateway/BOX/media"),
    ],
)
def test_public_base_address_is_derived_without_outer_slashes(
    options: dict[str, str], expected: str
) -> None:
    assert S3Storage(bucket="media", **options).base_url == expected


def test_bucket_name_is_required() -> None:
    with pytest.raises(ValueError) as error:
        S3Storage(bucket="")

    assert str(error.value) == "Bucket name must not be empty"


@pytest.mark.asyncio
async def test_cancellable_upload_stores_body_and_headers() -> None:
    store = _Store()

    url = await _backend(store).save_file_cancellable(
        "docs/a.pdf",
        b"%PDF",
        content_type="application/pdf",
        cache_control="private, max-age=60",
    )

    assert url == "https://media.s3.amazonaws.com/docs/a.pdf"
    assert store.objects["media", "docs/a.pdf"] == {
        "Bucket": "media",
        "Key": "docs/a.pdf",
        "Body": b"%PDF",
        "ContentType": "application/pdf",
        "CacheControl": "private, max-age=60",
    }


@pytest.mark.asyncio
async def test_hanging_upload_is_cut_off_and_reported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(storage, "_S3_WRITE_TIMEOUT", 0)
    store = _Store()

    with captured_log_events(storage) as events:
        with pytest.raises(TimeoutError):
            await _backend(store).save_file("a.bin", b"data")

    assert store.objects == {}
    assert events == [{"event": "s3_upload_failed", "log_level": "warning"}]


@pytest.mark.asyncio
async def test_failed_cleanup_of_an_abandoned_upload_is_reported() -> None:
    store = _Store()
    store.put_error = ConnectionError("lost")
    store.delete_error = RuntimeError("refused")

    with captured_log_events(storage) as events:
        with pytest.raises(ConnectionError, match="lost"):
            await _backend(store).save_file_cancellable("a.bin", b"data")

    assert {
        "event": "s3_abandoned_upload_delete_failed",
        "log_level": "warning",
    } in events


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation",
    [
        lambda backend: backend.exists("a.bin"),
        lambda backend: backend.assert_quarantine_versioning_disabled(),
        lambda backend: backend.list_objects("docs/", limit=1),
        lambda backend: backend.list_quarantine_page(None, limit=1),
        lambda backend: backend.delete_quarantine_key("quarantine/a.bin"),
    ],
    ids=["exists", "versioning", "list", "quarantine-list", "quarantine-delete"],
)
async def test_hanging_read_operations_are_cut_off(
    operation: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(storage, "_S3_READ_TIMEOUT", 0)

    with pytest.raises(TimeoutError):
        await operation(_backend(_Store()))


@pytest.mark.asyncio
async def test_hanging_download_reads_as_a_missing_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = _Store()
    await _backend(store).save_file("a.bin", b"data")
    monkeypatch.setattr(storage, "_S3_READ_TIMEOUT", 0)

    with pytest.raises(FileNotFoundError) as error:
        await _backend(store).read_file("a.bin")

    assert str(error.value) == "S3 file not found: a.bin"


@pytest.mark.asyncio
async def test_hanging_delete_is_given_up_and_keeps_the_object(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = _Store()
    await _backend(store).save_file("a.bin", b"data")
    monkeypatch.setattr(storage, "_S3_READ_TIMEOUT", 0)

    await _backend(store).delete_file("a.bin")

    assert ("media", "a.bin") in store.objects


@pytest.mark.asyncio
async def test_download_returns_the_stored_bytes_and_names_a_missing_one() -> None:
    store = _Store()
    backend = _backend(store)
    await backend.save_file("a.bin", b"data")

    assert await backend.read_file("a.bin") == b"data"
    with pytest.raises(FileNotFoundError) as error:
        await backend.read_file("gone.bin")
    assert str(error.value) == "S3 file not found: gone.bin"


@pytest.mark.asyncio
@pytest.mark.parametrize("code", ["404", "NoSuchKey", "NotFound"])
async def test_every_missing_object_answer_means_absent(code: str) -> None:
    store = _Store()
    store.head_error = _client_error({"Error": {"Code": code}})

    assert await _backend(store).exists("a.bin") is False
    assert await _backend(store).delete_quarantine_key("quarantine/a.bin") is True


@pytest.mark.asyncio
@pytest.mark.parametrize("response", [{}, {"Error": {}}, {"Error": {"Code": "403"}}])
async def test_other_answers_of_the_store_are_not_taken_as_absence(
    response: dict[str, Any],
) -> None:
    store = _Store()
    store.head_error = _client_error(response)

    with pytest.raises(ClientError):
        await _backend(store).exists("a.bin")
    with pytest.raises(ClientError):
        await _backend(store).delete_quarantine_key("quarantine/a.bin")


@pytest.mark.asyncio
async def test_foreign_address_does_not_exist() -> None:
    assert await _backend(_Store()).exists("https://other.example.com/a.bin") is False


class _EveryKey(_Store):
    """A store that holds whatever it is asked for and notes the requests."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[tuple[str, str]] = []

    async def head_object(self, *, Bucket: str, Key: str) -> None:
        await asyncio.sleep(0)
        self.asked.append((Bucket, Key))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("base_url", "address", "key"),
    [
        (None, "https://media.s3.amazonaws.com/XA/b.png", "XA/b.png"),
        ("https://cdn.example.com/f", "https://cdn.example.com/f/XA.png", "XA.png"),
        ("http://cdn.example.com", "http://cdn.example.com/a.png", "a.png"),
        (None, "s3://media/XA/b.png", "XA/b.png"),
        ("/media", "/media/XA.png", "XA.png"),
        ("/media", "XA/b.png", "XA/b.png"),
    ],
)
async def test_own_addresses_reach_the_exact_key(
    base_url: str | None, address: str, key: str
) -> None:
    store = _EveryKey()

    assert await _backend(store, base_url=base_url).exists(address) is True
    assert store.asked == [("media", key)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "address",
    [
        "",
        "https://media.s3.amazonaws.com",
        "https://media.s3.amazonaws.com/a.png?v=1",
        "https://media.s3.amazonaws.com/a.png#top",
        "https://media.s3.amazonaws.com/a.png;v=1",
        "http://media.s3.amazonaws.com/a.png",
        "https://other.s3.amazonaws.com/a.png",
        "s3://other/a.png",
        "ftp://media.s3.amazonaws.com/a.png",
        "a//b.png",
        "a/./b.png",
        "a/../b.png",
        "a\x1fb.png",
    ],
)
async def test_foreign_or_ambiguous_addresses_reach_no_object(address: str) -> None:
    store = _EveryKey()

    assert await _backend(store).exists(address) is False
    assert store.asked == []


@pytest.mark.parametrize(
    ("key", "message"),
    [
        ("", "Relative path must not be empty"),
        ("a\x1fb", "Relative path contains control characters"),
        ("a.png ", "Relative path must not contain outer whitespace"),
        ("a//b", "Relative path must not escape bucket prefix"),
        ("a/../b", "Relative path must not escape bucket prefix"),
    ],
)
@pytest.mark.asyncio
async def test_unsafe_upload_keys_are_refused_before_anything_is_stored(
    key: str, message: str
) -> None:
    store = _Store()

    with pytest.raises(ValueError) as error:
        await _backend(store).save_file(key, b"data")

    assert str(error.value) == message
    assert store.objects == {}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response",
    [
        {},
        {"Status": "", "MFADelete": ""},
        {"ResponseMetadata": {"HTTPStatusCode": 200}},
    ],
)
async def test_unversioned_bucket_answers_are_accepted(response: Any) -> None:
    store = _Store()
    store.versioning = response

    assert await _backend(store).assert_quarantine_versioning_disabled() is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response",
    [None, {"Status": "Enabled"}, {"MFADelete": "Disabled"}, {"Extra": ""}],
)
async def test_versioned_or_unreadable_bucket_answers_are_refused(
    response: Any,
) -> None:
    store = _Store()
    store.versioning = response

    with pytest.raises(RuntimeError) as error:
        await _backend(store).assert_quarantine_versioning_disabled()

    assert str(error.value) == "Quarantine requires an unversioned S3 bucket"


@pytest.mark.asyncio
async def test_listing_answers_without_contents_are_empty_pages() -> None:
    backend = _backend(_Store())

    assert await backend.list_objects("docs/", limit=3) == []
    page = await backend.list_quarantine_page(None, limit=3)
    assert (page.objects, page.next_cursor) == ((), None)


@pytest.mark.asyncio
async def test_direct_children_keep_their_upload_time() -> None:
    store = _Store()
    store.page = {
        "IsTruncated": False,
        "Contents": [{"Key": "docs/a", "LastModified": STAMP}],
    }

    listed = await _backend(store).list_objects("docs/", limit=3)

    assert listed == [StoredObject("docs/a", STAMP)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("page", "message"),
    [
        ([], "S3 returned an invalid quarantine page status"),
        (
            {"IsTruncated": False, "Contents": {}},
            "S3 returned an invalid quarantine inventory page",
        ),
        (
            {"IsTruncated": False, "Contents": ["a"]},
            "S3 returned invalid quarantine object metadata",
        ),
        (
            {"IsTruncated": False, "Contents": [{"Size": 1}]},
            "S3 returned an invalid quarantine object key",
        ),
        (
            {"IsTruncated": False, "Contents": [{"Key": "quarantine/../a"}]},
            "S3 returned an invalid quarantine object key",
        ),
        (
            {
                "IsTruncated": False,
                "Contents": [{"Key": "quarantine/a", "Size": -1}],
            },
            "S3 returned an invalid quarantine object size",
        ),
        ({"IsTruncated": True}, "S3 omitted its quarantine continuation token"),
        (
            {"IsTruncated": True, "NextContinuationToken": ""},
            "S3 omitted its quarantine continuation token",
        ),
        (
            {"IsTruncated": True, "NextContinuationToken": 5},
            "S3 omitted its quarantine continuation token",
        ),
    ],
)
async def test_malformed_quarantine_pages_are_refused_with_the_reason(
    page: Any, message: str
) -> None:
    store = _Store()
    store.page = page

    with pytest.raises(RuntimeError) as error:
        await _backend(store).list_quarantine_page(None, limit=5)

    assert str(error.value) == message


@pytest.mark.asyncio
async def test_empty_objects_are_listed_and_a_final_page_has_no_cursor() -> None:
    store = _Store()
    store.page = {
        "IsTruncated": False,
        "NextContinuationToken": "stale",
        "Contents": [{"Key": "quarantine/a", "Size": 0, "LastModified": STAMP}],
    }

    page = await _backend(store).list_quarantine_page(None, limit=1000)

    assert [(item.key, item.size_bytes) for item in page.objects] == [
        ("quarantine/a", 0)
    ]
    assert page.next_cursor is None


@pytest.mark.asyncio
async def test_quarantine_refusals_name_their_reason() -> None:
    backend = _backend(_Store())

    with pytest.raises(ValueError) as cursor_error:
        await backend.list_quarantine_page("", limit=1)
    with pytest.raises(ValueError) as key_error:
        await backend.delete_quarantine_key("docs/a")

    assert str(cursor_error.value) == "Invalid S3 quarantine inventory cursor"
    assert str(key_error.value) == "Quarantine key must use the quarantine prefix"
