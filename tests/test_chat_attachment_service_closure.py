"""Closure tests for chat attachment metadata processing."""

from __future__ import annotations

import io
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from fastapi import HTTPException, UploadFile
from starlette.datastructures import Headers

import app.services.file_scanner as file_scanner
import app.utils.files as file_utils
from app.core.config import settings
from app.core.localization import translate
from app.services.chat.attachment_service import (
    AttachmentCleanupError,
    ChatAttachmentService,
)
from app.services.storage import StaticFSStorage


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("detected_type", "expected_file_type"),
    [("image/png", "image"), ("video/mp4", "video"), ("application/pdf", "file")],
)
async def test_process_upload_maps_detected_file_types(
    detected_type, expected_file_type
):
    upload = SimpleNamespace(size=12, filename="original.bin")
    meta = {
        "url": "/static/chat/file",
        "detected_type": detected_type,
        "filename": "stored.bin",
        "size": "12",
    }

    with patch(
        "app.services.chat.attachment_service.save_attachment",
        new=AsyncMock(return_value=meta),
    ) as save:
        result = await ChatAttachmentService().process_upload(
            upload, uuid4(), locale="en"
        )

    save.assert_awaited_once()
    assert result == {
        "url": "/static/chat/file",
        "file_type": expected_file_type,
        "filename": "stored.bin",
        "size": 12,
    }


@pytest.mark.asyncio
async def test_infected_chat_upload_is_scanned_once_and_quarantined(monkeypatch):
    monkeypatch.setattr(settings, "event_file_scanner_enabled", True)
    content = b"%PDF-1.7 infected"
    upload = UploadFile(
        file=io.BytesIO(content),
        filename="report.pdf",
        size=len(content),
        headers=Headers({"content-type": "application/pdf"}),
    )
    verdict = file_scanner._ScanResult("Test-Signature", 0.0, len(content))

    with (
        patch.object(
            file_scanner, "_scan_upload_with_clamd", AsyncMock(return_value=verdict)
        ) as stream_scan,
        patch.object(
            file_scanner, "_scan_bytes_with_clamd", AsyncMock(return_value=verdict)
        ) as bytes_scan,
        patch.object(file_utils, "_quarantine_payload", AsyncMock()) as quarantine,
        patch.object(file_utils, "detect_mime_type", return_value="application/pdf"),
        pytest.raises(HTTPException) as caught,
    ):
        await ChatAttachmentService().process_upload(upload, uuid4(), locale="en")

    assert caught.value.status_code == 400
    assert caught.value.detail == translate("errors.files.infected", locale="en")
    assert stream_scan.await_count + bytes_scan.await_count == 1
    quarantine.assert_awaited_once()


@pytest.mark.asyncio
async def test_process_upload_uses_content_type_and_filename_fallbacks():
    upload = SimpleNamespace(size=None, filename="upload.txt")
    meta = {"content_type": "text/plain", "size": None}

    with patch(
        "app.services.chat.attachment_service.save_attachment",
        new=AsyncMock(return_value=meta),
    ):
        result = await ChatAttachmentService().process_upload(
            upload, uuid4(), locale=None
        )

    assert result["filename"] == "upload.txt"
    assert result["url"] == ""
    assert result["size"] == 0


@pytest.mark.asyncio
async def test_process_upload_rejects_missing_metadata():
    upload = SimpleNamespace(size=1, filename="file.bin")

    with patch(
        "app.services.chat.attachment_service.save_attachment",
        new=AsyncMock(return_value="/static/file"),
    ):
        with pytest.raises(HTTPException) as exc_info:
            await ChatAttachmentService().process_upload(upload, uuid4(), locale="en")

    assert exc_info.value.status_code == 500


@pytest.mark.asyncio
async def test_cleanup_files_skips_empty_urls_and_collects_nested_attachments():
    service = ChatAttachmentService()
    delete = AsyncMock()
    with patch("app.services.chat.attachment_service.delete_static_file", new=delete):
        await service.cleanup_files(["/one", "", "/two"])

    assert delete.await_count == 2
    delete.assert_any_await("/one")
    delete.assert_any_await("/two")

    chat = SimpleNamespace(
        messages=[
            SimpleNamespace(
                attachments=[
                    SimpleNamespace(url="/one"),
                    SimpleNamespace(url=""),
                ]
            ),
            SimpleNamespace(attachments=[SimpleNamespace(url="/two")]),
        ]
    )
    assert await service.collect_urls(chat) == ["/one", "/two"]


@pytest.mark.asyncio
async def test_cleanup_files_with_no_urls_is_a_noop():
    with patch(
        "app.services.chat.attachment_service.delete_static_file", new=AsyncMock()
    ) as delete:
        await ChatAttachmentService().cleanup_files(["", ""])

    delete.assert_not_awaited()


@pytest.mark.asyncio
async def test_best_effort_cleanup_deletes_every_file_of_a_large_history():
    urls = [f"/static/chat/{index}" for index in range(19)]
    delete = AsyncMock()

    with patch("app.services.chat.attachment_service.delete_static_file", new=delete):
        await ChatAttachmentService().cleanup_files(urls)

    assert [call.args for call in delete.await_args_list] == [(url,) for url in urls]


async def _processed(meta: object, filename: str | None, locale: str | None):
    upload = SimpleNamespace(size=1, filename=filename)
    with patch(
        "app.services.chat.attachment_service.save_attachment",
        new=AsyncMock(return_value=meta),
    ):
        return await ChatAttachmentService().process_upload(
            upload, uuid4(), locale=locale
        )


@pytest.mark.asyncio
async def test_process_upload_classifies_by_content_type_and_names_nameless_files():
    result = await _processed({"content_type": "image/png"}, "", "en")

    assert result["file_type"] == "image"
    assert result["filename"] == "attachment"


@pytest.mark.asyncio
async def test_process_upload_refusal_speaks_the_requested_language():
    with pytest.raises(HTTPException) as exc_info:
        await _processed("/static/file", "file.bin", "ru")

    assert exc_info.value.detail == translate(
        "errors.chat.attachment_failed", locale="ru"
    )


@pytest.mark.asyncio
async def test_durable_cleanup_refuses_an_address_with_no_canonical_form(
    tmp_path, monkeypatch
):
    storage = StaticFSStorage(tmp_path, base_url="/static")
    monkeypatch.setattr(file_utils, "_get_storage_backend", lambda: storage)
    stored = tmp_path / "chat" / "a b.png"
    stored.parent.mkdir()
    stored.write_bytes(b"content")

    with pytest.raises(AttachmentCleanupError):
        await ChatAttachmentService().cleanup_files(
            ["/static/chat//a b.png"], durable=True
        )

    assert stored.is_file()
