"""Behaviour tests for upload validation, scanning, quarantine, and storage helpers."""

from __future__ import annotations

import io
import mimetypes
import re
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile
from PIL import Image
from starlette.datastructures import Headers

from app.core.config import settings
from app.services import file_scanner
from app.services.storage import S3Storage, StaticFSStorage
from app.utils import files
from tests.helpers.log_events import captured_log_events


class _FakeS3Client:
    """In-memory async S3 client recording put/head/delete calls."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.put_calls: list[dict[str, object]] = []
        self.delete_calls: list[dict[str, object]] = []

    async def put_object(self, **kwargs: object) -> dict[str, object]:
        self.put_calls.append(dict(kwargs))
        key = str(kwargs["Key"])
        body = kwargs["Body"]
        assert isinstance(body, bytes)
        self.objects[key] = body
        return {"ETag": "unit-etag"}

    async def head_object(self, **kwargs: object) -> dict[str, object]:
        key = str(kwargs["Key"])
        if key not in self.objects:
            raise FileNotFoundError(key)
        return {"ContentLength": len(self.objects[key])}

    async def delete_object(self, **kwargs: object) -> dict[str, object]:
        self.delete_calls.append(dict(kwargs))
        self.objects.pop(str(kwargs["Key"]), None)
        return {}


def _make_upload(
    data: bytes,
    filename: str | None = "file.bin",
    content_type: str | None = None,
) -> tuple[UploadFile, io.BytesIO]:
    stream = io.BytesIO(data)
    headers = (
        Headers({"content-type": content_type})
        if content_type is not None
        else Headers()
    )
    return UploadFile(filename=filename, file=stream, headers=headers), stream


def _make_image_bytes(
    image_format: str,
    size: tuple[int, int] = (4, 4),
    *,
    color: tuple[int, int, int] = (120, 45, 200),
    quality: int | None = None,
) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", size, color=color)
    save_kwargs: dict[str, object] = {"format": image_format}
    if quality is not None:
        save_kwargs["quality"] = quality
    img.save(buf, **save_kwargs)
    return buf.getvalue()


def _make_noisy_low_quality_jpeg(size: tuple[int, int] = (16, 16)) -> bytes:
    img = Image.new("RGB", size)
    width, height = size
    pixels = [
        ((x * 73 + y * 151) % 256, (x * 199 + y * 37) % 256, (x * 29 + y * 211) % 256)
        for y in range(height)
        for x in range(width)
    ]
    img.putdata(pixels)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=10)
    return buf.getvalue()


def _configure_static_backend(
    monkeypatch: pytest.MonkeyPatch, base_dir: Path
) -> StaticFSStorage:
    backend = StaticFSStorage(base_dir=base_dir, base_url="/static")
    monkeypatch.setattr(files, "storage_backend", backend)
    monkeypatch.setattr(files, "_default_storage_backend", backend)
    monkeypatch.setattr(settings, "storage_backend", "static")
    monkeypatch.setattr(settings, "static_dir", str(base_dir))
    monkeypatch.setattr(settings, "storage_static_base_url", "/static")
    monkeypatch.setattr(
        files, "_storage_backend_snapshot", files._storage_backend_signature()
    )
    return backend


def _configure_s3_backend(
    monkeypatch: pytest.MonkeyPatch,
) -> tuple[S3Storage, _FakeS3Client]:
    client = _FakeS3Client()
    backend = S3Storage(
        bucket="unit-bucket",
        base_url="https://cdn.example.test",
        client=client,
    )
    monkeypatch.setattr(files, "storage_backend", backend)
    monkeypatch.setattr(files, "_default_storage_backend", backend)
    return backend, client


def _make_magic_module(
    detected: object,
    *,
    init_calls: list[int] | None = None,
    init_error: Exception | None = None,
    from_buffer_error: Exception | None = None,
    legacy_error: Exception | None = None,
    legacy_result: object = None,
) -> SimpleNamespace:
    class _Detector:
        def from_buffer(self, _data: bytes) -> object:
            if from_buffer_error is not None:
                raise from_buffer_error
            return detected

    def _magic_factory(*, mime: bool = False) -> _Detector:
        if init_calls is not None:
            init_calls.append(1)
        if init_error is not None:
            raise init_error
        return _Detector()

    def _module_from_buffer(_data: bytes, *, mime: bool = False) -> object:
        if legacy_error is not None:
            raise legacy_error
        return legacy_result

    return SimpleNamespace(Magic=_magic_factory, from_buffer=_module_from_buffer)


@pytest.fixture(autouse=True)
async def _restore_file_utils_state(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(files, "_magic_mime_detector", None)
    monkeypatch.setattr(files, "_magic_module", None)
    monkeypatch.setattr(files, "storage_backend", files.storage_backend)
    monkeypatch.setattr(
        files, "_default_storage_backend", files._default_storage_backend
    )
    monkeypatch.setattr(
        files, "_storage_backend_snapshot", files._storage_backend_snapshot
    )
    monkeypatch.setattr(settings, "storage_backend", settings.storage_backend)
    monkeypatch.setattr(settings, "static_dir", settings.static_dir)
    monkeypatch.setattr(
        settings, "storage_static_base_url", settings.storage_static_base_url
    )
    monkeypatch.setattr(settings, "image_max_width", settings.image_max_width)
    monkeypatch.setattr(settings, "image_max_height", settings.image_max_height)
    monkeypatch.setattr(settings, "image_max_pixels", settings.image_max_pixels)
    monkeypatch.setattr(
        settings, "event_file_max_size_bytes", settings.event_file_max_size_bytes
    )
    monkeypatch.setattr(settings, "event_file_scanner_enabled", False)
    monkeypatch.setattr(
        settings,
        "storage_quarantine_quota_bytes",
        settings.storage_quarantine_quota_bytes,
    )
    await file_scanner._clamav_circuit_breaker.reset()


def test_detect_mime_type_signatures_without_libmagic() -> None:
    cases: list[tuple[bytes, str | None]] = [
        (b"", None),
        (b"12345678", None),
        (b"0123456789ab", None),
        (b"abcdef", None),
        (b"plain text", None),
        (b"\xff\xd8\xff", "image/jpeg"),
        (b"\xff\xd8\xff\xe0", "image/jpeg"),
        (b"\xff\xd8", None),
        (b"\x89PNG\r\n\x1a\n", "image/png"),
        (b"\x89PNG\r\n\x1a\n\x00", "image/png"),
        (b"\x89PNG\r\n\x1a", None),
        (b"\x89png\r\n\x1a\n", None),
        (b"RIFF\x00\x00\x00\x00WEBP", "image/webp"),
        (b"RIFF\x00\x00\x00\x00WEBP\x00", "image/webp"),
        (b"XXXX\x00\x00\x00\x00WEBP", None),
        (b"RIFF\x00\x00\x00\x00WAVE", None),
        (b"riff\x00\x00\x00\x00WEBP", None),
        (b"RIFF\x00\x00\x00\x00webp", None),
        (b"GIF87a", "image/gif"),
        (b"GIF89a", "image/gif"),
        (b"GIF87a\x00", "image/gif"),
        (b"gif87a", None),
        (b"%PDF-1.7", "application/pdf"),
        (b" " * 2048 + b"<svg/>", "image/svg+xml"),
        (b" " * 2048 + b"<SVG/>", None),
    ]
    for payload, expected in cases:
        assert files.detect_mime_type(payload) == expected


def test_detect_mime_type_logs_libmagic_init_failure_and_uses_signature(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(
        sys.modules,
        "magic",
        _make_magic_module(None, init_error=OSError("libmagic missing")),
    )
    monkeypatch.setattr(files, "_magic_mime_detector", files._MAGIC_NOT_INITIALIZED)
    monkeypatch.setattr(files, "_magic_module", None)

    with captured_log_events(files) as events:
        detected = files.detect_mime_type(b"%PDF-1.7")

    assert detected == "application/pdf"
    assert events == [
        {
            "event": "Failed to initialize libmagic MIME detector",
            "log_level": "warning",
            "exc_info": True,
        }
    ]


def test_detect_mime_type_caches_initialized_libmagic_detector(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    init_calls: list[int] = []
    monkeypatch.setitem(
        sys.modules,
        "magic",
        _make_magic_module(b"text/plain; charset=utf-8", init_calls=init_calls),
    )
    monkeypatch.setattr(files, "_magic_mime_detector", files._MAGIC_NOT_INITIALIZED)
    monkeypatch.setattr(files, "_magic_module", None)

    first = files.detect_mime_type(b"opaque-first")
    second = files.detect_mime_type(b"opaque-second")

    assert first == "text/plain"
    assert second == "text/plain"
    assert init_calls == [1]


def test_detect_mime_type_drops_non_ascii_bytes_from_libmagic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setitem(sys.modules, "magic", _make_magic_module(b"image/png\xff"))
    monkeypatch.setattr(files, "_magic_mime_detector", files._MAGIC_NOT_INITIALIZED)
    monkeypatch.setattr(files, "_magic_module", None)

    assert files.detect_mime_type(b"opaque") == "image/png"


def test_detect_mime_type_logs_runtime_libmagic_failure_and_falls_back(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for legacy_fallback in (False, True):
        if legacy_fallback:
            magic_mod = _make_magic_module(
                None,
                from_buffer_error=AttributeError("legacy api"),
                legacy_error=RuntimeError("legacy failure"),
            )
        else:
            magic_mod = _make_magic_module(
                None,
                from_buffer_error=RuntimeError("boom"),
            )
        monkeypatch.setitem(sys.modules, "magic", magic_mod)
        monkeypatch.setattr(files, "_magic_mime_detector", files._MAGIC_NOT_INITIALIZED)
        monkeypatch.setattr(files, "_magic_module", None)

        with captured_log_events(files) as events:
            detected = files.detect_mime_type(b"%PDF-1.7")

        assert detected == "application/pdf"
        assert events == [
            {
                "event": "libmagic failed to detect MIME type",
                "log_level": "warning",
                "exc_info": True,
            }
        ]


def test_normalize_filename_prefix_produces_safe_lowercase_slug() -> None:
    cases = [
        (" ..Room -- 12_B.. ", "room-12_b"),
        ("X-avatar_1-X", "x-avatar_1-x"),
        ("", "file"),
        ("---...___", "file"),
        ("!!!", "file"),
    ]
    for raw_prefix, expected in cases:
        assert files.normalize_filename_prefix(raw_prefix) == expected


@pytest.mark.asyncio
async def test_save_image_persists_optimized_webp_to_static_storage(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cases = [
        ("JPEG", "image/jpeg"),
        ("PNG", "image/png"),
        ("WEBP", "image/webp"),
    ]
    for image_format, content_type in cases:
        case_dir = tmp_path / image_format.lower()
        _configure_static_backend(monkeypatch, case_dir)
        raw = _make_image_bytes(image_format)
        upload, _ = _make_upload(raw, filename="avatar.bin", content_type=content_type)

        url = await files.save_image(upload, " /XavatarsX/ ", "User")

        assert re.fullmatch(r"/static/XavatarsX/user_[0-9a-f]{32}\.webp", url)
        saved = case_dir / url.removeprefix("/static/")
        assert saved.is_file()
        assert saved.read_bytes().startswith(b"RIFF")


@pytest.mark.asyncio
async def test_save_image_strips_empty_subdir_and_sends_s3_headers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_static_backend(monkeypatch, tmp_path)
    raw = _make_image_bytes("PNG")
    upload, _ = _make_upload(raw, filename="avatar.png", content_type="image/png")

    static_url = await files.save_image(upload, " / ", "Avatar")
    assert re.fullmatch(r"/static/avatar_[0-9a-f]{32}\.webp", static_url)

    _, fake_s3 = _configure_s3_backend(monkeypatch)
    s3_upload, _ = _make_upload(raw, filename="avatar.png", content_type="image/png")
    s3_url = await files.save_image(s3_upload, " /avatars/ ", "Avatar")

    assert re.fullmatch(
        r"https://cdn\.example\.test/avatars/avatar_[0-9a-f]{32}\.webp", s3_url
    )
    assert len(fake_s3.put_calls) == 1
    call = fake_s3.put_calls[0]
    assert call["ContentType"] == "image/webp"
    assert call["CacheControl"] == "public, max-age=31536000, immutable"
    assert isinstance(call["Body"], bytes)
    assert call["Body"].startswith(b"RIFF")

    s3_root_upload, _ = _make_upload(
        raw, filename="avatar.png", content_type="image/png"
    )
    s3_root_url = await files.save_image(s3_root_upload, " / ", "Avatar")
    assert re.fullmatch(
        r"https://cdn\.example\.test/avatar_[0-9a-f]{32}\.webp", s3_root_url
    )


@pytest.mark.asyncio
async def test_save_image_prefers_known_extension_and_falls_back_to_mimetypes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cases = [
        ("image/jpeg", [".jpe", ".jpg"], ".jpg"),
        ("image/tiff", [".tiff"], ".tiff"),
    ]
    raw = _make_image_bytes("PNG")
    for idx, (optimized_mime, guessed_exts, expected_ext) in enumerate(cases):
        _configure_static_backend(monkeypatch, tmp_path / f"case_{idx}")
        monkeypatch.setattr(
            mimetypes,
            "guess_all_extensions",
            lambda mime, m=optimized_mime, e=guessed_exts: list(e) if mime == m else [],
        )
        monkeypatch.setitem(
            sys.modules,
            "app.utils.images",
            SimpleNamespace(
                ImagePixelLimitError=ValueError,
                optimize_image=lambda *_args, m=optimized_mime, **_kwargs: (
                    b"optimized",
                    m,
                ),
            ),
        )
        upload, _ = _make_upload(raw, filename="avatar.png", content_type="image/png")

        url = await files.save_image(upload, "avatars", "pic")

        assert url.endswith(expected_ext)


@pytest.mark.asyncio
async def test_save_image_rejects_invalid_uploads_with_localized_error() -> None:
    cases: list[tuple[str, str | None, bytes, int, str]] = [
        ("note.txt", None, b"plain", 415, "Неподдерживаемый тип файла"),
        ("note.txt", "text/plain", b"plain", 415, "Неподдерживаемый тип файла"),
        ("fake.png", "image/png", b"not-an-image", 415, "Неподдерживаемый тип файла"),
        (
            "swap.png",
            "image/png",
            b"\xff\xd8\xff\xe0rest",
            415,
            "Тип содержимого не соответствует объявленному",
        ),
        (
            "poly.png",
            "image/png",
            b"\x89PNG\r\n\x1a\n<!doctype html><script>alert(1)</script>",
            415,
            "Неподдерживаемый тип файла",
        ),
        (
            "bad.png",
            "image/png",
            b"\x89PNG\r\n\x1a\ntruncated",
            415,
            "Неподдерживаемый тип файла",
        ),
    ]
    for filename, content_type, data, expected_status, expected_detail in cases:
        upload, _ = _make_upload(data, filename=filename, content_type=content_type)

        with pytest.raises(HTTPException) as exc_info:
            await files.save_image(upload, "avatars", "pic", locale="ru")

        assert exc_info.value.status_code == expected_status
        assert exc_info.value.detail == expected_detail


@pytest.mark.asyncio
async def test_save_image_rejects_oversized_and_pixel_limit_and_empty_value_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    oversized, stream = _make_upload(
        b"\x89PNG\r\n\x1a\n" + b"0" * files.MAX_IMAGE_SIZE,
        filename="huge.png",
        content_type="image/png",
    )
    with pytest.raises(HTTPException) as too_large_exc:
        await files.save_image(oversized, "avatars", "pic", locale="ru")
    assert too_large_exc.value.status_code == 413
    assert too_large_exc.value.detail == "Размер файла превышает допустимый предел"
    assert stream.tell() == files.MAX_IMAGE_SIZE + 1

    monkeypatch.setattr(settings, "image_max_pixels", 4)
    big_dim, _ = _make_upload(
        _make_image_bytes("PNG", size=(4, 4)),
        filename="wide.png",
        content_type="image/png",
    )
    with pytest.raises(HTTPException) as pixel_exc:
        await files.save_image(big_dim, "avatars", "pic", locale="ru")
    assert pixel_exc.value.status_code == 413
    assert pixel_exc.value.detail == "Размер файла превышает допустимый предел"

    from app.utils.images import ImagePixelLimitError

    monkeypatch.setitem(
        sys.modules,
        "app.utils.images",
        SimpleNamespace(
            ImagePixelLimitError=ImagePixelLimitError,
            optimize_image=lambda *_args, **_kwargs: (_ for _ in ()).throw(
                ValueError("")
            ),
        ),
    )
    valid_png, _ = _make_upload(
        _make_image_bytes("PNG"),
        filename="ok.png",
        content_type="image/png",
    )
    with pytest.raises(HTTPException) as empty_err_exc:
        await files.save_image(valid_png, "avatars", "pic", locale="ru")
    assert empty_err_exc.value.status_code == 415
    assert empty_err_exc.value.detail == "Неподдерживаемый тип файла"


@pytest.mark.asyncio
async def test_save_attachment_rejects_disallowed_declared_mime_and_size_bounds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_static_backend(monkeypatch, tmp_path)

    blocked, _ = _make_upload(b"%PDF-1.7", filename="doc.pdf", content_type="image/png")
    with pytest.raises(HTTPException) as mime_exc:
        await files.save_attachment(
            blocked,
            "docs",
            "doc",
            locale="ru",
            allowed_mime_types={"application/pdf"},
            allowed_extensions={"pdf"},
        )
    assert mime_exc.value.status_code == 415
    assert mime_exc.value.detail == "Неподдерживаемый тип файла"

    monkeypatch.setattr(settings, "event_file_max_size_bytes", 1024)
    tiny, tiny_stream = _make_upload(
        b"ab", filename="doc.pdf", content_type="application/pdf"
    )
    with pytest.raises(HTTPException) as tiny_exc:
        await files.save_attachment(
            tiny,
            "docs",
            "doc",
            locale="ru",
            allowed_mime_types={"application/pdf"},
            allowed_extensions={"pdf"},
            max_size_bytes=1,
        )
    assert tiny_exc.value.status_code == 413
    assert tiny_exc.value.detail == "Размер файла превышает допустимый предел"
    assert tiny_stream.tell() == 2

    monkeypatch.setattr(settings, "event_file_max_size_bytes", 0)
    fallback, _ = _make_upload(
        b"ab", filename="doc.pdf", content_type="application/pdf"
    )
    with pytest.raises(HTTPException) as fallback_exc:
        await files.save_attachment(
            fallback,
            "docs",
            "doc",
            locale="ru",
            allowed_mime_types={"application/pdf"},
            allowed_extensions={"pdf"},
            max_size_bytes=0,
        )
    assert fallback_exc.value.status_code == 413
    assert fallback_exc.value.detail == "Размер файла превышает допустимый предел"


@pytest.mark.asyncio
async def test_save_attachment_quarantines_rejected_payloads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cases: list[tuple[bytes, str, str | None, set[str], set[str], str, str]] = [
        (
            b"opaque-bytes",
            "file.bin",
            None,
            set(),
            set(),
            "Неподдерживаемый тип файла",
            "unknown-mime",
        ),
        (
            b"\x89PNG\r\n\x1a\npng-data",
            "doc.pdf",
            None,
            {"application/pdf"},
            {"pdf"},
            "Неподдерживаемый тип файла",
            "blocked-mime",
        ),
        (
            b"%PDF-1.7",
            "doc.txt",
            "text/plain",
            {"text/plain", "application/pdf"},
            {"txt", "pdf"},
            "Тип содержимого не соответствует объявленному",
            "content-mismatch",
        ),
        (
            b"%PDF-1.7 <svg/>",
            "doc.pdf",
            "application/pdf",
            {"application/pdf"},
            {"pdf"},
            "Неподдерживаемый тип файла",
            "polyglot-detected",
        ),
        (
            b"%PDF-1.7",
            "doc.pdf",
            "application/pdf",
            {"application/pdf"},
            {"txt"},
            "Неподдерживаемое расширение файла",
            "blocked-extension",
        ),
    ]
    for idx, (
        payload,
        filename,
        content_type,
        allowed_mimes,
        allowed_exts,
        expected_detail,
        expected_reason,
    ) in enumerate(cases):
        case_dir = tmp_path / f"case_{idx}"
        _configure_static_backend(monkeypatch, case_dir)
        upload, _ = _make_upload(payload, filename=filename, content_type=content_type)

        with pytest.raises(HTTPException) as exc_info:
            await files.save_attachment(
                upload,
                " /XeventsX/ ",
                "Doc",
                locale="ru",
                allowed_mime_types=allowed_mimes,
                allowed_extensions=allowed_exts,
                max_size_bytes=1024,
            )

        assert exc_info.value.status_code == 415
        assert exc_info.value.detail == expected_detail
        quarantined = list((case_dir / "quarantine" / "XeventsX").iterdir())
        assert len(quarantined) == 1
        assert re.fullmatch(
            rf"doc_{re.escape(expected_reason)}_[0-9a-f]{{32}}\.bin",
            quarantined[0].name,
        )
        assert quarantined[0].read_bytes() == payload


@pytest.mark.asyncio
async def test_save_attachment_quarantines_at_root_when_subdir_is_blank(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_static_backend(monkeypatch, tmp_path)
    payload = b"unknown-content"
    upload, _ = _make_upload(payload, filename="file.bin", content_type=None)

    with pytest.raises(HTTPException) as exc_info:
        await files.save_attachment(
            upload,
            " / ",
            "Doc",
            locale="ru",
            allowed_mime_types=set(),
            allowed_extensions=set(),
            max_size_bytes=1024,
        )

    assert exc_info.value.status_code == 415
    quarantined = list((tmp_path / "quarantine").iterdir())
    assert len(quarantined) == 1
    assert quarantined[0].is_file()
    assert re.fullmatch(r"doc_unknown-mime_[0-9a-f]{32}\.bin", quarantined[0].name)
    assert quarantined[0].read_bytes() == payload


@pytest.mark.asyncio
async def test_save_attachment_uses_default_allowed_extensions_setting(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_static_backend(monkeypatch, tmp_path)
    payload = b"\x89PNG\r\n\x1a\npng-data"
    upload, _ = _make_upload(payload, filename="pic.png", content_type="image/png")

    with pytest.raises(HTTPException) as exc_info:
        await files.save_attachment(
            upload,
            "events",
            "pic",
            locale="ru",
            allowed_mime_types={"image/png"},
            max_size_bytes=1024,
        )

    assert exc_info.value.status_code == 415
    assert exc_info.value.detail == "Неподдерживаемое расширение файла"


@pytest.mark.asyncio
async def test_save_attachment_rejects_each_svg_active_pattern(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    patterns = (
        b"<script",
        b"onerror=",
        b"onload=",
        b"onclick=",
        b"onmouseover=",
        b"onfocus=",
        b"onbegin=",
        b"onend=",
        b"onrepeat=",
        b"<animate ",
        b"<set ",
        b"<foreignobject",
        b"<use ",
        b"javascript:",
        b"data:text/html",
        b"data:text/xml",
        b"vbscript:",
        b"xlink:href",
        b"&#",
        b"base64,",
    )
    _configure_static_backend(monkeypatch, tmp_path)
    for pattern in patterns:
        payload = b"<svg>" + pattern + b"</svg>"
        upload, _ = _make_upload(
            payload, filename="drawing.svg", content_type="image/svg+xml"
        )

        with pytest.raises(HTTPException) as exc_info:
            await files.save_attachment(
                upload,
                "events",
                "svg",
                locale="ru",
                allowed_mime_types={"image/svg+xml"},
                allowed_extensions={"svg"},
                max_size_bytes=4096,
            )

        assert exc_info.value.status_code == 415
        assert exc_info.value.detail == "Неподдерживаемый тип файла"

    quarantined = list((tmp_path / "quarantine" / "events").iterdir())
    assert len(quarantined) == len(patterns)


@pytest.mark.asyncio
async def test_save_attachment_allows_clean_svg_and_enforces_html_head_boundary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_static_backend(monkeypatch, tmp_path)

    clean_svg, _ = _make_upload(
        b"<svg><rect width='1' height='1'/></svg>",
        filename="clean.svg",
        content_type="image/svg+xml",
    )
    svg_url = await files.save_attachment(
        clean_svg,
        "docs",
        "svg",
        allowed_mime_types={"image/svg+xml"},
        allowed_extensions={"svg"},
        max_size_bytes=4096,
    )
    assert isinstance(svg_url, str) and svg_url.endswith(".svg")

    png_head = b"\x89PNG\r\n\x1a\n"
    pad_len = 4083 - len(png_head)
    boundary_payload = png_head + b"a" * pad_len + b"<!doctype html><script>"
    boundary_upload, _ = _make_upload(
        boundary_payload, filename="boundary.png", content_type="image/png"
    )
    boundary_url = await files.save_attachment(
        boundary_upload,
        "docs",
        "b",
        allowed_mime_types={"image/png"},
        allowed_extensions={"png"},
        max_size_bytes=8192,
    )
    assert isinstance(boundary_url, str) and boundary_url.endswith(".png")

    script_only, _ = _make_upload(
        png_head + b"<script>x</script>",
        filename="s.png",
        content_type="image/png",
    )
    assert isinstance(
        await files.save_attachment(
            script_only,
            "docs",
            "s",
            allowed_mime_types={"image/png"},
            allowed_extensions={"png"},
            max_size_bytes=4096,
        ),
        str,
    )

    doctype_only, _ = _make_upload(
        png_head + b"<!doctype html>",
        filename="d.png",
        content_type="image/png",
    )
    assert isinstance(
        await files.save_attachment(
            doctype_only,
            "docs",
            "d",
            allowed_mime_types={"image/png"},
            allowed_extensions={"png"},
            max_size_bytes=4096,
        ),
        str,
    )


@pytest.mark.asyncio
async def test_save_attachment_logs_quarantine_failure_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_static_backend(monkeypatch, tmp_path)
    monkeypatch.setattr(settings, "storage_quarantine_quota_bytes", 1)

    with_lists, _ = _make_upload(
        b"%PDF-1.7", filename="doc.pdf", content_type="application/pdf"
    )
    with captured_log_events(files) as events_with_lists:
        with pytest.raises(HTTPException) as exc1:
            await files.save_attachment(
                with_lists,
                "docs",
                "doc",
                locale="ru",
                allowed_mime_types={"application/pdf"},
                allowed_extensions={"txt"},
                max_size_bytes=1024,
            )
    assert exc1.value.status_code == 415
    assert events_with_lists == [
        {
            "event": "Failed to durably store rejected upload",
            "log_level": "warning",
            "error_type": "QuarantineQuotaExceeded",
            "metadata": {
                "declared_type": "application/pdf",
                "detected_type": "application/pdf",
                "filename_extension_present": True,
                "allowed_types": ["application/pdf"],
                "allowed_extensions": ["txt"],
            },
        }
    ]

    without_lists, _ = _make_upload(b"opaque-bytes", filename="file", content_type=None)
    with captured_log_events(files) as events_without_lists:
        with pytest.raises(HTTPException) as exc2:
            await files.save_attachment(
                without_lists,
                "docs",
                "doc",
                locale="ru",
                allowed_mime_types=set(),
                allowed_extensions=set(),
                max_size_bytes=1024,
            )
    assert exc2.value.status_code == 415
    assert events_without_lists == [
        {
            "event": "Failed to durably store rejected upload",
            "log_level": "warning",
            "error_type": "QuarantineQuotaExceeded",
            "metadata": {
                "declared_type": None,
                "detected_type": None,
                "filename_extension_present": False,
                "allowed_types": None,
                "allowed_extensions": None,
            },
        }
    ]


@pytest.mark.asyncio
async def test_save_attachment_extension_selection_and_fallbacks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_static_backend(monkeypatch, tmp_path)
    monkeypatch.setitem(
        sys.modules, "magic", _make_magic_module("application/x-custom-note")
    )
    monkeypatch.setattr(files, "_magic_mime_detector", files._MAGIC_NOT_INITIALIZED)
    monkeypatch.setattr(files, "_magic_module", None)

    upper_ext, _ = _make_upload(
        b"custom-body", filename="Note.PDF", content_type="application/x-custom-note"
    )
    upper_url = await files.save_attachment(
        upper_ext,
        "docs",
        "note",
        allowed_mime_types={"application/x-custom-note"},
        allowed_extensions={"pdf"},
        max_size_bytes=1024,
    )
    assert isinstance(upper_url, str) and upper_url.endswith(".pdf")

    no_ext, _ = _make_upload(
        b"custom-body", filename="note", content_type="application/x-custom-note"
    )
    no_ext_url = await files.save_attachment(
        no_ext,
        "docs",
        "note",
        allowed_mime_types={"application/x-custom-note"},
        allowed_extensions=set(),
        max_size_bytes=1024,
    )
    assert isinstance(no_ext_url, str)
    assert re.fullmatch(r"/static/docs/note_[0-9a-f]{32}", no_ext_url)

    fallback_ext, _ = _make_upload(
        b"custom-body", filename="note.xyz", content_type="application/x-custom-note"
    )
    fallback_url = await files.save_attachment(
        fallback_ext,
        "docs",
        "note",
        allowed_mime_types={"application/x-custom-note"},
        allowed_extensions=set(),
        max_size_bytes=1024,
    )
    assert isinstance(fallback_url, str) and fallback_url.endswith(".xyz")

    monkeypatch.setattr(files, "_magic_mime_detector", None)
    undeclared_allow, _ = _make_upload(
        b"%PDF-1.7", filename="report.custom", content_type=None
    )
    allow_url = await files.save_attachment(
        undeclared_allow,
        "docs",
        "rep",
        allowed_mime_types={"application/pdf"},
        allowed_extensions={"pdf"},
        max_size_bytes=1024,
    )
    assert isinstance(allow_url, str) and allow_url.endswith(".pdf")

    undeclared_open, _ = _make_upload(
        b"%PDF-1.7", filename="report.custom", content_type=None
    )
    open_url = await files.save_attachment(
        undeclared_open,
        "docs",
        "rep",
        allowed_mime_types={"application/pdf"},
        allowed_extensions=set(),
        max_size_bytes=1024,
    )
    assert isinstance(open_url, str) and open_url.endswith(".pdf")


@pytest.mark.asyncio
async def test_save_attachment_malware_scan_quarantines_and_logs_signature(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_static_backend(monkeypatch, tmp_path)
    monkeypatch.setattr(settings, "event_file_scanner_enabled", True)
    monkeypatch.setattr(
        file_scanner,
        "_create_clamd_client",
        lambda: SimpleNamespace(
            instream=lambda _stream: {"stream": ("FOUND", "Eicar-Test")}
        ),
    )

    payload = b"%PDF-1.7 infected"
    upload, _ = _make_upload(
        payload, filename="bad.pdf", content_type="application/pdf"
    )
    with pytest.raises(HTTPException) as exc_info:
        await files.save_attachment(
            upload,
            "docs",
            "doc",
            locale="ru",
            allowed_mime_types={"application/pdf"},
            allowed_extensions={"pdf"},
            max_size_bytes=1024,
        )
    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "Файл содержит вредоносное содержимое"
    quarantined = list((tmp_path / "quarantine" / "docs").iterdir())
    assert len(quarantined) == 1
    assert re.fullmatch(
        r"doc_signature-eicar-test_[0-9a-f]{32}\.bin", quarantined[0].name
    )
    assert quarantined[0].read_bytes() == payload

    monkeypatch.setattr(settings, "storage_quarantine_quota_bytes", 1)
    second_upload, _ = _make_upload(
        payload, filename="bad.pdf", content_type="application/pdf"
    )
    with captured_log_events(files) as events:
        with pytest.raises(HTTPException) as second_exc:
            await files.save_attachment(
                second_upload,
                "docs",
                "doc",
                locale="ru",
                allowed_mime_types={"application/pdf"},
                allowed_extensions={"pdf"},
                max_size_bytes=1024,
            )
    assert second_exc.value.status_code == 400
    assert events == [
        {
            "event": "Failed to durably store rejected upload",
            "log_level": "warning",
            "error_type": "QuarantineQuotaExceeded",
            "metadata": {
                "declared_type": "application/pdf",
                "detected_type": "application/pdf",
                "filename_extension_present": True,
                "allowed_types": ["application/pdf"],
                "allowed_extensions": ["pdf"],
                "signature": "Eicar-Test",
            },
        }
    ]


@pytest.mark.asyncio
async def test_save_attachment_sanitize_image_metadata_enforces_limits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.utils.images import strip_image_metadata

    _configure_static_backend(monkeypatch, tmp_path)

    monkeypatch.setattr(settings, "image_max_pixels", 4)
    oversized_dims, _ = _make_upload(
        _make_image_bytes("PNG", size=(4, 4)),
        filename="big.png",
        content_type="image/png",
    )
    with pytest.raises(HTTPException) as pixel_exc:
        await files.save_attachment(
            oversized_dims,
            "docs",
            "img",
            locale="ru",
            allowed_mime_types={"image/png"},
            allowed_extensions={"png"},
            max_size_bytes=100_000,
            sanitize_image_metadata=True,
        )
    assert pixel_exc.value.status_code == 413
    assert pixel_exc.value.detail == "Размер файла превышает допустимый предел"

    monkeypatch.setattr(settings, "image_max_pixels", 25_000_000)
    corrupt, _ = _make_upload(
        b"\x89PNG\r\n\x1a\nbroken", filename="bad.png", content_type="image/png"
    )
    with pytest.raises(HTTPException) as corrupt_exc:
        await files.save_attachment(
            corrupt,
            "docs",
            "img",
            locale="ru",
            allowed_mime_types={"image/png"},
            allowed_extensions={"png"},
            max_size_bytes=100_000,
            sanitize_image_metadata=True,
        )
    assert corrupt_exc.value.status_code == 415
    assert corrupt_exc.value.detail == "Неподдерживаемый тип файла"

    low_q_jpeg = _make_noisy_low_quality_jpeg()
    sanitized_len = len(
        strip_image_metadata(
            low_q_jpeg, content_type="image/jpeg", max_pixels=25_000_000
        )
    )
    assert sanitized_len > len(low_q_jpeg)

    too_big_after, _ = _make_upload(
        low_q_jpeg, filename="photo.jpg", content_type="image/jpeg"
    )
    with pytest.raises(HTTPException) as post_limit_exc:
        await files.save_attachment(
            too_big_after,
            "docs",
            "img",
            locale="ru",
            allowed_mime_types={"image/jpeg"},
            allowed_extensions={"jpg"},
            max_size_bytes=sanitized_len - 1,
            sanitize_image_metadata=True,
        )
    assert post_limit_exc.value.status_code == 413
    assert post_limit_exc.value.detail == "Размер файла превышает допустимый предел"

    exact_after, _ = _make_upload(
        low_q_jpeg, filename="photo.jpg", content_type="image/jpeg"
    )
    saved_url = await files.save_attachment(
        exact_after,
        "docs",
        "img",
        locale="ru",
        allowed_mime_types={"image/jpeg"},
        allowed_extensions={"jpg"},
        max_size_bytes=sanitized_len,
        sanitize_image_metadata=True,
    )
    assert isinstance(saved_url, str) and saved_url.endswith(".jpg")


@pytest.mark.asyncio
async def test_save_attachment_metadata_canonical_s3_and_delete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_static_backend(monkeypatch, tmp_path)
    pdf_bytes = b"%PDF-1.7 body"
    upload, _ = _make_upload(pdf_bytes, filename="doc.pdf", content_type=None)

    meta = await files.save_attachment(
        upload,
        " /Xchat_uploadsX/ ",
        "Msg",
        allowed_mime_types={"application/pdf"},
        allowed_extensions={"pdf"},
        max_size_bytes=1024,
        return_meta=True,
    )
    assert isinstance(meta, dict)
    saved_url = meta["url"]
    assert isinstance(saved_url, str)
    assert re.fullmatch(r"/static/Xchat_uploadsX/msg_[0-9a-f]{32}\.pdf", saved_url)
    assert meta == {
        "url": saved_url,
        "content_type": "application/pdf",
        "size": len(pdf_bytes),
        "filename": "doc.pdf",
        "detected_type": "application/pdf",
    }
    saved_path = tmp_path / saved_url.removeprefix("/static/")
    assert saved_path.is_file()
    await files.delete_static_file(saved_url)
    assert not saved_path.exists()

    canonical_upload, _ = _make_upload(pdf_bytes, filename="doc.pdf", content_type=None)
    canonical_static = await files.save_attachment(
        canonical_upload,
        "chat_uploads",
        "Msg",
        allowed_mime_types={"application/pdf"},
        allowed_extensions={"pdf"},
        max_size_bytes=1024,
        canonical_static_url=True,
    )
    assert isinstance(canonical_static, str)
    assert re.fullmatch(
        r"http://localhost:8000/static/chat_uploads/msg_[0-9a-f]{32}\.pdf",
        canonical_static,
    )

    _, fake_s3 = _configure_s3_backend(monkeypatch)
    s3_upload, _ = _make_upload(pdf_bytes, filename="doc.pdf", content_type=None)
    s3_url = await files.save_attachment(
        s3_upload,
        " /chat_uploads/ ",
        "Msg",
        allowed_mime_types={"application/pdf"},
        allowed_extensions={"pdf"},
        max_size_bytes=1024,
        canonical_static_url=True,
    )
    assert isinstance(s3_url, str)
    assert re.fullmatch(
        r"https://cdn\.example\.test/chat_uploads/msg_[0-9a-f]{32}\.pdf", s3_url
    )
    assert len(fake_s3.put_calls) == 1
    assert fake_s3.put_calls[0]["ContentType"] == "application/pdf"
    assert fake_s3.put_calls[0]["CacheControl"] == "private, no-store"
