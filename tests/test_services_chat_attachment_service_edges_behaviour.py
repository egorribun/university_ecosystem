"""Behavioural edge tests for the chat attachment service."""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace, TracebackType
from unittest.mock import AsyncMock, MagicMock

import pytest
from botocore.exceptions import ClientError
from fastapi import HTTPException, UploadFile
from starlette.datastructures import Headers

from app.schemas.dtos.chat import AttachmentDTO
from app.services.chat import attachment_service
from app.services.chat.attachment_service import (
    AttachmentCleanupError,
    AttachmentCopyError,
    ChatAttachmentService,
)
from app.services.storage import S3Storage, StaticFSStorage

_ALLOWED_MIME_TYPES = {"image/png", "video/mp4"}
_ALLOWED_EXTENSIONS = {"png", "mp4"}
_DEFAULT_MAX_SIZE = 2048
_FIXED_TIME = datetime(2026, 9, 27, 12, 0, tzinfo=UTC)


class _YieldOnce:
    """Yield one event-loop turn without any timer or wait."""

    def __await__(self):
        yield


class _AsyncByteStream:
    """Minimal async streaming body for injected S3 clients."""

    def __init__(self, data: bytes) -> None:
        self._data = data
        self._offset = 0

    async def __aenter__(self) -> _AsyncByteStream:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False

    async def read(self, size: int = -1) -> bytes:
        if size < 0:
            chunk = self._data[self._offset :]
            self._offset = len(self._data)
            return chunk
        chunk = self._data[self._offset : self._offset + size]
        self._offset += len(chunk)
        return chunk


class _FakeS3Client:
    """In-memory S3 client double recording object calls."""

    def __init__(self, objects: dict[str, bytes] | None = None) -> None:
        self.objects: dict[str, bytes] = dict(objects or {})
        self.deleted: list[tuple[str, str]] = []
        self.heads: list[tuple[str, str]] = []
        self.gets: list[tuple[str, str]] = []

    async def delete_object(self, *, Bucket: str, Key: str) -> None:
        self.deleted.append((Bucket, Key))
        self.objects.pop(Key, None)

    async def head_object(self, *, Bucket: str, Key: str) -> dict[str, str]:
        self.heads.append((Bucket, Key))
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "404"}}, "HeadObject")
        return {}

    async def get_object(self, *, Bucket: str, Key: str) -> dict[str, _AsyncByteStream]:
        self.gets.append((Bucket, Key))
        if Key not in self.objects:
            raise ClientError({"Error": {"Code": "404"}}, "GetObject")
        return {"Body": _AsyncByteStream(self.objects[Key])}


class _CustomStorageBackend:
    """Storage backend outside the S3 and static filesystem classes."""

    def __init__(
        self,
        *,
        data: bytes = b"",
        delete_errors: dict[str, BaseException] | None = None,
        exists_results: dict[str, bool | BaseException] | None = None,
        read_error: BaseException | None = None,
    ) -> None:
        self._data = data
        self._delete_errors = dict(delete_errors or {})
        self._exists_results = dict(exists_results or {})
        self._read_error = read_error
        self.deleted: list[str] = []
        self.checked: list[str] = []
        self.read_calls: list[tuple[str, int | None]] = []

    async def save_file(
        self,
        relative_path: str,
        data: bytes,
        *,
        content_type: str | None = None,
        cache_control: str | None = None,
    ) -> str:
        return f"custom://store/{relative_path}"

    async def delete_file(self, file_url: str) -> None:
        self.deleted.append(file_url)
        error = self._delete_errors.get(file_url)
        if error is not None:
            raise error

    async def exists(self, file_url_or_path: str) -> bool:
        self.checked.append(file_url_or_path)
        outcome = self._exists_results.get(file_url_or_path, False)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    async def read_file(
        self, file_url_or_path: str, *, max_bytes: int | None = None
    ) -> bytes:
        self.read_calls.append((file_url_or_path, max_bytes))
        if self._read_error is not None:
            raise self._read_error
        return self._data


def _make_settings(*, max_size: int = _DEFAULT_MAX_SIZE) -> SimpleNamespace:
    return SimpleNamespace(
        chat_attachment_allowed_mime_types_set=set(_ALLOWED_MIME_TYPES),
        chat_attachment_allowed_extensions_set=set(_ALLOWED_EXTENSIONS),
        chat_attachment_max_size_bytes=max_size,
    )


def _make_upload(
    data: bytes = b"file-bytes",
    *,
    filename: str | None = "photo.png",
    content_type: str | None = "image/png",
    size: int | None = 10,
) -> UploadFile:
    headers = Headers({"content-type": content_type}) if content_type else Headers()
    return UploadFile(
        file=BytesIO(data),
        size=size,
        filename=filename,
        headers=headers,
    )


def _make_attachment(
    *,
    url: str = "/static/chat/source.png",
    size: int = 5,
    filename: str = "photo.png",
    file_type: str = "image",
) -> AttachmentDTO:
    return AttachmentDTO(
        id=uuid.uuid4(),
        message_id=uuid.uuid4(),
        url=url,
        file_type=file_type,
        filename=filename,
        size=size,
        created_at=_FIXED_TIME,
    )


def _write_file(root: Path, relative: str, content: bytes = b"data") -> Path:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return path


# ---------------------------------------------------------------------------
# process_upload
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("locale", "upload_size"),
    [("en", 12), ("ru", 7), (None, None), ("en", 0)],
)
async def test_process_upload_scans_before_saving_with_all_chat_options(
    monkeypatch: pytest.MonkeyPatch,
    locale: str | None,
    upload_size: int | None,
) -> None:
    monkeypatch.setattr(attachment_service, "settings", _make_settings())
    chat_id = uuid.uuid4()
    upload = _make_upload(size=upload_size)
    order: list[str] = []
    scan_calls: list[tuple[tuple[object, ...], dict[str, object]]] = []
    save_calls: list[tuple[tuple[object, ...], dict[str, object]]] = []
    meta = {
        "url": "/static/chat_uploads/stored.png",
        "detected_type": "image/png",
        "filename": "stored.png",
        "size": 12,
    }

    async def fake_scan(*args: object, **kwargs: object) -> None:
        order.append("scan")
        scan_calls.append((args, kwargs))

    async def fake_save(*args: object, **kwargs: object) -> dict[str, object]:
        order.append("save")
        save_calls.append((args, kwargs))
        return meta

    monkeypatch.setattr(attachment_service, "scan_for_malware", fake_scan)
    monkeypatch.setattr(attachment_service, "save_attachment", fake_save)

    try:
        result = await ChatAttachmentService().process_upload(
            upload, chat_id, locale=locale
        )
    finally:
        await upload.close()

    assert order == ["scan", "save"]
    assert scan_calls == [((upload,), {"locale": locale, "size_bytes": upload_size})]
    assert save_calls == [
        (
            (upload, "chat_uploads", f"chat_{chat_id}"),
            {
                "locale": locale,
                "allowed_mime_types": {"image/png", "video/mp4"},
                "allowed_extensions": {"png", "mp4"},
                "max_size_bytes": 2048,
                "return_meta": True,
                "sanitize_image_metadata": True,
                "canonical_static_url": True,
            },
        )
    ]
    assert list(result.keys()) == ["url", "file_type", "filename", "size"]
    assert result == {
        "url": "/static/chat_uploads/stored.png",
        "file_type": "image",
        "filename": "stored.png",
        "size": 12,
    }
    assert type(result["url"]) is str
    assert type(result["file_type"]) is str
    assert type(result["filename"]) is str
    assert type(result["size"]) is int


@pytest.mark.asyncio
async def test_process_upload_stops_before_saving_when_scan_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(attachment_service, "settings", _make_settings())
    upload = _make_upload(size=4)
    rejection = HTTPException(status_code=400, detail="Rejected by scanner")
    save = AsyncMock()
    monkeypatch.setattr(
        attachment_service, "scan_for_malware", AsyncMock(side_effect=rejection)
    )
    monkeypatch.setattr(attachment_service, "save_attachment", save)

    try:
        with pytest.raises(HTTPException) as exc_info:
            await ChatAttachmentService().process_upload(
                upload, uuid.uuid4(), locale="en"
            )
    finally:
        await upload.close()

    assert exc_info.value is rejection
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "Rejected by scanner"
    save.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("meta", "locale", "expected_detail"),
    [
        ("/static/chat/file.png", "en", "The attachment could not be processed"),
        ("/static/chat/file.png", "ru", "Не удалось обработать вложение"),
        ("/static/chat/file.png", None, "The attachment could not be processed"),
        ("/static/chat/file.png", "", "The attachment could not be processed"),
        (None, "ru", "Не удалось обработать вложение"),
        (["not", "a", "dict"], "en", "The attachment could not be processed"),
    ],
)
async def test_process_upload_rejects_non_dict_metadata_with_localized_500(
    monkeypatch: pytest.MonkeyPatch,
    meta: object,
    locale: str | None,
    expected_detail: str,
) -> None:
    monkeypatch.setattr(attachment_service, "settings", _make_settings())
    upload = _make_upload(size=3)
    monkeypatch.setattr(attachment_service, "scan_for_malware", AsyncMock())
    monkeypatch.setattr(
        attachment_service, "save_attachment", AsyncMock(return_value=meta)
    )

    try:
        with pytest.raises(HTTPException) as exc_info:
            await ChatAttachmentService().process_upload(
                upload, uuid.uuid4(), locale=locale
            )
    finally:
        await upload.close()

    assert exc_info.value.status_code == 500
    assert exc_info.value.detail == expected_detail


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("meta", "expected_type"),
    [
        ({"detected_type": "image/png", "content_type": "application/pdf"}, "image"),
        ({"detected_type": "image/svg+xml"}, "image"),
        ({"detected_type": "video/mp4", "content_type": "image/png"}, "video"),
        ({"detected_type": "video/quicktime"}, "video"),
        ({"detected_type": "application/pdf", "content_type": "image/png"}, "file"),
        (
            {"detected_type": "application/octet-stream", "content_type": "video/mp4"},
            "file",
        ),
        ({"detected_type": "", "content_type": "image/webp"}, "image"),
        ({"detected_type": None, "content_type": "video/webm"}, "video"),
        ({"detected_type": "", "content_type": "text/plain"}, "file"),
        ({"detected_type": None, "content_type": None}, "file"),
        ({}, "file"),
        ({"detected_type": "ximage/png"}, "file"),
        ({"detected_type": "xvideo/mp4"}, "file"),
        ({"detected_type": "image"}, "file"),
        ({"detected_type": "video"}, "file"),
    ],
)
async def test_process_upload_classifies_file_type_with_detected_type_precedence(
    monkeypatch: pytest.MonkeyPatch,
    meta: dict[str, object],
    expected_type: str,
) -> None:
    monkeypatch.setattr(attachment_service, "settings", _make_settings())
    upload = _make_upload(size=10)
    monkeypatch.setattr(attachment_service, "scan_for_malware", AsyncMock())
    monkeypatch.setattr(
        attachment_service, "save_attachment", AsyncMock(return_value=meta)
    )

    try:
        result = await ChatAttachmentService().process_upload(
            upload, uuid.uuid4(), locale="en"
        )
    finally:
        await upload.close()

    assert result["file_type"] == expected_type
    assert type(result["file_type"]) is str


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("meta", "upload_filename", "expected"),
    [
        (
            {"url": "/static/chat_uploads/a.png", "filename": "stored.png", "size": 42},
            "orig.png",
            {
                "url": "/static/chat_uploads/a.png",
                "file_type": "file",
                "filename": "stored.png",
                "size": 42,
            },
        ),
        (
            {"url": "/static/chat_uploads/b.png", "filename": "stored.png", "size": 9},
            None,
            {
                "url": "/static/chat_uploads/b.png",
                "file_type": "file",
                "filename": "stored.png",
                "size": 9,
            },
        ),
        (
            {"url": None, "filename": None, "size": "256"},
            "orig.png",
            {"url": "", "file_type": "file", "filename": "orig.png", "size": 256},
        ),
        (
            {"url": "", "filename": "", "size": ""},
            "orig.png",
            {"url": "", "file_type": "file", "filename": "orig.png", "size": 0},
        ),
        (
            {"size": 0},
            "",
            {"url": "", "file_type": "file", "filename": "attachment", "size": 0},
        ),
        (
            {"size": None},
            None,
            {"url": "", "file_type": "file", "filename": "attachment", "size": 0},
        ),
        (
            {},
            None,
            {"url": "", "file_type": "file", "filename": "attachment", "size": 0},
        ),
    ],
)
async def test_process_upload_applies_url_filename_and_size_fallbacks(
    monkeypatch: pytest.MonkeyPatch,
    meta: dict[str, object],
    upload_filename: str | None,
    expected: dict[str, str | int],
) -> None:
    monkeypatch.setattr(attachment_service, "settings", _make_settings())
    upload = _make_upload(filename=upload_filename, size=1)
    monkeypatch.setattr(attachment_service, "scan_for_malware", AsyncMock())
    monkeypatch.setattr(
        attachment_service, "save_attachment", AsyncMock(return_value=meta)
    )

    try:
        result = await ChatAttachmentService().process_upload(
            upload, uuid.uuid4(), locale=None
        )
    finally:
        await upload.close()

    assert result == expected
    assert type(result["url"]) is str
    assert type(result["filename"]) is str
    assert type(result["size"]) is int


# ---------------------------------------------------------------------------
# Managed URL policy via durable cleanup_files and copy_for_forward
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("url", "expected_key"),
    [
        ("https://objects.example.test/prefix/chat/a.png", "chat/a.png"),
        ("s3://attachments/chat/b.png", "chat/b.png"),
    ],
)
async def test_durable_cleanup_accepts_managed_s3_urls(
    monkeypatch: pytest.MonkeyPatch, url: str, expected_key: str
) -> None:
    client = _FakeS3Client({expected_key: b"data"})
    backend = S3Storage(
        bucket="attachments",
        base_url="https://objects.example.test/prefix",
        client=client,
    )
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )

    await ChatAttachmentService().cleanup_files([url], durable=True)

    assert client.deleted == [("attachments", expected_key)]
    assert client.heads == [("attachments", expected_key)]
    assert expected_key not in client.objects


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url",
    [
        "https://other.example.test/prefix/chat/c.png",
        "https://objects.example.test/chat/c.png",
        "https://objects.example.test/prefix/chat/c.png?sig=1",
        "https://objects.example.test/prefix/chat/c.png#part",
        "https://objects.example.test/prefix/chat//c.png",
        "https://objects.example.test/prefix/chat/../c.png",
        "s3://other-bucket/chat/c.png",
        " https://objects.example.test/prefix/chat/c.png",
    ],
)
async def test_durable_cleanup_rejects_unmanaged_s3_urls(
    monkeypatch: pytest.MonkeyPatch, url: str
) -> None:
    client = _FakeS3Client({"chat/c.png": b"keep"})
    backend = S3Storage(
        bucket="attachments",
        base_url="https://objects.example.test/prefix",
        client=client,
    )
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )

    with pytest.raises(AttachmentCleanupError) as exc_info:
        await ChatAttachmentService().cleanup_files([url], durable=True)

    assert str(exc_info.value) == "Attachment cleanup failed"
    assert client.deleted == []
    assert client.heads == []
    assert client.objects["chat/c.png"] == b"keep"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("relative", "url"),
    [
        ("chat/public.png", "/static/chat/public.png"),
        (
            "chat/canonical.png",
            "https://files.example.test/static/chat/canonical.png",
        ),
        ("chat/with space.png", "/static/chat/with space.png"),
    ],
)
async def test_durable_cleanup_accepts_managed_static_url_forms(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, relative: str, url: str
) -> None:
    stored = _write_file(tmp_path, relative, b"remove")
    backend = StaticFSStorage(
        tmp_path, base_url="/static", static_origin="https://files.example.test"
    )
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )

    await ChatAttachmentService().cleanup_files([url], durable=True)

    assert not stored.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url",
    [
        "/static",
        "   ",
        "https://other.example.test/static/chat/keep.png",
        "http://localhost:8000/static/chat/keep.png",
        "/static/../outside.txt",
        "/static//chat/keep.png",
        "https://files.example.test/static//chat/keep.png",
        "/static//chat/with space.png",
        "https://files.example.test/static/chat/with space.png",
        "chat/keep.png",
        "https://files.example.test/static/chat/keep.png ",
    ],
)
async def test_durable_cleanup_rejects_unmanaged_static_url_forms(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, url: str
) -> None:
    keep = _write_file(tmp_path, "chat/keep.png", b"keep")
    spaced = _write_file(tmp_path, "chat/with space.png", b"keep-space")
    backend = StaticFSStorage(
        tmp_path, base_url="/static", static_origin="https://files.example.test"
    )
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )

    with pytest.raises(AttachmentCleanupError) as exc_info:
        await ChatAttachmentService().cleanup_files([url], durable=True)

    assert str(exc_info.value) == "Attachment cleanup failed"
    assert keep.read_bytes() == b"keep"
    assert spaced.read_bytes() == b"keep-space"


@pytest.mark.asyncio
async def test_durable_cleanup_static_storage_without_base_prefix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root_file = _write_file(tmp_path, "chat/root.txt", b"one")
    canon_file = _write_file(tmp_path, "chat/canon.txt", b"two")
    bad_file = _write_file(tmp_path, "chat/bad.txt", b"keep")
    backend = StaticFSStorage(
        tmp_path, base_url="", static_origin="https://files.example.test"
    )
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    service = ChatAttachmentService()

    await service.cleanup_files(
        ["/chat/root.txt", "https://files.example.test/chat/canon.txt"],
        durable=True,
    )
    assert not root_file.exists()
    assert not canon_file.exists()

    with pytest.raises(AttachmentCleanupError) as exc_info:
        await service.cleanup_files(["//chat/bad.txt"], durable=True)

    assert str(exc_info.value) == "Attachment cleanup failed"
    assert bad_file.read_bytes() == b"keep"


@pytest.mark.asyncio
async def test_custom_storage_backend_urls_are_accepted_for_cleanup_and_forward(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = _CustomStorageBackend(data=b"hello")
    chat_id = uuid.uuid4()
    monkeypatch.setattr(attachment_service, "settings", _make_settings())
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    monkeypatch.setattr(attachment_service, "scan_for_malware", AsyncMock())
    monkeypatch.setattr(
        attachment_service,
        "save_attachment",
        AsyncMock(
            return_value={
                "url": "custom://store/copied",
                "detected_type": "text/plain",
                "filename": "note.txt",
                "size": 5,
            }
        ),
    )
    service = ChatAttachmentService()

    await service.cleanup_files(["custom://store/item"], durable=True)
    copied = await service.copy_for_forward(
        _make_attachment(url="custom://store/item", size=5, filename="note.txt"),
        chat_id,
        locale="en",
    )

    assert backend.deleted == ["custom://store/item"]
    assert backend.checked == ["custom://store/item"]
    assert backend.read_calls == [("custom://store/item", 2048)]
    assert copied == {
        "url": "custom://store/copied",
        "file_type": "file",
        "filename": "note.txt",
        "size": 5,
    }


# ---------------------------------------------------------------------------
# cleanup_files
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("durable", [False, True])
@pytest.mark.parametrize("urls", [[], ["", ""]])
async def test_cleanup_files_empty_inputs_do_not_touch_storage(
    monkeypatch: pytest.MonkeyPatch, durable: bool, urls: list[str]
) -> None:
    delete = AsyncMock()
    get_backend = MagicMock()
    monkeypatch.setattr(attachment_service, "delete_static_file", delete)
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", get_backend
    )

    await ChatAttachmentService().cleanup_files(urls, durable=durable)

    delete.assert_not_awaited()
    get_backend.assert_not_called()


@pytest.mark.asyncio
async def test_cleanup_files_filters_empty_urls_in_durable_mode(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = _write_file(tmp_path, "chat/a.png", b"a")
    second = _write_file(tmp_path, "chat/b.png", b"b")
    backend = StaticFSStorage(tmp_path, base_url="/static")
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )

    await ChatAttachmentService().cleanup_files(
        ["", "/static/chat/a.png", "", "/static/chat/b.png"], durable=True
    )

    assert not first.exists()
    assert not second.exists()


@pytest.mark.asyncio
async def test_cleanup_files_defaults_to_best_effort_across_batches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    urls = [f"/static/chat/{index}" for index in range(10)]
    seen: list[str] = []
    get_backend = MagicMock()

    async def fake_delete(url: str) -> None:
        seen.append(url)
        if url == urls[0]:
            raise OSError("disk error")

    monkeypatch.setattr(attachment_service, "delete_static_file", fake_delete)
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", get_backend
    )

    await ChatAttachmentService().cleanup_files(urls)

    assert seen == urls
    get_backend.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("durable", [False, True])
async def test_cleanup_files_processes_at_most_eight_urls_per_batch(
    monkeypatch: pytest.MonkeyPatch, durable: bool
) -> None:
    urls = [f"custom://store/{index}" for index in range(17)]
    in_flight = 0
    peak_in_flight = 0
    events: list[tuple[str, str]] = []
    checked: list[str] = []

    async def tracked_delete(url: str) -> None:
        nonlocal in_flight, peak_in_flight
        events.append(("start", url))
        in_flight += 1
        peak_in_flight = max(peak_in_flight, in_flight)
        await _YieldOnce()
        in_flight -= 1
        events.append(("end", url))

    class _TrackingBackend(_CustomStorageBackend):
        async def delete_file(self, file_url: str) -> None:
            await tracked_delete(file_url)

        async def exists(self, file_url_or_path: str) -> bool:
            checked.append(file_url_or_path)
            return False

    monkeypatch.setattr(attachment_service, "delete_static_file", tracked_delete)
    monkeypatch.setattr(
        attachment_service.file_utils,
        "_get_storage_backend",
        lambda: _TrackingBackend(),
    )

    await ChatAttachmentService().cleanup_files(urls, durable=durable)

    assert peak_in_flight == 8
    ended = [url for kind, url in events if kind == "end"]
    assert ended == urls
    first_batch_end = max(
        idx
        for idx, (kind, url) in enumerate(events)
        if kind == "end" and url in urls[:8]
    )
    second_batch_start = min(
        idx
        for idx, (kind, url) in enumerate(events)
        if kind == "start" and url in urls[8:16]
    )
    second_batch_end = max(
        idx
        for idx, (kind, url) in enumerate(events)
        if kind == "end" and url in urls[8:16]
    )
    third_batch_start = min(
        idx
        for idx, (kind, url) in enumerate(events)
        if kind == "start" and url == urls[16]
    )
    assert first_batch_end < second_batch_start
    assert second_batch_end < third_batch_start
    if durable:
        assert checked == urls
    else:
        assert checked == []


@pytest.mark.asyncio
async def test_durable_cleanup_deletes_valid_sibling_when_one_url_is_unmanaged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    valid = _write_file(tmp_path, "chat/ok.png", b"remove")
    backend = StaticFSStorage(tmp_path, base_url="/static")
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )

    with pytest.raises(AttachmentCleanupError) as exc_info:
        await ChatAttachmentService().cleanup_files(
            ["https://other.example.test/static/bad.png", "/static/chat/ok.png"],
            durable=True,
        )

    assert str(exc_info.value) == "Attachment cleanup failed"
    assert exc_info.value.__cause__ is None
    assert exc_info.value.__suppress_context__ is True
    assert not valid.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("delete_errors", "exists_results", "should_raise"),
    [
        (
            {"custom://store/a": OSError("delete-secret")},
            {"custom://store/a": False},
            False,
        ),
        (
            {"custom://store/a": RuntimeError("delete-secret")},
            {"custom://store/a": True},
            True,
        ),
        (
            {},
            {"custom://store/a": True},
            True,
        ),
        (
            {},
            {"custom://store/a": OSError("probe-secret")},
            True,
        ),
        (
            {"custom://store/a": OSError("delete-secret")},
            {"custom://store/a": OSError("probe-secret")},
            True,
        ),
    ],
)
async def test_durable_cleanup_decides_success_by_verified_absence(
    monkeypatch: pytest.MonkeyPatch,
    delete_errors: dict[str, BaseException],
    exists_results: dict[str, bool | BaseException],
    should_raise: bool,
) -> None:
    backend = _CustomStorageBackend(
        delete_errors=delete_errors,
        exists_results=exists_results,
    )
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    urls = ["custom://store/a", "custom://store/b"]

    if should_raise:
        with pytest.raises(AttachmentCleanupError) as exc_info:
            await ChatAttachmentService().cleanup_files(urls, durable=True)
        assert str(exc_info.value) == "Attachment cleanup failed"
        assert "delete-secret" not in str(exc_info.value)
        assert "probe-secret" not in str(exc_info.value)
        assert exc_info.value.__cause__ is None
        assert exc_info.value.__suppress_context__ is True
    else:
        await ChatAttachmentService().cleanup_files(urls, durable=True)

    assert backend.deleted == urls
    assert backend.checked == urls


@pytest.mark.asyncio
async def test_durable_cleanup_reports_failure_from_second_batch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    urls = [f"custom://store/{index}" for index in range(10)]
    backend = _CustomStorageBackend(exists_results={urls[9]: True})
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )

    with pytest.raises(AttachmentCleanupError) as exc_info:
        await ChatAttachmentService().cleanup_files(urls, durable=True)

    assert str(exc_info.value) == "Attachment cleanup failed"
    assert backend.deleted == urls


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["delete", "exists"])
async def test_durable_cleanup_propagates_cancellation_over_other_failures(
    monkeypatch: pytest.MonkeyPatch, stage: str
) -> None:
    cancellation = asyncio.CancelledError("stop now")
    delete_errors = {"custom://store/b": cancellation} if stage == "delete" else {}
    exists_results: dict[str, bool | BaseException] = {"custom://store/a": True}
    if stage == "exists":
        exists_results["custom://store/b"] = cancellation
    backend = _CustomStorageBackend(
        delete_errors=delete_errors, exists_results=exists_results
    )
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )

    with pytest.raises(asyncio.CancelledError) as exc_info:
        await ChatAttachmentService().cleanup_files(
            ["custom://store/a", "custom://store/b"], durable=True
        )

    assert isinstance(exc_info.value, asyncio.CancelledError)
    assert backend.deleted == ["custom://store/a", "custom://store/b"]
    if stage == "delete":
        assert backend.checked == ["custom://store/a"]
    else:
        assert backend.checked == ["custom://store/a", "custom://store/b"]


# ---------------------------------------------------------------------------
# copy_for_forward
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("size", [-1, 65])
@pytest.mark.parametrize(
    ("locale", "expected_detail"),
    [
        ("en", "Uploaded file exceeds the allowed size"),
        ("ru", "Размер файла превышает допустимый предел"),
        (None, "Uploaded file exceeds the allowed size"),
        ("", "Uploaded file exceeds the allowed size"),
    ],
)
async def test_copy_for_forward_rejects_invalid_size_before_storage_access(
    monkeypatch: pytest.MonkeyPatch,
    size: int,
    locale: str | None,
    expected_detail: str,
) -> None:
    monkeypatch.setattr(attachment_service, "settings", _make_settings(max_size=64))
    get_backend = MagicMock()
    scan = AsyncMock()
    save = AsyncMock()
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", get_backend
    )
    monkeypatch.setattr(attachment_service, "scan_for_malware", scan)
    monkeypatch.setattr(attachment_service, "save_attachment", save)

    with pytest.raises(HTTPException) as exc_info:
        await ChatAttachmentService().copy_for_forward(
            _make_attachment(size=size), uuid.uuid4(), locale=locale
        )

    assert exc_info.value.status_code == 413
    assert exc_info.value.detail == expected_detail
    get_backend.assert_not_called()
    scan.assert_not_awaited()
    save.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url",
    [
        "https://other.example.test/static/chat/a.png",
        "/static//chat/a b.png",
    ],
)
async def test_copy_for_forward_rejects_unmanaged_static_url(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, url: str
) -> None:
    backend = StaticFSStorage(tmp_path, base_url="/static")
    read_spy = AsyncMock()
    scan = AsyncMock()
    save = AsyncMock()
    monkeypatch.setattr(attachment_service, "settings", _make_settings(max_size=64))
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    monkeypatch.setattr(backend, "read_file", read_spy)
    monkeypatch.setattr(attachment_service, "scan_for_malware", scan)
    monkeypatch.setattr(attachment_service, "save_attachment", save)

    with pytest.raises(AttachmentCopyError) as exc_info:
        await ChatAttachmentService().copy_for_forward(
            _make_attachment(url=url, size=3), uuid.uuid4(), locale="en"
        )

    assert str(exc_info.value) == "Attachment copy failed"
    read_spy.assert_not_awaited()
    scan.assert_not_awaited()
    save.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url",
    [
        "https://other.example.test/chat/a.png",
        "https://objects.example.test/chat/a.png?v=1",
    ],
)
async def test_copy_for_forward_rejects_unmanaged_s3_url(
    monkeypatch: pytest.MonkeyPatch, url: str
) -> None:
    client = _FakeS3Client({"chat/a.png": b"abc"})
    backend = S3Storage(
        bucket="attachments",
        base_url="https://objects.example.test",
        client=client,
    )
    scan = AsyncMock()
    save = AsyncMock()
    monkeypatch.setattr(attachment_service, "settings", _make_settings(max_size=64))
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    monkeypatch.setattr(attachment_service, "scan_for_malware", scan)
    monkeypatch.setattr(attachment_service, "save_attachment", save)

    with pytest.raises(AttachmentCopyError) as exc_info:
        await ChatAttachmentService().copy_for_forward(
            _make_attachment(url=url, size=3), uuid.uuid4(), locale="en"
        )

    assert str(exc_info.value) == "Attachment copy failed"
    assert client.gets == []
    scan.assert_not_awaited()
    save.assert_not_awaited()


@pytest.mark.asyncio
async def test_copy_for_forward_hides_storage_read_error_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = _CustomStorageBackend(read_error=OSError("provider-secret-path"))
    scan = AsyncMock()
    save = AsyncMock()
    monkeypatch.setattr(attachment_service, "settings", _make_settings(max_size=64))
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    monkeypatch.setattr(attachment_service, "scan_for_malware", scan)
    monkeypatch.setattr(attachment_service, "save_attachment", save)

    with pytest.raises(AttachmentCopyError) as exc_info:
        await ChatAttachmentService().copy_for_forward(
            _make_attachment(url="custom://store/src", size=5),
            uuid.uuid4(),
            locale="en",
        )

    assert str(exc_info.value) == "Attachment copy failed"
    assert "provider-secret-path" not in str(exc_info.value)
    assert exc_info.value.__cause__ is None
    assert exc_info.value.__suppress_context__ is True
    assert backend.read_calls == [("custom://store/src", 64)]
    scan.assert_not_awaited()
    save.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("declared_size", "stored_bytes"),
    [(5, b"1234"), (5, b"123456"), (0, b"1")],
)
async def test_copy_for_forward_rejects_mismatched_stored_length(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    declared_size: int,
    stored_bytes: bytes,
) -> None:
    _write_file(tmp_path, "chat/source.png", stored_bytes)
    backend = StaticFSStorage(tmp_path, base_url="/static")
    scan = AsyncMock()
    save = AsyncMock()
    monkeypatch.setattr(attachment_service, "settings", _make_settings(max_size=64))
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    monkeypatch.setattr(attachment_service, "scan_for_malware", scan)
    monkeypatch.setattr(attachment_service, "save_attachment", save)

    with pytest.raises(AttachmentCopyError) as exc_info:
        await ChatAttachmentService().copy_for_forward(
            _make_attachment(size=declared_size), uuid.uuid4(), locale="en"
        )

    assert str(exc_info.value) == "Attachment copy failed"
    scan.assert_not_awaited()
    save.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("size", "locale"),
    [(0, "en"), (5, "ru"), (64, None)],
)
async def test_copy_for_forward_reads_bounded_bytes_and_forwards_context(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    size: int,
    locale: str | None,
) -> None:
    payload = b"x" * size
    _write_file(tmp_path, "chat/source.mp4", payload)
    backend = StaticFSStorage(tmp_path, base_url="/static")
    real_read = backend.read_file
    read_calls: list[tuple[str, int | None]] = []
    scan_calls: list[tuple[UploadFile, str | None, int | None]] = []
    save_calls: list[tuple[tuple[object, ...], dict[str, object]]] = []
    read_payloads: list[bytes] = []

    async def spy_read(url: str, *, max_bytes: int | None = None) -> bytes:
        read_calls.append((url, max_bytes))
        return await real_read(url, max_bytes=max_bytes)

    async def fake_scan(
        upload: UploadFile,
        *,
        locale: str | None = None,
        size_bytes: int | None = None,
    ) -> None:
        scan_calls.append((upload, locale, size_bytes))

    async def fake_save(
        upload: UploadFile,
        subdir: str,
        prefix: str,
        **kwargs: object,
    ) -> dict[str, object]:
        read_payloads.append(await upload.read())
        await upload.seek(0)
        save_calls.append(((upload, subdir, prefix), kwargs))
        return {
            "url": "/static/chat_uploads/copied.mp4",
            "detected_type": "video/mp4",
            "filename": "copied.mp4",
            "size": size,
        }

    monkeypatch.setattr(attachment_service, "settings", _make_settings(max_size=64))
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    monkeypatch.setattr(backend, "read_file", spy_read)
    monkeypatch.setattr(attachment_service, "scan_for_malware", fake_scan)
    monkeypatch.setattr(attachment_service, "save_attachment", fake_save)

    chat_id = uuid.uuid4()
    attachment = _make_attachment(
        url="/static/chat/source.mp4",
        size=size,
        filename="clip.mp4",
        file_type="video",
    )

    result = await ChatAttachmentService().copy_for_forward(
        attachment, chat_id, locale=locale
    )

    assert read_calls == [("/static/chat/source.mp4", 64)]
    assert len(scan_calls) == 1
    uploaded, seen_locale, seen_size = scan_calls[0]
    assert isinstance(uploaded, UploadFile)
    assert isinstance(uploaded.headers, Headers)
    assert uploaded.filename == "clip.mp4"
    assert uploaded.size == size
    assert uploaded.file.closed is True
    assert seen_locale == locale
    assert seen_size == size
    assert read_payloads == [payload]
    assert save_calls == [
        (
            (uploaded, "chat_uploads", f"chat_{chat_id}"),
            {
                "locale": locale,
                "allowed_mime_types": {"image/png", "video/mp4"},
                "allowed_extensions": {"png", "mp4"},
                "max_size_bytes": 64,
                "return_meta": True,
                "sanitize_image_metadata": True,
                "canonical_static_url": True,
            },
        )
    ]
    assert result == {
        "url": "/static/chat_uploads/copied.mp4",
        "file_type": "video",
        "filename": "copied.mp4",
        "size": size,
    }


@pytest.mark.asyncio
async def test_copy_for_forward_reads_s3_object_and_returns_metadata(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    payload = b"hello"
    client = _FakeS3Client({"chat/source.png": payload})
    backend = S3Storage(
        bucket="attachments",
        base_url="https://objects.example.test",
        client=client,
    )
    chat_id = uuid.uuid4()
    uploaded_files: list[UploadFile] = []
    seen_payloads: list[bytes] = []

    async def fake_save(
        upload: UploadFile,
        subdir: str,
        prefix: str,
        **kwargs: object,
    ) -> dict[str, object]:
        uploaded_files.append(upload)
        seen_payloads.append(await upload.read())
        assert subdir == "chat_uploads"
        assert prefix == f"chat_{chat_id}"
        assert kwargs["locale"] == "ru"
        return {
            "url": "https://objects.example.test/chat_uploads/copied.png",
            "detected_type": "image/png",
            "filename": "copied.png",
            "size": 5,
        }

    monkeypatch.setattr(attachment_service, "settings", _make_settings(max_size=64))
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    monkeypatch.setattr(attachment_service, "scan_for_malware", AsyncMock())
    monkeypatch.setattr(attachment_service, "save_attachment", fake_save)

    result = await ChatAttachmentService().copy_for_forward(
        _make_attachment(
            url="https://objects.example.test/chat/source.png",
            size=5,
            filename="photo.png",
        ),
        chat_id,
        locale="ru",
    )

    assert client.gets == [("attachments", "chat/source.png")]
    assert seen_payloads == [payload]
    assert len(uploaded_files) == 1
    assert uploaded_files[0].file.closed is True
    assert result == {
        "url": "https://objects.example.test/chat_uploads/copied.png",
        "file_type": "image",
        "filename": "copied.png",
        "size": 5,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_kind", ["error", "cancellation"])
async def test_copy_for_forward_closes_upload_when_processing_fails(
    monkeypatch: pytest.MonkeyPatch, failure_kind: str
) -> None:
    backend = _CustomStorageBackend(data=b"hello")
    uploaded_files: list[UploadFile] = []
    failure: BaseException = (
        asyncio.CancelledError("aborted")
        if failure_kind == "cancellation"
        else RuntimeError("storage write failed")
    )

    async def failing_scan(
        upload: UploadFile,
        *,
        locale: str | None = None,
        size_bytes: int | None = None,
    ) -> None:
        uploaded_files.append(upload)
        if failure_kind == "cancellation":
            raise failure

    async def failing_save(
        upload: UploadFile,
        subdir: str,
        prefix: str,
        **kwargs: object,
    ) -> dict[str, object]:
        raise failure

    monkeypatch.setattr(attachment_service, "settings", _make_settings(max_size=64))
    monkeypatch.setattr(
        attachment_service.file_utils, "_get_storage_backend", lambda: backend
    )
    monkeypatch.setattr(attachment_service, "scan_for_malware", failing_scan)
    monkeypatch.setattr(attachment_service, "save_attachment", failing_save)

    with pytest.raises(type(failure)) as exc_info:
        await ChatAttachmentService().copy_for_forward(
            _make_attachment(url="custom://store/src", size=5),
            uuid.uuid4(),
            locale="en",
        )

    assert exc_info.value is failure
    assert len(uploaded_files) == 1
    assert uploaded_files[0].file.closed is True
