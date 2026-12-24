import io
import sys
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile

from app.core.config import settings
from app.utils import files
from tests.helpers.log_events import captured_log_events


def test_normalize_mime_type_strips_parameters_and_whitespace():
    assert files._normalize_mime_type("  TEXT/PLAIN; charset=utf-8  ") == "text/plain"


def test_polyglot_detection_flags_script_in_pdf():
    payload = b"%PDF-1.4\n<script>alert(1)</script>"
    result = files._looks_like_polyglot(payload, "application/pdf")
    assert result is True


def test_polyglot_detection_allows_clean_svg():
    payload = (
        b"<svg xmlns='http://www.w3.org/2000/svg'><rect width='10' height='10'/></svg>"
    )
    assert files._looks_like_polyglot(payload, "image/svg+xml") is False


@pytest.mark.parametrize(
    ("setting", "value"),
    [
        ("storage_backend", "s3"),
        ("static_dir", "elsewhere"),
        ("storage_static_base_url", "/assets"),
        ("storage_static_origin", "https://files.test"),
        ("storage_s3_bucket", "other-bucket"),
        ("storage_s3_region", "other-region"),
        ("storage_s3_access_key_id", "other-id"),
        ("storage_s3_secret_access_key", "other-value"),
        ("storage_s3_endpoint_url", "https://s3.test"),
        ("storage_s3_base_url", "https://cdn.test"),
    ],
)
def test_changing_any_storage_setting_rebuilds_the_default_backend(
    setting, value, monkeypatch
):
    current, replacement = object(), object()
    monkeypatch.setattr(files, "storage_backend", current)
    monkeypatch.setattr(files, "_default_storage_backend", current)
    monkeypatch.setattr(
        files, "_storage_backend_snapshot", files._storage_backend_signature()
    )
    monkeypatch.setattr(files, "get_storage_backend", lambda _settings: replacement)
    assert files._get_storage_backend() is current

    monkeypatch.setattr(settings, setting, value)

    assert files._get_storage_backend() is replacement


@pytest.mark.asyncio
async def test_oversized_upload_is_read_one_byte_past_the_limit_only():
    stream = io.BytesIO(b"abcdefgh")

    with pytest.raises(HTTPException) as caught:
        await files._read_limited(UploadFile(filename="a.bin", file=stream), 3)

    assert caught.value.status_code == 413
    assert stream.tell() == 4


@pytest.mark.parametrize(
    "value", ["Text/Plain; charset=utf-8", "text/plain;a=1;b=2;c=3"]
)
def test_mime_type_ends_at_the_first_parameter(value):
    assert files._normalize_mime_type(value) == "text/plain"


@pytest.mark.parametrize(
    ("data", "mime"),
    [
        (b"\xff\xd8\xff\xe0rest", "image/jpeg"),
        (b"\xff\xd8\xff", "image/jpeg"),
        (b"\xff\xd8\x00rest", None),
        (b"\xff\xd8", None),
        (b"GIF87arest", "image/gif"),
        (b"GIF89arest", "image/gif"),
        (b" " * 1500 + b"<SVG></SVG>", "image/svg+xml"),
    ],
)
def test_signatures_identify_the_type_without_libmagic(data, mime, monkeypatch):
    monkeypatch.setattr(files, "_magic_mime_detector", None)

    assert files.detect_mime_type(data) == mime


@pytest.mark.parametrize(
    ("data", "mime"),
    [
        (b"\x89PNG\r\n\x1a\n", "image/png"),
        (b"RIFF\x00\x00\x00\x00WEBP", "image/webp"),
        (b"RIFF\x00\x00\x00\x00WAVE", None),
        (b"FORM\x00\x00\x00\x00WEBP", None),
        (b"GIF87a", "image/gif"),
        (b"GIF89a", "image/gif"),
        (b'<?xml version="1.0"?><SVG></SVG>', "image/svg+xml"),
        (b" " * 2000 + b"<svg></svg>", "image/svg+xml"),
        (b"x" * 1020 + b"<svg", "image/svg+xml"),
        (b"x" * 1021 + b"<svg", None),
    ],
)
def test_image_signature_is_recognised_at_its_exact_boundaries(data, mime):
    assert files._detect_image_mime(data) == mime


def test_stray_bytes_in_a_libmagic_answer_are_dropped(monkeypatch):
    detector = SimpleNamespace(from_buffer=lambda _data: b"image/png\xff")
    monkeypatch.setattr(files, "_magic_mime_detector", detector)

    assert files.detect_mime_type(b"data") == "image/png"


def test_missing_libmagic_is_reported_with_its_cause(monkeypatch):
    def unavailable(**_kwargs):
        raise OSError("libmagic is not installed")

    monkeypatch.setitem(sys.modules, "magic", SimpleNamespace(Magic=unavailable))
    monkeypatch.setattr(files, "_magic_mime_detector", files._MAGIC_NOT_INITIALIZED)
    monkeypatch.setattr(files, "_magic_module", None)

    with captured_log_events(files) as events:
        assert files.detect_mime_type(b"%PDF-1.7") == "application/pdf"

    assert events == [
        {
            "event": "Failed to initialize libmagic MIME detector",
            "log_level": "warning",
            "exc_info": True,
        }
    ]


def test_repeated_separators_collapse_in_a_file_name_prefix():
    assert files.normalize_filename_prefix("Room -- 12--B") == "room-12-b"


def _failing(error):
    def from_buffer(*_args, **_kwargs):
        raise error

    return SimpleNamespace(from_buffer=from_buffer)


@pytest.mark.parametrize(
    ("detector", "legacy_module"),
    [
        (_failing(ValueError("broken")), None),
        (_failing(AttributeError("old API")), _failing(ValueError("broken"))),
    ],
    ids=["current-api", "legacy-api"],
)
def test_libmagic_failure_is_reported_and_the_signature_decides(
    detector, legacy_module, monkeypatch
):
    monkeypatch.setattr(files, "_magic_mime_detector", detector)
    monkeypatch.setattr(files, "_magic_module", legacy_module)

    with captured_log_events(files) as events:
        assert files.detect_mime_type(b"%PDF-1.7") == "application/pdf"

    assert events == [
        {
            "event": "libmagic failed to detect MIME type",
            "log_level": "warning",
            "exc_info": True,
        }
    ]
