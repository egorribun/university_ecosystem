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
from app.services.quarantine import QuarantineStoreUnavailable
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


class _RaisingMagicModule:
    def __init__(self, error: Exception) -> None:
        self._error = error

    def from_buffer(self, data: object, *, mime: bool | None = False) -> str:
        del data, mime
        raise self._error


class _QuarantineServiceStub:
    def __init__(
        self,
        backend: object,
        records: list[tuple[object, str, bytes]],
        error: Exception | None = None,
    ) -> None:
        self.backend = backend
        self._records = records
        self._error = error

    async def store(self, key: str, data: bytes) -> str:
        self._records.append((self.backend, key, data))
        if self._error is not None:
            raise self._error
        return f"/static/{key}"


class _StubS3Client:
    def __init__(self) -> None:
        self.calls: list[dict[str, object]] = []

    async def put_object(self, **kwargs: object) -> dict[str, object]:
        self.calls.append(kwargs)
        return {}


class _CheckingStaticFSStorage(StaticFSStorage):
    def __init__(
        self,
        base_dir: Path,
        base_url: str,
        subdir_to_check: str,
        observed: list[bool],
    ) -> None:
        super().__init__(base_dir=base_dir, base_url=base_url)
        self._subdir_to_check = subdir_to_check
        self._observed = observed

    async def save_file(
        self,
        relative_path: str,
        data: bytes,
        *,
        content_type: str | None = None,
        cache_control: str | None = None,
    ) -> str:
        self._observed.append((self.base_dir / self._subdir_to_check).is_dir())
        return await super().save_file(
            relative_path,
            data,
            content_type=content_type,
            cache_control=cache_control,
        )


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


@pytest.mark.parametrize(
    ("detector", "legacy_module"),
    [
        (_RaisingDetector(RuntimeError("detector boom")), None),
        (
            _RaisingDetector(AttributeError("legacy api")),
            _RaisingMagicModule(ValueError("module boom")),
        ),
    ],
    ids=["detector-error", "legacy-module-error"],
)
def test_detect_mime_type_reports_detector_and_legacy_module_errors(
    monkeypatch: pytest.MonkeyPatch,
    detector: object,
    legacy_module: object,
) -> None:
    monkeypatch.setattr(files_module, "_magic_mime_detector", detector)
    monkeypatch.setattr(files_module, "_magic_module", legacy_module)

    with captured_log_events(files_module, "logger") as events:
        pdf_type = files_module.detect_mime_type(b"%PDF-1.7 sample")
        unknown_type = files_module.detect_mime_type(b"unrecognized")

    assert pdf_type == "application/pdf"
    assert unknown_type is None
    expected_event = {
        "event": "libmagic failed to detect MIME type",
        "log_level": "warning",
        "exc_info": True,
    }
    assert events == [expected_event, expected_event]


@pytest.mark.parametrize(
    ("raw_prefix", "expected"),
    [
        ("  Report---Final  ", "report-final"),
        ("...__X-A__...", "x-a"),
        ("X", "x"),
        ("   ___...---   ", "file"),
        ("Doc_2026.1!", "doc_2026.1"),
    ],
)
def test_normalize_filename_prefix_edge_inputs(raw_prefix: str, expected: str) -> None:
    assert files_module.normalize_filename_prefix(raw_prefix) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("subdir", "expected_prefix"),
    [
        ("", "quarantine/"),
        (" / ", "quarantine/"),
        ("/events/files/", "quarantine/events/files/"),
    ],
)
async def test_quarantine_payload_builds_expected_key_and_handles_store_failure(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    subdir: str,
    expected_prefix: str,
) -> None:
    storage = StaticFSStorage(base_dir=tmp_path / "static", base_url="/static")
    records: list[tuple[object, str, bytes]] = []
    _use_storage_backend(monkeypatch, storage)
    monkeypatch.setattr(
        files_module,
        "QuarantineService",
        lambda backend: _QuarantineServiceStub(backend, records),
    )

    await files_module._quarantine_payload(
        b"rejected",
        subdir=subdir,
        prefix="Doc",
        reason="blocked-mime",
        metadata={"declared_type": "text/plain"},
    )

    assert len(records) == 1
    backend_used, key, stored_bytes = records[0]
    assert backend_used is storage
    assert stored_bytes == b"rejected"
    assert re.fullmatch(
        rf"{re.escape(expected_prefix)}doc_blocked-mime_[0-9a-f]{{32}}\.bin",
        key,
    )

    monkeypatch.setattr(
        files_module,
        "QuarantineService",
        lambda backend: _QuarantineServiceStub(
            backend,
            records,
            error=QuarantineStoreUnavailable("internal backend detail"),
        ),
    )
    with captured_log_events(files_module, "logger") as events:
        await files_module._quarantine_payload(
            b"rejected",
            subdir=subdir,
            prefix="Doc",
            reason="blocked-mime",
            metadata={"declared_type": "text/plain"},
        )

    assert events == [
        {
            "event": "Failed to durably store rejected upload",
            "log_level": "warning",
            "error_type": "QuarantineStoreUnavailable",
            "metadata": {"declared_type": "text/plain"},
        }
    ]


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

    result = await files_module.save_attachment(
        upload,
        "documents",
        "doc",
        allowed_mime_types={"application/x-custom"},
        allowed_extensions=allowed_extensions,
        max_size_bytes=128,
        return_meta=True,
    )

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
    ("signature", "expected_reason"),
    [
        (None, "unknown"),
        ("", "unknown"),
        ("EICAR-Test-Signature", "eicar-test-signature"),
    ],
)
async def test_save_attachment_quarantines_missing_or_named_scanner_signature(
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
            status_code=422,
            detail="The file contains malicious content",
        )

    monkeypatch.setattr(files_module, "scan_for_malware", infected_scan)
    upload = UploadFile(
        filename="report.pdf",
        file=io.BytesIO(b"%PDF-1.7 body"),
        headers=Headers({"content-type": "application/pdf"}),
    )

    with pytest.raises(HTTPException) as exc_info:
        await files_module.save_attachment(
            upload,
            "documents",
            "doc",
            allowed_mime_types={"application/pdf"},
            allowed_extensions={"pdf"},
            max_size_bytes=128,
        )

    assert exc_info.value.status_code == 422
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
@pytest.mark.parametrize("subdir", ["", "   ", " / "])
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

    url = await files_module.save_attachment(
        upload,
        subdir,
        "doc",
        allowed_mime_types={"application/pdf"},
        allowed_extensions={"pdf"},
        max_size_bytes=128,
    )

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
async def test_save_attachment_creates_nested_local_subdir_before_writing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    static_root = tmp_path / "static"
    observed: list[bool] = []
    storage = _CheckingStaticFSStorage(
        base_dir=static_root,
        base_url="/static",
        subdir_to_check="events/handouts",
        observed=observed,
    )
    _use_storage_backend(monkeypatch, storage)
    monkeypatch.setattr(files_module, "_magic_mime_detector", None)
    monkeypatch.setattr(files_module, "_magic_module", None)
    monkeypatch.setattr(files_module, "scan_for_malware", _clean_scan)
    assert not (static_root / "events" / "handouts").exists()

    upload = UploadFile(
        filename="handout.pdf",
        file=io.BytesIO(b"%PDF-1.7 handout"),
        headers=Headers({"content-type": "application/pdf"}),
    )

    url = await files_module.save_attachment(
        upload,
        " /events/handouts/ ",
        "doc",
        allowed_mime_types={"application/pdf"},
        allowed_extensions={"pdf"},
        max_size_bytes=128,
    )

    assert observed == [True]
    assert isinstance(url, str)
    assert re.fullmatch(r"/static/events/handouts/doc_[0-9a-f]{32}\.pdf", url)
    saved_file = static_root / url.removeprefix("/static/")
    assert saved_file.read_bytes() == b"%PDF-1.7 handout"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    (
        "filename",
        "content_type",
        "payload",
        "allowed_exts",
        "expected_detail",
        "expected_reason",
    ),
    [
        (
            "image.png",
            None,
            b"\x89PNG\r\n\x1a\n",
            {"pdf"},
            "Неподдерживаемый тип файла",
            "blocked-mime",
        ),
        (
            "doc.pdf",
            "application/pdf",
            b"%PDF-1.7\n<script>alert(1)</script>",
            {"pdf"},
            "Неподдерживаемый тип файла",
            "polyglot-detected",
        ),
        (
            "note.exe",
            "application/pdf",
            b"%PDF-1.7 clean",
            {"txt"},
            "Неподдерживаемое расширение файла",
            "blocked-extension",
        ),
    ],
    ids=["blocked-mime", "polyglot-detected", "blocked-extension"],
)
async def test_save_attachment_rejects_and_quarantines_with_locale_detail(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    filename: str,
    content_type: str | None,
    payload: bytes,
    allowed_exts: set[str],
    expected_detail: str,
    expected_reason: str,
) -> None:
    static_root = tmp_path / "static"
    storage = StaticFSStorage(base_dir=static_root, base_url="/static")
    records: list[tuple[object, str, bytes]] = []
    _use_storage_backend(monkeypatch, storage)
    monkeypatch.setattr(files_module, "_magic_mime_detector", None)
    monkeypatch.setattr(files_module, "_magic_module", None)
    monkeypatch.setattr(files_module, "scan_for_malware", _clean_scan)
    monkeypatch.setattr(
        files_module,
        "QuarantineService",
        lambda backend: _QuarantineServiceStub(backend, records),
    )

    headers = Headers({"content-type": content_type} if content_type else {})
    upload = UploadFile(filename=filename, file=io.BytesIO(payload), headers=headers)

    with pytest.raises(HTTPException) as exc_info:
        await files_module.save_attachment(
            upload,
            "event_files",
            "doc",
            locale="ru",
            allowed_mime_types={"application/pdf"},
            allowed_extensions=allowed_exts,
            max_size_bytes=128,
        )

    assert exc_info.value.status_code == 415
    assert exc_info.value.detail == expected_detail
    assert len(records) == 1
    backend_used, key, stored_bytes = records[0]
    assert backend_used is storage
    assert stored_bytes == payload
    assert re.fullmatch(
        rf"quarantine/event_files/doc_{expected_reason}_[0-9a-f]{{32}}\.bin",
        key,
    )
    assert not static_root.exists()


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
