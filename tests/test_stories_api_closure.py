"""Negative-path endpoint coverage for stories API."""

from __future__ import annotations

import io
import json
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import anyio
import anyio.lowlevel
import pytest
from fastapi import FastAPI, HTTPException, UploadFile
from starlette.datastructures import Headers

import app.services.file_scanner as file_scanner
import app.utils.files as file_utils
from app.api import stories
from app.api.deps import get_current_admin_user_from_dishka
from app.core.config import settings
from app.models.enums import UserRole
from tests.helpers.images import valid_png_bytes


@pytest.mark.asyncio
async def test_update_story_translates_missing_record_to_http_error():
    service = MagicMock()
    service.update_story = AsyncMock(side_effect=ValueError("missing"))

    with (
        patch.object(stories, "resolve_locale", return_value="en"),
    ):
        with pytest.raises(HTTPException) as exc_info:
            await stories.update_story.__dishka_orig_func__(
                uuid4(),
                MagicMock(),
                data=MagicMock(),
                service=service,
                user=SimpleNamespace(id=uuid4(), role="admin"),
            )

    assert exc_info.value.status_code == 404


@pytest.mark.asyncio
async def test_delete_story_translates_false_result_to_http_error():
    service = MagicMock()
    service.delete_story = AsyncMock(return_value=False)

    with (
        patch.object(stories, "resolve_locale", return_value="en"),
    ):
        with pytest.raises(HTTPException) as exc_info:
            await stories.delete_story.__dishka_orig_func__(
                uuid4(),
                MagicMock(),
                service=service,
                user=SimpleNamespace(id=uuid4(), role="admin"),
            )

    assert exc_info.value.status_code == 404


@pytest.mark.asyncio
async def test_upload_story_cover_scans_and_saves_file():
    png_bytes = valid_png_bytes()
    upload = UploadFile(
        filename="cover.png",
        file=io.BytesIO(png_bytes),
        size=len(png_bytes),
        headers=Headers({"content-type": "image/png"}),
    )

    with (
        patch.object(stories, "resolve_locale", return_value="en"),
        patch.object(stories, "scan_for_malware", new=AsyncMock()) as scan,
        patch.object(
            stories, "save_upload", new=AsyncMock(return_value="/covers/cover.png")
        ) as save,
    ):
        result = await stories.upload_story_cover(
            file=upload,
            request=MagicMock(is_disconnected=AsyncMock(return_value=False)),
            user=SimpleNamespace(id=uuid4(), role="admin"),
        )

    assert result == {"url": "/covers/cover.png"}
    scan.assert_awaited_once()
    assert scan.await_args is not None
    assert scan.await_args.args == (png_bytes,)
    assert scan.await_args.kwargs["locale"] == "en"
    assert scan.await_args.kwargs["size_bytes"] == len(png_bytes)
    assert scan.await_args.kwargs["quarantine_payload"] == png_bytes
    assert callable(scan.await_args.kwargs["quarantine_handler"])
    save.assert_awaited_once_with(upload, "story_covers", "stories", locale="en")


@pytest.mark.asyncio
async def test_upload_story_cover_returns_499_when_client_disconnects() -> None:
    png_bytes = valid_png_bytes()
    upload = UploadFile(
        filename="cover.png",
        file=io.BytesIO(png_bytes),
        size=len(png_bytes),
        headers=Headers({"content-type": "image/png"}),
    )

    with (
        patch.object(stories, "resolve_locale", return_value="en"),
        patch.object(stories, "scan_for_malware", new=AsyncMock()),
        patch.object(stories, "save_upload", new=AsyncMock()) as save,
        pytest.raises(HTTPException) as exc,
    ):
        await stories.upload_story_cover(
            file=upload,
            request=MagicMock(is_disconnected=AsyncMock(return_value=True)),
            user=SimpleNamespace(id=uuid4(), role="admin"),
        )

    assert exc.value.status_code == 499
    assert exc.value.detail == "Client disconnected"
    save.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_scope_active", [False, True])
async def test_upload_story_cover_deletes_file_on_disconnect_after_save(
    cancel_scope_active: bool,
) -> None:
    png_bytes = valid_png_bytes()
    upload = UploadFile(
        filename="cover.png",
        file=io.BytesIO(png_bytes),
        size=len(png_bytes),
        headers=Headers({"content-type": "image/png"}),
    )
    deleted_urls: list[str] = []
    disconnect_calls = 0

    async def _delete_file(url: str) -> None:
        await anyio.lowlevel.checkpoint()
        deleted_urls.append(url)

    backend = SimpleNamespace(delete_file=AsyncMock(side_effect=_delete_file))

    with pytest.raises(HTTPException) as exc:
        with anyio.CancelScope() as cancel_scope:

            async def _is_disconnected() -> bool:
                nonlocal disconnect_calls
                disconnect_calls += 1
                if disconnect_calls == 1:
                    return False
                if cancel_scope_active:
                    cancel_scope.cancel()
                return True

            with (
                patch.object(stories, "resolve_locale", return_value="en"),
                patch.object(stories, "scan_for_malware", new=AsyncMock()),
                patch.object(
                    stories,
                    "save_upload",
                    new=AsyncMock(return_value="/covers/cover.png"),
                ) as save,
                patch.object(file_utils, "_get_storage_backend", return_value=backend),
            ):
                await stories.upload_story_cover(
                    file=upload,
                    request=MagicMock(is_disconnected=_is_disconnected),
                    user=SimpleNamespace(id=uuid4(), role="admin"),
                )

    assert not cancel_scope.cancelled_caught
    assert exc.value.status_code == 499
    assert exc.value.detail == "Client disconnected"
    assert disconnect_calls == 2
    save.assert_awaited_once_with(upload, "story_covers", "stories", locale="en")
    backend.delete_file.assert_awaited_once_with("/covers/cover.png")
    assert deleted_urls == ["/covers/cover.png"]


_STORIES_BOUNDARY = "stories-upload-boundary"


def _build_multipart_body(
    *,
    filename: str,
    content_type: str,
    content: bytes,
) -> bytes:
    return (
        (
            f"--{_STORIES_BOUNDARY}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n"
            "\r\n"
        ).encode()
        + content
        + f"\r\n--{_STORIES_BOUNDARY}--\r\n".encode()
    )


def _allowed_host() -> str:
    hosts = settings.allowed_hosts_list
    return hosts[0] if hosts else "testserver"


def _build_asgi_scope(content_length: int) -> dict[str, object]:
    host = _allowed_host()
    path = "/api/v1/stories/upload_cover"
    return {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "root_path": "",
        "headers": [
            (b"host", host.encode("latin-1")),
            (
                b"content-type",
                f"multipart/form-data; boundary={_STORIES_BOUNDARY}".encode("latin-1"),
            ),
            (b"content-length", str(content_length).encode("ascii")),
            (b"authorization", b"Bearer test-token"),
            (b"accept", b"application/json"),
            (b"accept-language", b"en"),
        ],
        "client": ("127.0.0.1", 12345),
        "server": (host, 80),
    }


def _make_receive(body: bytes) -> Callable[[], Awaitable[dict[str, object]]]:
    body_sent = False

    async def receive() -> dict[str, object]:
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    return receive


def _extract_response(
    messages: list[dict[str, object]],
) -> tuple[int, dict[str, object]]:
    start = next(msg for msg in messages if msg.get("type") == "http.response.start")
    status_code = start["status"]
    assert isinstance(status_code, int)
    chunks: list[bytes] = []
    for message in messages:
        if message.get("type") == "http.response.body":
            chunk = message.get("body", b"")
            assert isinstance(chunk, bytes)
            chunks.append(chunk)
    payload = json.loads(b"".join(chunks).decode("utf-8"))
    assert isinstance(payload, dict)
    return status_code, payload


@contextmanager
def _temporary_admin_override(app: FastAPI, admin: SimpleNamespace) -> Iterator[None]:
    previous = dict(app.dependency_overrides)
    try:
        app.dependency_overrides[get_current_admin_user_from_dishka] = lambda: admin
        yield
    finally:
        for key in list(app.dependency_overrides.keys()):
            if key not in previous:
                del app.dependency_overrides[key]
        for key, value in previous.items():
            app.dependency_overrides[key] = value


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("filename", "content_type", "payload", "expected_status"),
    [
        (
            "oversized.png",
            "image/png",
            b"\x89PNG\r\n\x1a\n" + b"\x00" * file_utils.MAX_IMAGE_SIZE,
            413,
        ),
        ("notes.txt", "text/plain", b"not an image", 415),
        ("fake.png", "image/png", b"not really a png", 415),
    ],
    ids=["oversized", "wrong_mime", "bad_magic"],
)
async def test_upload_story_cover_rejects_oversized_or_invalid_image_before_scan(
    app: FastAPI,
    filename: str,
    content_type: str,
    payload: bytes,
    expected_status: int,
) -> None:
    admin = SimpleNamespace(id=uuid4(), role=UserRole.ADMIN)
    body = _build_multipart_body(
        filename=filename,
        content_type=content_type,
        content=payload,
    )
    messages: list[dict[str, object]] = []
    scan = AsyncMock()

    async def send(message: dict[str, object]) -> None:
        messages.append(message)

    with (
        _temporary_admin_override(app, admin),
        patch.object(stories, "scan_for_malware", scan),
        patch.object(file_utils, "scan_for_malware", scan),
    ):
        await app(_build_asgi_scope(len(body)), _make_receive(body), send)

    status_code, _payload = _extract_response(messages)
    assert status_code == expected_status
    scan.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_story_cover_quarantines_infected_valid_image(
    app: FastAPI,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    admin = SimpleNamespace(id=uuid4(), role=UserRole.ADMIN)
    png_bytes = valid_png_bytes()
    body = _build_multipart_body(
        filename="cover.png",
        content_type="image/png",
        content=png_bytes,
    )
    messages: list[dict[str, object]] = []
    infected = file_scanner._ScanResult(
        signature="Eicar-Test-Signature",
        duration=0.01,
        bytes_scanned=len(png_bytes),
    )

    monkeypatch.setattr(settings, "event_file_scanner_enabled", True)
    monkeypatch.setattr(settings, "event_file_scanner_backend", "clamd")

    async def send(message: dict[str, object]) -> None:
        messages.append(message)

    with (
        _temporary_admin_override(app, admin),
        patch.object(
            file_scanner,
            "_scan_bytes_with_clamd",
            AsyncMock(return_value=infected),
        ),
        patch.object(
            file_scanner,
            "_scan_upload_with_clamd",
            AsyncMock(return_value=infected),
        ),
        patch.object(file_utils, "_quarantine_payload", AsyncMock()) as quarantine,
        patch.object(
            stories, "save_upload", AsyncMock(return_value="/covers/cover.png")
        ) as save,
    ):
        await app(_build_asgi_scope(len(body)), _make_receive(body), send)

    status_code, _payload = _extract_response(messages)
    assert status_code == 400
    quarantine.assert_awaited_once()
    assert quarantine.await_args is not None
    assert quarantine.await_args.args == (png_bytes,)
    assert quarantine.await_args.kwargs["subdir"] == "story_covers"
    assert quarantine.await_args.kwargs["prefix"] == "stories"
    assert quarantine.await_args.kwargs["reason"] == "signature-Eicar-Test-Signature"
    save.assert_not_awaited()
