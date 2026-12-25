"""Focused branch coverage for upload validation and storage selection."""

from __future__ import annotations

import io
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException, UploadFile

import app.utils.files as files_module
from app.core.localization import translate
from app.utils.files import detect_mime_type, save_attachment, save_image
from tests.helpers.log_events import captured_log_events


def test_storage_backend_fast_path_returns_existing_backend(monkeypatch):
    current = object()
    monkeypatch.setattr(files_module, "storage_backend", current)
    monkeypatch.setattr(files_module, "_default_storage_backend", object())

    assert files_module._get_storage_backend() is current


def test_storage_backend_refreshes_when_settings_signature_changes(monkeypatch):
    current = object()
    replacement = object()
    monkeypatch.setattr(files_module, "storage_backend", current)
    monkeypatch.setattr(files_module, "_default_storage_backend", current)
    monkeypatch.setattr(files_module, "_storage_backend_snapshot", ("old",))
    monkeypatch.setattr(files_module, "_storage_backend_signature", lambda: ("new",))
    factory = MagicMock(return_value=replacement)
    monkeypatch.setattr(files_module, "get_storage_backend", factory)

    assert files_module._get_storage_backend() is replacement
    factory.assert_called_once()


def test_storage_backend_keeps_default_when_settings_signature_is_stable(monkeypatch):
    current = object()
    monkeypatch.setattr(files_module, "storage_backend", current)
    monkeypatch.setattr(files_module, "_default_storage_backend", current)
    monkeypatch.setattr(files_module, "_storage_backend_snapshot", ("same",))
    monkeypatch.setattr(files_module, "_storage_backend_signature", lambda: ("same",))

    assert files_module._get_storage_backend() is current


def test_lazy_optimize_image_wrapper_preserves_call_surface():
    optimizer = MagicMock(return_value=(b"optimized", "image/png"))
    fake_images = SimpleNamespace(optimize_image=optimizer)

    with patch.dict(sys.modules, {"app.utils.images": fake_images}):
        result = files_module.optimize_image(b"raw", content_type="image/png")

    assert result == (b"optimized", "image/png")
    optimizer.assert_called_once_with(b"raw", content_type="image/png")


@pytest.mark.asyncio
async def test_prepare_local_storage_creates_requested_subdirectory():
    from pathlib import Path

    from app.services.storage import StaticFSStorage

    backend = StaticFSStorage(base_dir=Path("/tmp/files"), base_url="")  # noqa: S108
    with patch.object(files_module, "_ensure_dir") as ensure_dir:
        await files_module._prepare_local_storage(backend, "attachments")

    ensure_dir.assert_called_once_with(Path("/tmp/files/attachments"))  # noqa: S108


def test_ensure_dir_creates_nested_directory(tmp_path):
    target = tmp_path / "nested" / "static"

    files_module._ensure_dir(target)

    assert target.is_dir()


def test_detect_mime_type_uses_module_level_magic_fallback(monkeypatch):
    detector = MagicMock()
    detector.from_buffer.side_effect = AttributeError("legacy API")
    magic_module = SimpleNamespace(from_buffer=lambda _data, mime: "image/png")
    monkeypatch.setattr(files_module, "_magic_mime_detector", detector)
    monkeypatch.setattr(files_module, "_magic_module", magic_module)

    assert detect_mime_type(b"payload") == "image/png"


def test_detect_mime_type_uses_signature_when_magic_returns_unknown(monkeypatch):
    detector = MagicMock()
    detector.from_buffer.return_value = None
    monkeypatch.setattr(files_module, "_magic_mime_detector", detector)
    monkeypatch.setattr(files_module, "_magic_module", None)

    assert detect_mime_type(b"%PDF-1.7 payload") == "application/pdf"


def test_detect_mime_type_uses_image_signature_when_magic_is_unknown(monkeypatch):
    detector = MagicMock()
    detector.from_buffer.return_value = None
    monkeypatch.setattr(files_module, "_magic_mime_detector", detector)
    monkeypatch.setattr(files_module, "_magic_module", None)

    assert detect_mime_type(b"\xff\xd8\xff\x00") == "image/jpeg"


def test_svg_polyglot_dangerous_pattern_is_rejected():
    assert files_module._looks_like_polyglot(
        b'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">',
        "image/svg+xml",
    )


@pytest.mark.asyncio
async def test_save_image_success_writes_optimized_payload():
    upload = UploadFile(
        filename="avatar.png",
        file=io.BytesIO(b"raw"),
        headers={"content-type": "image/png"},
    )
    backend = AsyncMock()
    backend.save_file.return_value = "/static/avatar.webp"

    with (
        patch.object(files_module, "_read_limited", new=AsyncMock(return_value=b"raw")),
        patch.object(files_module, "_detect_image_mime", return_value="image/png"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch.object(
            files_module,
            "optimize_image",
            return_value=(b"optimized", "image/webp"),
        ),
        patch.object(files_module, "_get_storage_backend", return_value=backend),
        patch.object(files_module, "_prepare_local_storage", new=AsyncMock()),
    ):
        result = await save_image(upload, "avatars", "user")

    assert result == "/static/avatar.webp"
    backend.save_file.assert_awaited_once()
    assert backend.save_file.await_args.args[0].startswith("avatars/")
    assert backend.save_file.await_args.args[1] == b"optimized"


@pytest.mark.asyncio
async def test_save_image_forwards_all_configured_optimizer_bounds():
    upload = UploadFile(
        filename="avatar.png",
        file=io.BytesIO(b"raw"),
        headers={"content-type": "image/png"},
    )
    backend = AsyncMock()
    backend.save_file.return_value = "/static/avatar.webp"

    with (
        patch.object(files_module.settings, "image_max_width", 640),
        patch.object(files_module.settings, "image_max_height", 480),
        patch.object(files_module.settings, "image_max_pixels", 307_200),
        patch.object(files_module, "_read_limited", new=AsyncMock(return_value=b"raw")),
        patch.object(files_module, "_detect_image_mime", return_value="image/png"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch.object(
            files_module,
            "optimize_image",
            return_value=(b"optimized", "image/webp"),
        ) as optimizer,
        patch.object(files_module, "_get_storage_backend", return_value=backend),
        patch.object(files_module, "_prepare_local_storage", new=AsyncMock()),
    ):
        result = await save_image(upload, "avatars", "user")

    assert result == "/static/avatar.webp"
    optimizer.assert_called_once_with(
        b"raw",
        max_width=640,
        max_height=480,
        max_pixels=307_200,
        content_type="image/png",
    )


@pytest.mark.asyncio
async def test_save_image_defaults_missing_pixel_budget_to_zero():
    upload = UploadFile(
        filename="avatar.png",
        file=io.BytesIO(b"raw"),
        headers={"content-type": "image/png"},
    )
    backend = AsyncMock()
    backend.save_file.return_value = "/static/avatar.webp"
    legacy_settings = SimpleNamespace(image_max_width=640, image_max_height=480)

    with (
        patch.object(files_module, "settings", legacy_settings),
        patch.object(files_module, "_read_limited", new=AsyncMock(return_value=b"raw")),
        patch.object(files_module, "_detect_image_mime", return_value="image/png"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch.object(
            files_module,
            "optimize_image",
            return_value=(b"optimized", "image/webp"),
        ) as optimizer,
        patch.object(files_module, "_get_storage_backend", return_value=backend),
        patch.object(files_module, "_prepare_local_storage", new=AsyncMock()),
    ):
        result = await save_image(upload, "avatars", "user")

    assert result == "/static/avatar.webp"
    optimizer.assert_called_once_with(
        b"raw",
        max_width=640,
        max_height=480,
        max_pixels=0,
        content_type="image/png",
    )


@pytest.mark.asyncio
async def test_save_image_maps_pixel_budget_to_payload_too_large():
    from app.utils.images import ImagePixelLimitError

    upload = UploadFile(
        filename="avatar.png",
        file=io.BytesIO(b"raw"),
        headers={"content-type": "image/png"},
    )
    with (
        patch.object(files_module, "_read_limited", new=AsyncMock(return_value=b"raw")),
        patch.object(files_module, "_detect_image_mime", return_value="image/png"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch.object(
            files_module,
            "optimize_image",
            side_effect=ImagePixelLimitError(10_000, 10_000, 25_000_000),
        ),
    ):
        with pytest.raises(HTTPException) as exc_info:
            await save_image(upload, "avatars", "user")

    assert exc_info.value.status_code == 413
    assert exc_info.value.detail == translate("errors.files.too_large")


@pytest.mark.asyncio
async def test_save_image_pixel_limit_error_preserves_requested_locale():
    from app.utils.images import ImagePixelLimitError

    upload = UploadFile(
        filename="avatar.png",
        file=io.BytesIO(b"raw"),
        headers={"content-type": "image/png"},
    )
    with (
        patch.object(files_module, "_read_limited", new=AsyncMock(return_value=b"raw")),
        patch.object(files_module, "_detect_image_mime", return_value="image/png"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch.object(
            files_module,
            "optimize_image",
            side_effect=ImagePixelLimitError(10_000, 10_000, 25_000_000),
        ),
        patch.object(
            files_module, "translate", return_value="localized-too-large"
        ) as translate_mock,
    ):
        with pytest.raises(HTTPException) as exc_info:
            await save_image(upload, "avatars", "user", locale="ru")

    assert exc_info.value.status_code == 413
    assert exc_info.value.detail == "localized-too-large"
    translate_mock.assert_any_call("errors.files.too_large", locale="ru")


@pytest.mark.asyncio
async def test_save_image_maps_pillow_decompression_bomb_to_payload_too_large():
    from PIL import Image as PILImage

    upload = UploadFile(
        filename="avatar.png",
        file=io.BytesIO(b"raw"),
        headers={"content-type": "image/png"},
    )
    with (
        patch.object(files_module, "_read_limited", new=AsyncMock(return_value=b"raw")),
        patch.object(files_module, "_detect_image_mime", return_value="image/png"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch("app.utils.images.VIPS_AVAILABLE", False),
        patch(
            "app.utils.images.Image.open",
            side_effect=PILImage.DecompressionBombError("decoder bomb"),
        ),
    ):
        with pytest.raises(HTTPException) as exc_info:
            await save_image(upload, "avatars", "user")

    assert exc_info.value.status_code == 413


@pytest.mark.asyncio
async def test_save_image_rejects_polyglot_after_mime_detection():
    upload = UploadFile(
        filename="avatar.png",
        file=io.BytesIO(b"raw"),
        headers={"content-type": "image/png"},
    )

    with (
        patch.object(files_module, "_read_limited", new=AsyncMock(return_value=b"raw")),
        patch.object(files_module, "_detect_image_mime", return_value="image/png"),
        patch.object(files_module, "_looks_like_polyglot", return_value=True),
    ):
        with pytest.raises(HTTPException):
            await save_image(upload, "avatars", "user")


@pytest.mark.asyncio
async def test_save_attachment_rejects_detected_mime_outside_allowlist():
    upload = UploadFile(
        filename="document.pdf",
        file=io.BytesIO(b"payload"),
        headers={"content-type": "application/pdf"},
    )
    quarantine = AsyncMock()

    with (
        patch.object(files_module, "detect_mime_type", return_value="image/png"),
        patch.object(files_module, "_quarantine_payload", new=quarantine),
    ):
        with pytest.raises(HTTPException):
            await save_attachment(
                upload,
                "documents",
                "doc",
                allowed_mime_types={"application/pdf"},
            )

    quarantine.assert_awaited_once()


@pytest.mark.asyncio
async def test_save_attachment_rejects_declared_detected_mime_mismatch():
    upload = UploadFile(
        filename="document.txt",
        file=io.BytesIO(b"payload"),
        headers={"content-type": "text/plain"},
    )
    quarantine = AsyncMock()

    with (
        patch.object(files_module, "detect_mime_type", return_value="application/pdf"),
        patch.object(files_module, "_quarantine_payload", new=quarantine),
    ):
        with pytest.raises(HTTPException):
            await save_attachment(
                upload,
                "documents",
                "doc",
                allowed_mime_types={"text/plain", "application/pdf"},
            )

    quarantine.assert_awaited_once()


@pytest.mark.asyncio
async def test_save_attachment_rejects_polyglot_and_returns_metadata_on_success():
    malicious = UploadFile(
        filename="document.pdf",
        file=io.BytesIO(b"payload"),
        headers={"content-type": "application/pdf"},
    )
    quarantine = AsyncMock()
    with (
        patch.object(files_module, "detect_mime_type", return_value="application/pdf"),
        patch.object(files_module, "_looks_like_polyglot", return_value=True),
        patch.object(files_module, "_quarantine_payload", new=quarantine),
    ):
        with pytest.raises(HTTPException):
            await save_attachment(
                malicious,
                "documents",
                "doc",
                allowed_mime_types={"application/pdf"},
            )
    quarantine.assert_awaited_once()

    valid = UploadFile(
        filename="document",
        file=io.BytesIO(b"%PDF-1.7"),
        headers={"content-type": "application/pdf"},
    )
    backend = AsyncMock()
    backend.save_file.return_value = "/static/document"
    with (
        patch.object(files_module, "detect_mime_type", return_value="application/pdf"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch.object(files_module, "_ext_from_mime", return_value=""),
        patch.object(files_module, "scan_for_malware", new=AsyncMock()),
        patch.object(files_module, "_get_storage_backend", return_value=backend),
        patch.object(files_module, "_prepare_local_storage", new=AsyncMock()),
    ):
        result = await save_attachment(
            valid,
            "documents",
            "doc",
            allowed_mime_types={"application/pdf"},
            allowed_extensions=set(),
            max_size_bytes=100,
            return_meta=True,
        )

    assert result["url"] == "/static/document"
    assert result["detected_type"] == "application/pdf"
    # No extension is known for it, so the stored name gets no trailing dot.
    assert not backend.save_file.await_args.args[0].endswith(".")
    assert backend.save_file.await_args.kwargs["cache_control"] == (
        "public, max-age=31536000, immutable"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "subdir", ["chat_uploads", "event_files", "chat_uploads/archive"]
)
async def test_save_attachment_marks_private_prefixes_non_cacheable(subdir: str):
    upload = UploadFile(
        filename="document.pdf",
        file=io.BytesIO(b"%PDF-1.7"),
        headers={"content-type": "application/pdf"},
    )
    backend = AsyncMock()
    backend.save_file.return_value = "/static/document.pdf"

    with (
        patch.object(files_module, "detect_mime_type", return_value="application/pdf"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch.object(files_module, "scan_for_malware", new=AsyncMock()),
        patch.object(files_module, "_get_storage_backend", return_value=backend),
        patch.object(files_module, "_prepare_local_storage", new=AsyncMock()),
    ):
        await save_attachment(
            upload,
            subdir,
            "doc",
            allowed_mime_types={"application/pdf"},
            allowed_extensions={"pdf"},
            max_size_bytes=100,
        )

    assert backend.save_file.await_args.kwargs["cache_control"] == "private, no-store"


@pytest.mark.parametrize(
    ("subdir", "expected"),
    [
        ("chat_uploads", "private, no-store"),
        ("event_files/archive", "private, no-store"),
        ("documents", "public, max-age=31536000, immutable"),
        ("/documents/", "public, max-age=31536000, immutable"),
    ],
)
def test_cache_control_helper_normalizes_prefix_without_type_errors(
    subdir: str, expected: str
):
    assert files_module._cache_control_for_subdir(subdir) == expected


PRIVATE_CACHE_CONTROL = "private, no-store"
PUBLIC_CACHE_CONTROL = "public, max-age=31536000, immutable"


@pytest.mark.parametrize(
    ("subdir", "expected"),
    [
        # Only the first path segment selects the policy, however deep the
        # remainder goes: a private root stays private...
        ("chat_uploads/2026/03/thread-1", PRIVATE_CACHE_CONTROL),
        ("event_files/archive/2026/agenda", PRIVATE_CACHE_CONTROL),
        ("quarantine/news_images/rejected.bin", PRIVATE_CACHE_CONTROL),
        # ...and a public root is not made private by a deeper segment that
        # happens to be named after a private prefix.
        ("documents/chat_uploads/report", PUBLIC_CACHE_CONTROL),
        # Windows-style separators must normalize before the root is taken,
        # otherwise the whole path reads as a single non-private segment.
        ("chat_uploads\\2026\\thread-1", PRIVATE_CACHE_CONTROL),
        ("event_files\\archive", PRIVATE_CACHE_CONTROL),
        # Leading and trailing separators and spaces are stripped, so a private
        # root keeps its policy no matter how the caller spells the prefix.
        ("/chat_uploads/2026", PRIVATE_CACHE_CONTROL),
        (" event_files ", PRIVATE_CACHE_CONTROL),
        # Stripping is confined to separators and spaces: a sibling directory
        # whose name merely extends a private prefix is a different root and
        # must not inherit the private policy.
        ("chat_uploadsX", PUBLIC_CACHE_CONTROL),
        ("chat_uploads_archive", PUBLIC_CACHE_CONTROL),
        ("Xchat_uploads", PUBLIC_CACHE_CONTROL),
    ],
)
def test_cache_control_policy_is_decided_by_the_normalized_root_segment(
    subdir: str, expected: str
):
    """Pin the exact root-segment rule the object-layer privacy policy relies on.

    Every case here distinguishes the implementation from a mutation that
    weakens normalization: dropping the backslash rewrite, widening or
    narrowing the strip set, or taking the last segment instead of the first.
    """

    assert files_module._cache_control_for_subdir(subdir) == expected


@pytest.mark.asyncio
async def test_save_attachment_accepts_matching_allowed_extension():
    upload = UploadFile(
        filename="document.pdf",
        file=io.BytesIO(b"%PDF-1.7"),
        headers={"content-type": "application/pdf"},
    )
    backend = AsyncMock()
    backend.save_file.return_value = "/static/document.pdf"

    with (
        patch.object(files_module, "detect_mime_type", return_value="application/pdf"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch.object(files_module, "scan_for_malware", new=AsyncMock()),
        patch.object(files_module, "_get_storage_backend", return_value=backend),
        patch.object(files_module, "_prepare_local_storage", new=AsyncMock()),
    ):
        result = await save_attachment(
            upload,
            "documents",
            "doc",
            allowed_mime_types={"application/pdf"},
            allowed_extensions={"pdf"},
            max_size_bytes=100,
        )

    assert result == "/static/document.pdf"


@pytest.mark.asyncio
async def test_save_attachment_keeps_mime_extension_without_allowlist():
    upload = UploadFile(
        filename="document.pdf",
        file=io.BytesIO(b"%PDF-1.7"),
        headers={"content-type": "application/pdf"},
    )
    backend = AsyncMock()
    backend.save_file.return_value = "/static/document.pdf"

    with (
        patch.object(files_module, "detect_mime_type", return_value="application/pdf"),
        patch.object(files_module, "_looks_like_polyglot", return_value=False),
        patch.object(files_module, "scan_for_malware", new=AsyncMock()),
        patch.object(files_module, "_get_storage_backend", return_value=backend),
        patch.object(files_module, "_prepare_local_storage", new=AsyncMock()),
    ):
        result = await save_attachment(
            upload,
            "documents",
            "doc",
            allowed_mime_types={"application/pdf"},
            allowed_extensions=set(),
            max_size_bytes=100,
        )

    assert result == "/static/document.pdf"


@pytest.mark.asyncio
async def test_delete_static_file_delegates_to_current_backend():
    backend = AsyncMock()

    with patch.object(files_module, "_get_storage_backend", return_value=backend):
        await files_module.delete_static_file("/static/file.pdf")

    backend.delete_file.assert_awaited_once_with("/static/file.pdf")


@pytest.mark.asyncio
async def test_an_oversized_upload_is_refused_in_the_request_locale():
    upload = UploadFile(filename="big.bin", file=io.BytesIO(b"12345"))

    with pytest.raises(HTTPException) as refused:
        await files_module._read_limited(upload, 4, locale="ru")

    assert refused.value.status_code == 413
    assert refused.value.detail == translate("errors.files.too_large", locale="ru")


def test_a_type_name_with_stray_bytes_is_still_read(monkeypatch):
    detector = MagicMock()
    detector.from_buffer.return_value = b"text/plain\xff"
    monkeypatch.setattr(files_module, "_magic_mime_detector", detector)

    assert detect_mime_type(b"payload") == "text/plain"


@pytest.mark.parametrize(
    ("data", "detected"),
    [
        pytest.param(b"x" * 2043 + b"<SVG>", "image/svg+xml", id="inside-the-window"),
        pytest.param(b"x" * 2045 + b"<svg>", None, id="past-the-window"),
    ],
)
def test_the_start_of_a_file_is_searched_for_svg_markup(monkeypatch, data, detected):
    monkeypatch.setattr(files_module, "_magic_mime_detector", None)

    assert detect_mime_type(data) == detected


@pytest.mark.parametrize("header", [b"GIF87a", b"GIF89a"])
def test_a_gif_header_is_recognised(header):
    assert files_module._detect_image_mime(header) == "image/gif"


def test_an_extension_without_a_dot_gets_one():
    assert files_module._gen_name("doc", "png").endswith(".png")


def test_a_detector_that_fails_is_reported_with_its_traceback(monkeypatch):
    detector = MagicMock()
    detector.from_buffer.side_effect = RuntimeError("broken database")
    monkeypatch.setattr(files_module, "_magic_mime_detector", detector)

    with captured_log_events(files_module) as events:
        assert detect_mime_type(b"%PDF-1.7") == "application/pdf"

    assert {
        "event": "libmagic failed to detect MIME type",
        "log_level": "warning",
        "exc_info": True,
    } in events


def test_a_missing_detector_library_is_reported(monkeypatch):
    monkeypatch.setitem(sys.modules, "magic", None)
    monkeypatch.setattr(
        files_module, "_magic_mime_detector", files_module._MAGIC_NOT_INITIALIZED
    )

    with captured_log_events(files_module) as events:
        assert detect_mime_type(b"%PDF-1.7") == "application/pdf"

    assert {
        "event": "Failed to initialize libmagic MIME detector",
        "log_level": "warning",
        "exc_info": True,
    } in events


@pytest.mark.asyncio
async def test_a_file_of_unknown_type_is_quarantined_under_its_reason(monkeypatch):
    quarantine = MagicMock()
    quarantine.return_value.store = AsyncMock()
    monkeypatch.setattr(files_module, "QuarantineService", quarantine)
    monkeypatch.setattr(files_module, "_get_storage_backend", MagicMock())
    monkeypatch.setattr(files_module, "detect_mime_type", lambda _data: None)
    upload = UploadFile(filename="note.bin", file=io.BytesIO(b"payload"))

    with pytest.raises(HTTPException):
        await save_attachment(upload, "documents", "doc")

    key = quarantine.return_value.store.await_args.args[0]
    assert key.startswith("quarantine/documents/doc_unknown-mime_")
