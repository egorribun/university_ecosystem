"""Behavioural tests for MIME detection, quarantine keys, and attachment storage."""

from __future__ import annotations

import io
import re
from collections.abc import Awaitable, Callable
from pathlib import Path

import pytest
from fastapi import HTTPException, UploadFile
from starlette.datastructures import Headers

import app.utils.files as files_module
from app.services.storage import S3Storage, StaticFSStorage
from tests.helpers.log_events import captured_log_events


class _RecordingDetector:
    def __init__(self) -> None:
        self.received: list[object] = []

    def from_buffer(self, data: object) -> str | None:
        self.received.append(data)
        if data == b"plain-payload":
            return "text/plain; charset=utf-8"
        if data == b"custom-body":
            return "application/x-custom"
        return None


class _RaisingDetector:
    def __init__(self, error: Exception) -> None:
        self._error = error

    def from_buffer(self, data: object) -> str | None:
        del data
        raise self._error


class _LegacyMagicModule:
    def from_buffer(self, data: object, *, mime: bool | None = False) -> str:
        if data == b"raw-bytes" and mime is True:
            return "image/png; charset=binary"
        return "PNG image data"


class _QuarantineServiceStub:
    def __init__(
        self, backend: object, records: list[tuple[object, str, bytes]]
    ) -> None:
        self.backend = backend
        self._records = records

    async def store(self, key: str, data: bytes) -> str:
        self._records.append((self.backend, key, data))
        return f"/static/{key}"


class _StubS3Client:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []

    async def put_object(self, **kwargs: object) -> dict[str, object]:
        self.calls.append(kwargs)
        return {}


def _use_storage_backend(monkeypatch: pytest.MonkeyPatch, backend: object) -> None:
    monkeypatch.setattr(files_module, "storage_backend", backend)
    monkeypatch.setattr(files_module, "_default_storage_backend", object())


async def _clean_scan(
    payload: bytes,
    *,
    locale: str | None = None,
    size_bytes: int | None = None,
    quarantine_payload: bytes | None = None,
    quarantine_handler: Callable[[bytes, str | None], Awaitable[None]] | None = None,
) -> None:
    del payload, locale, size_bytes, quarantine_payload, quarantine_handler


def test_detect_mime_type_passes_payload_bytes_to_detector(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    detector = _RecordingDetector()
    monkeypatch.setattr(files_module, "_magic_mime_detector", detector)
    monkeypatch.setattr(files_module, "_magic_module", None)

    assert files_module.detect_mime_type(b"") is None
    assert files_module.detect_mime_type(b"plain-payload") == "text/plain"
    assert files_module.detect_mime_type(b"other-payload") is None
    assert detector.received == [b"plain-payload", b"other-payload"]


def test_detect_mime_type_falls_back_silently_when_legacy_module_absent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        files_module,
        "_magic_mime_detector",
        _RaisingDetector(AttributeError("legacy api")),
    )
    monkeypatch.setattr(files_module, "_magic_module", None)

    with captured_log_events(files_module, "logger") as events:
        pdf_type = files_module.detect_mime_type(b"%PDF-1.7 sample")
        unknown_type = files_module.detect_mime_type(b"unrecognized")

    assert pdf_type == "application/pdf"
    assert unknown_type is None
    assert events == []


def test_detect_mime_type_requests_mime_output_from_legacy_module(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        files_module,
        "_magic_mime_detector",
        _RaisingDetector(AttributeError("legacy api")),
    )
    monkeypatch.setattr(files_module, "_magic_module", _LegacyMagicModule())

    with captured_log_events(files_module, "logger") as events:
        detected = files_module.detect_mime_type(b"raw-bytes")

    assert detected == "image/png"
    assert events == []


@pytest.mark.asyncio
@pytest.mark.parametrize("allowed_extensions", [{"custom"}, set()])
async def test_save_attachment_preserves_mime_extension_without_leading_dot(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    allowed_extensions: set[str],
) -> None:
    static_root = tmp_path / "static"
    storage = StaticFSStorage(base_dir=static_root, base_url="/static")
    _use_storage_backend(monkeypatch, storage)
    monkeypatch.setattr(files_module, "_magic_mime_detector", _RecordingDetector())
    monkeypatch.setattr(files_module, "_magic_module", None)
    monkeypatch.setattr(
        files_module.mimetypes,
        "guess_all_extensions",
        lambda mime: ["custom"] if mime == "application/x-custom" else [],
    )
    monkeypatch.setattr(files_module, "scan_for_malware", _clean_scan)

    upload = UploadFile(
        filename="archive",
        file=io.BytesIO(b"custom-body"),
        headers=Headers({"content-type": "application/x-custom"}),
    )
    try:
        result = await files_module.save_attachment(
            upload,
            "documents",
            "doc",
            allowed_mime_types={"application/x-custom"},
            allowed_extensions=allowed_extensions,
            max_size_bytes=128,
            return_meta=True,
        )
    finally:
        await upload.close()

    assert isinstance(result, dict)
    url = result["url"]
    assert isinstance(url, str)
    assert re.fullmatch(r"/static/documents/doc_[0-9a-f]{32}\.custom", url)
    assert result["content_type"] == "application/x-custom"
    assert result["detected_type"] == "application/x-custom"
    assert result["size"] == 11
    assert result["filename"] == "archive"
    saved_file = static_root / url.removeprefix("/static/")
    assert saved_file.read_bytes() == b"custom-body"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("signature", "expected_reason"), [(None, "unknown"), ("", "unknown")]
)
async def test_save_attachment_quarantines_missing_scanner_signature(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    signature: str | None,
    expected_reason: str,
) -> None:
    static_root = tmp_path / "static"
    storage = StaticFSStorage(base_dir=static_root, base_url="/static")
    records: list[tuple[object, str, bytes]] = []
    _use_storage_backend(monkeypatch, storage)
    monkeypatch.setattr(files_module, "_magic_mime_detector", None)
    monkeypatch.setattr(files_module, "_magic_module", None)
    monkeypatch.setattr(
        files_module,
        "QuarantineService",
        lambda backend: _QuarantineServiceStub(backend, records),
    )

    async def infected_scan(
        payload: bytes,
        *,
        locale: str | None = None,
        size_bytes: int | None = None,
        quarantine_payload: bytes | None = None,
        quarantine_handler: Callable[[bytes, str | None], Awaitable[None]]
        | None = None,
    ) -> None:
        del locale, size_bytes
        assert quarantine_handler is not None
        assert quarantine_payload is not None
        assert quarantine_payload == payload
        await quarantine_handler(quarantine_payload, signature)
        raise HTTPException(
            status_code=400, detail="The file contains malicious content"
        )

    monkeypatch.setattr(files_module, "scan_for_malware", infected_scan)
    upload = UploadFile(
        filename="report.pdf",
        file=io.BytesIO(b"%PDF-1.7 body"),
        headers=Headers({"content-type": "application/pdf"}),
    )
    try:
        with pytest.raises(HTTPException) as exc_info:
            await files_module.save_attachment(
                upload,
                "documents",
                "doc",
                allowed_mime_types={"application/pdf"},
                allowed_extensions={"pdf"},
                max_size_bytes=128,
            )
    finally:
        await upload.close()

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "The file contains malicious content"
    assert len(records) == 1
    backend_used, key, stored_bytes = records[0]
    assert backend_used is storage
    assert stored_bytes == b"%PDF-1.7 body"
    assert re.fullmatch(
        rf"quarantine/documents/doc_signature-{expected_reason}_[0-9a-f]{{32}}\.bin",
        key,
    )
    assert not static_root.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("subdir", ["", " / "])
async def test_save_attachment_stores_at_bucket_root_when_subdir_is_empty(
    monkeypatch: pytest.MonkeyPatch,
    subdir: str,
) -> None:
    s3_client = _StubS3Client()
    storage = S3Storage(
        bucket="test-bucket",
        base_url="https://files.example/assets",
        client=s3_client,
    )
    _use_storage_backend(monkeypatch, storage)
    monkeypatch.setattr(files_module, "_magic_mime_detector", None)
    monkeypatch.setattr(files_module, "_magic_module", None)
    monkeypatch.setattr(files_module, "scan_for_malware", _clean_scan)

    upload = UploadFile(
        filename="report.pdf",
        file=io.BytesIO(b"%PDF-1.7 body"),
        headers=Headers({"content-type": "application/pdf"}),
    )
    try:
        url = await files_module.save_attachment(
            upload,
            subdir,
            "doc",
            allowed_mime_types={"application/pdf"},
            allowed_extensions={"pdf"},
            max_size_bytes=128,
        )
    finally:
        await upload.close()

    assert isinstance(url, str)
    assert re.fullmatch(r"https://files\.example/assets/doc_[0-9a-f]{32}\.pdf", url)
    assert len(s3_client.calls) == 1
    call = s3_client.calls[0]
    assert call["Bucket"] == "test-bucket"
    key = call["Key"]
    assert isinstance(key, str)
    assert re.fullmatch(r"doc_[0-9a-f]{32}\.pdf", key)
    assert call["Body"] == b"%PDF-1.7 body"
    assert call["ContentType"] == "application/pdf"
    assert call["CacheControl"] == "public, max-age=31536000, immutable"


@pytest.mark.asyncio
async def test_save_attachment_canonical_url_and_missing_filename_metadata(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    static_root = tmp_path / "static"
    storage = StaticFSStorage(
        base_dir=static_root,
        base_url="/static",
        static_origin="https://files.example",
    )
    _use_storage_backend(monkeypatch, storage)
    monkeypatch.setattr(files_module, "_magic_mime_detector", None)
    monkeypatch.setattr(files_module, "_magic_module", None)
    monkeypatch.setattr(files_module, "scan_for_malware", _clean_scan)

    upload = UploadFile(
        filename=None,
        file=io.BytesIO(b"%PDF-1.7 chat"),
        headers=Headers({"content-type": "application/pdf"}),
    )
    try:
        result = await files_module.save_attachment(
            upload,
            "chat_uploads",
            "msg",
            allowed_mime_types={"application/pdf"},
            allowed_extensions={"pdf"},
            max_size_bytes=128,
            return_meta=True,
            canonical_static_url=True,
        )
    finally:
        await upload.close()

    assert isinstance(result, dict)
    url = result["url"]
    filename = result["filename"]
    assert isinstance(url, str)
    assert isinstance(filename, str)
    assert re.fullmatch(r"msg_[0-9a-f]{32}\.pdf", filename)
    assert url == f"https://files.example/static/chat_uploads/{filename}"
    assert result["size"] == 13
    assert result["content_type"] == "application/pdf"
    assert result["detected_type"] == "application/pdf"
    saved_file = static_root / "chat_uploads" / filename
    assert saved_file.read_bytes() == b"%PDF-1.7 chat"
