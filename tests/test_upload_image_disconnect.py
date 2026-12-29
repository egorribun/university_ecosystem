"""Tests that image uploads stop when a client disconnects after scanning."""

from __future__ import annotations

import asyncio
import io
import json
import struct
import uuid
import zlib
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import FastAPI, HTTPException, UploadFile
from sqlalchemy.exc import OperationalError
from starlette.datastructures import Headers

import app.api.events as events_api
import app.api.news as news_api
import app.services.file_scanner as file_scanner
import app.utils.files as file_utils
from app.api.deps import (
    get_current_admin_user_from_dishka,
    get_current_user_from_dishka,
)
from app.api.deps.auth import get_permission_checker
from app.core.config import settings
from app.core.database import get_db
from app.models.enums import UserRole
from tests.conftest import call_injected, dishka_overrides

EVENT_IMAGE_URL = "/static/tmp/event_images/event_test.png"
NEWS_IMAGE_URL = "/static/news_images/news_0123456789abcdef0123456789abcdef.jpg"
MULTIPART_BOUNDARY = "upload-disconnect-boundary"


def _valid_png_bytes() -> bytes:
    """Return a minimal valid 1x1 RGB PNG image."""

    def chunk(chunk_type: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00\xff\x00\x00")
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", idat)
        + chunk(b"IEND", b"")
    )


def _png_upload(data: bytes, filename: str = "news.png") -> UploadFile:
    return UploadFile(
        filename=filename,
        file=io.BytesIO(data),
        size=len(data),
        headers=Headers({"content-type": "image/png"}),
    )


def _build_multipart_body(
    *,
    boundary: str,
    fields: dict[str, str],
    filename: str,
    content_type: str,
    content: bytes,
) -> bytes:
    parts: list[bytes] = []
    for name, value in fields.items():
        parts.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{name}"\r\n'
                "\r\n"
                f"{value}\r\n"
            ).encode()
        )
    parts.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n"
            "\r\n"
        ).encode()
        + content
        + f"\r\n--{boundary}--\r\n".encode()
    )
    return b"".join(parts)


def _allowed_host() -> str:
    hosts = settings.allowed_hosts_list
    return hosts[0] if hosts else "testserver"


def _build_asgi_scope(
    *,
    path: str,
    boundary: str,
    content_length: int,
    host: str,
) -> dict[str, object]:
    headers: list[tuple[bytes, bytes]] = [
        (b"host", host.encode("latin-1")),
        (
            b"content-type",
            f"multipart/form-data; boundary={boundary}".encode("latin-1"),
        ),
        (b"content-length", str(content_length).encode("ascii")),
        (b"authorization", b"Bearer test-token"),
        (b"accept", b"application/json"),
        (b"accept-language", b"en"),
    ]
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
        "headers": headers,
        "client": ("127.0.0.1", 12345),
        "server": (host, 80),
    }


def _make_receive(
    body: bytes, disconnected: asyncio.Event
) -> Callable[[], Awaitable[dict[str, object]]]:
    """Match uvicorn receive(): deliver the body once, then report disconnects."""
    body_sent = False

    async def receive() -> dict[str, object]:
        nonlocal body_sent
        if not body_sent:
            body_sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        if disconnected.is_set():
            return {"type": "http.disconnect"}
        await disconnected.wait()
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
def _temporary_dependency_overrides(
    app: FastAPI,
    overrides: dict[Callable[..., object], Callable[[], object]],
) -> Iterator[None]:
    previous = dict(app.dependency_overrides)
    try:
        for dependency, factory in overrides.items():
            app.dependency_overrides[dependency] = factory
        yield
    finally:
        for key in list(app.dependency_overrides.keys()):
            if key not in previous:
                del app.dependency_overrides[key]
        for key, value in previous.items():
            app.dependency_overrides[key] = value


def _user(role: UserRole) -> SimpleNamespace:
    return SimpleNamespace(id=uuid.uuid4(), role=role)


def _event() -> SimpleNamespace:
    return SimpleNamespace(id=uuid.uuid4(), is_active=True, image_url=None)


def _stub_request(is_disconnected: AsyncMock) -> SimpleNamespace:
    return SimpleNamespace(
        method="POST",
        headers={"Accept-Language": "en"},
        query_params={},
        cookies={},
        app=SimpleNamespace(state=SimpleNamespace()),
        state=SimpleNamespace(),
        is_disconnected=is_disconnected,
    )


@pytest.mark.asyncio
async def test_upload_event_image_returns_499_when_client_disconnects_after_scan() -> (
    None
):
    event = _event()
    user = _user(UserRole.TEACHER)
    upload = SimpleNamespace(size=4)
    db = AsyncMock()
    db.get.return_value = event
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    scan_finished = False
    disconnect_checks: list[bool] = []

    async def _scan(
        _file: object, *, locale: str | None = None, size_bytes: int | None = None
    ) -> None:
        nonlocal scan_finished
        scan_finished = True

    async def _is_disconnected() -> bool:
        disconnect_checks.append(scan_finished)
        return scan_finished

    request = _stub_request(AsyncMock(side_effect=_is_disconnected))

    with (
        patch.object(events_api, "resolve_locale", return_value="en"),
        patch.object(
            events_api, "scan_for_malware", AsyncMock(side_effect=_scan)
        ) as scan,
        patch.object(
            events_api, "save_upload", AsyncMock(return_value=EVENT_IMAGE_URL)
        ) as save,
    ):
        with pytest.raises(HTTPException) as exc_info:
            await call_injected(
                events_api.upload_event_image,
                upload,
                request=request,
                user=user,
                event_id=event.id,
                checker=checker,
                provides={"AsyncDatabaseSession": db},
            )

    assert exc_info.value.status_code == 499
    scan.assert_awaited_once_with(upload, locale="en", size_bytes=4)
    assert disconnect_checks
    assert disconnect_checks[-1] is True
    save.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_event_image_saves_when_client_stays_connected() -> None:
    event = _event()
    user = _user(UserRole.TEACHER)
    upload = SimpleNamespace(size=4)
    db = AsyncMock()
    db.get.return_value = event
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    calls: list[str] = []

    async def _scan(
        _file: object, *, locale: str | None = None, size_bytes: int | None = None
    ) -> None:
        calls.append("scan")

    async def _is_disconnected() -> bool:
        calls.append("is_disconnected")
        return False

    async def _save(
        _file: object,
        _subdir: str,
        _prefix: str,
        *,
        locale: str | None = None,
    ) -> str:
        calls.append("save")
        return EVENT_IMAGE_URL

    request = _stub_request(AsyncMock(side_effect=_is_disconnected))

    with (
        patch.object(events_api, "resolve_locale", return_value="en"),
        patch.object(
            events_api, "scan_for_malware", AsyncMock(side_effect=_scan)
        ) as scan,
        patch.object(events_api, "save_upload", AsyncMock(side_effect=_save)) as save,
    ):
        result = await call_injected(
            events_api.upload_event_image,
            upload,
            request=request,
            user=user,
            event_id=event.id,
            checker=checker,
            provides={"AsyncDatabaseSession": db},
        )

    assert result == {"url": EVENT_IMAGE_URL}
    scan.assert_awaited_once_with(upload, locale="en", size_bytes=4)
    request.is_disconnected.assert_awaited()
    save.assert_awaited_once_with(
        upload, "tmp/event_images", f"event_{event.id}", locale="en"
    )
    disconnect_indices = [
        i for i, name in enumerate(calls) if name == "is_disconnected"
    ]
    assert calls.index("scan") < disconnect_indices[-1] < calls.index("save")


@pytest.mark.asyncio
async def test_upload_news_image_returns_499_when_client_disconnects_after_scan() -> (
    None
):
    user = _user(UserRole.ADMIN)
    png_bytes = _valid_png_bytes()
    upload = _png_upload(png_bytes)
    service = AsyncMock()
    scan_finished = False
    disconnect_checks: list[bool] = []

    async def _scan(
        _payload: object,
        *,
        locale: str | None = None,
        size_bytes: int | None = None,
        quarantine_payload: bytes | None = None,
        quarantine_handler: object = None,
    ) -> None:
        nonlocal scan_finished
        scan_finished = True

    async def _is_disconnected() -> bool:
        disconnect_checks.append(scan_finished)
        return scan_finished

    request = _stub_request(AsyncMock(side_effect=_is_disconnected))

    with (
        patch.object(news_api, "resolve_locale", return_value="en"),
        patch.object(
            news_api, "scan_for_malware", AsyncMock(side_effect=_scan)
        ) as scan,
        patch.object(
            news_api, "save_upload", AsyncMock(return_value=NEWS_IMAGE_URL)
        ) as save,
    ):
        with pytest.raises(HTTPException) as exc_info:
            await call_injected(
                news_api.upload_news_image,
                upload,
                request=request,
                user=user,
                provides={"NewsService": service},
            )

    assert exc_info.value.status_code == 499
    scan.assert_awaited_once()
    assert scan.await_args is not None
    assert scan.await_args.args == (png_bytes,)
    assert scan.await_args.kwargs["locale"] == "en"
    assert scan.await_args.kwargs["size_bytes"] == len(png_bytes)
    assert scan.await_args.kwargs["quarantine_payload"] == png_bytes
    assert callable(scan.await_args.kwargs["quarantine_handler"])
    assert disconnect_checks
    assert disconnect_checks[-1] is True
    save.assert_not_awaited()
    service.register_uploaded_image.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_news_image_saves_and_registers_when_client_stays_connected() -> (
    None
):
    user = _user(UserRole.ADMIN)
    png_bytes = _valid_png_bytes()
    upload = _png_upload(png_bytes)
    service = AsyncMock()
    calls: list[str] = []

    async def _scan(
        _payload: object,
        *,
        locale: str | None = None,
        size_bytes: int | None = None,
        quarantine_payload: bytes | None = None,
        quarantine_handler: object = None,
    ) -> None:
        calls.append("scan")

    async def _is_disconnected() -> bool:
        calls.append("is_disconnected")
        return False

    async def _save(
        _file: object,
        _subdir: str,
        _prefix: str,
        *,
        locale: str | None = None,
    ) -> str:
        calls.append("save")
        return NEWS_IMAGE_URL

    async def _register(_url: str, *, owner_user_id: uuid.UUID) -> None:
        calls.append("register")

    service.register_uploaded_image = AsyncMock(side_effect=_register)
    request = _stub_request(AsyncMock(side_effect=_is_disconnected))

    with (
        patch.object(news_api, "resolve_locale", return_value="en"),
        patch.object(
            news_api, "scan_for_malware", AsyncMock(side_effect=_scan)
        ) as scan,
        patch.object(news_api, "save_upload", AsyncMock(side_effect=_save)) as save,
    ):
        result = await call_injected(
            news_api.upload_news_image,
            upload,
            request=request,
            user=user,
            provides={"NewsService": service},
        )

    assert result == {"url": NEWS_IMAGE_URL}
    scan.assert_awaited_once()
    assert scan.await_args is not None
    assert scan.await_args.args == (png_bytes,)
    assert scan.await_args.kwargs["locale"] == "en"
    assert scan.await_args.kwargs["size_bytes"] == len(png_bytes)
    assert scan.await_args.kwargs["quarantine_payload"] == png_bytes
    assert callable(scan.await_args.kwargs["quarantine_handler"])
    request.is_disconnected.assert_awaited()
    save.assert_awaited_once_with(upload, "news_images", "news", locale="en")
    service.register_uploaded_image.assert_awaited_once_with(
        NEWS_IMAGE_URL, owner_user_id=user.id
    )
    disconnect_indices = [
        i for i, name in enumerate(calls) if name == "is_disconnected"
    ]
    assert (
        calls.index("scan")
        < disconnect_indices[-1]
        < calls.index("save")
        < calls.index("register")
    )


@pytest.mark.asyncio
async def test_event_upload_image_asgi_returns_499_on_disconnect_after_scan(
    app: FastAPI,
) -> None:
    event = _event()
    user = _user(UserRole.TEACHER)
    db = AsyncMock()
    db.get.return_value = event
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    png_bytes = _valid_png_bytes()
    body = _build_multipart_body(
        boundary=MULTIPART_BOUNDARY,
        fields={"event_id": str(event.id)},
        filename="event.png",
        content_type="image/png",
        content=png_bytes,
    )
    disconnected = asyncio.Event()
    messages: list[dict[str, object]] = []

    async def _scan_and_disconnect(
        _file: object, *, locale: str | None = None, size_bytes: int | None = None
    ) -> None:
        disconnected.set()

    async def send(message: dict[str, object]) -> None:
        messages.append(message)

    scope = _build_asgi_scope(
        path="/api/v1/events/upload_image",
        boundary=MULTIPART_BOUNDARY,
        content_length=len(body),
        host=_allowed_host(),
    )
    receive = _make_receive(body, disconnected)

    with (
        _temporary_dependency_overrides(
            app,
            {
                get_current_user_from_dishka: lambda: user,
                get_permission_checker: lambda: checker,
                get_db: lambda: db,
            },
        ),
        patch.object(
            events_api, "scan_for_malware", AsyncMock(side_effect=_scan_and_disconnect)
        ) as scan,
        patch.object(
            events_api, "save_upload", AsyncMock(return_value=EVENT_IMAGE_URL)
        ) as save,
    ):
        await app(scope, receive, send)

    status_code, _payload = _extract_response(messages)
    assert status_code == 499
    scan.assert_awaited_once()
    assert scan.await_args is not None
    assert scan.await_args.kwargs["locale"] == "en"
    assert scan.await_args.kwargs["size_bytes"] == len(png_bytes)
    save.assert_not_awaited()


@pytest.mark.asyncio
async def test_event_upload_image_asgi_saves_when_connected(app: FastAPI) -> None:
    event = _event()
    user = _user(UserRole.TEACHER)
    db = AsyncMock()
    db.get.return_value = event
    checker = MagicMock()
    checker.check_permission = AsyncMock(return_value=True)
    png_bytes = _valid_png_bytes()
    body = _build_multipart_body(
        boundary=MULTIPART_BOUNDARY,
        fields={"event_id": str(event.id)},
        filename="event.png",
        content_type="image/png",
        content=png_bytes,
    )
    disconnected = asyncio.Event()
    messages: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        messages.append(message)

    scope = _build_asgi_scope(
        path="/api/v1/events/upload_image",
        boundary=MULTIPART_BOUNDARY,
        content_length=len(body),
        host=_allowed_host(),
    )
    receive = _make_receive(body, disconnected)

    with (
        _temporary_dependency_overrides(
            app,
            {
                get_current_user_from_dishka: lambda: user,
                get_permission_checker: lambda: checker,
                get_db: lambda: db,
            },
        ),
        patch.object(events_api, "scan_for_malware", AsyncMock()) as scan,
        patch.object(
            events_api, "save_upload", AsyncMock(return_value=EVENT_IMAGE_URL)
        ) as save,
    ):
        await app(scope, receive, send)

    status_code, payload = _extract_response(messages)
    assert status_code == 200
    assert payload == {"url": EVENT_IMAGE_URL}
    scan.assert_awaited_once()
    assert scan.await_args is not None
    assert scan.await_args.kwargs["locale"] == "en"
    assert scan.await_args.kwargs["size_bytes"] == len(png_bytes)
    save.assert_awaited_once()
    assert save.await_args is not None
    assert save.await_args.args[1:3] == ("tmp/event_images", f"event_{event.id}")
    assert save.await_args.kwargs["locale"] == "en"


@pytest.mark.asyncio
async def test_news_upload_image_asgi_returns_499_on_disconnect_after_scan(
    app: FastAPI,
) -> None:
    admin = _user(UserRole.ADMIN)
    service = AsyncMock()
    png_bytes = _valid_png_bytes()
    body = _build_multipart_body(
        boundary=MULTIPART_BOUNDARY,
        fields={},
        filename="news.png",
        content_type="image/png",
        content=png_bytes,
    )
    disconnected = asyncio.Event()
    messages: list[dict[str, object]] = []

    async def _scan_and_disconnect(
        _payload: object,
        *,
        locale: str | None = None,
        size_bytes: int | None = None,
        quarantine_payload: bytes | None = None,
        quarantine_handler: object = None,
    ) -> None:
        disconnected.set()

    async def send(message: dict[str, object]) -> None:
        messages.append(message)

    scope = _build_asgi_scope(
        path="/api/v1/news/upload_image",
        boundary=MULTIPART_BOUNDARY,
        content_length=len(body),
        host=_allowed_host(),
    )
    receive = _make_receive(body, disconnected)

    with (
        _temporary_dependency_overrides(
            app,
            {get_current_admin_user_from_dishka: lambda: admin},
        ),
        dishka_overrides(app, NewsService=service),
        patch.object(
            news_api, "scan_for_malware", AsyncMock(side_effect=_scan_and_disconnect)
        ) as scan,
        patch.object(
            news_api, "save_upload", AsyncMock(return_value=NEWS_IMAGE_URL)
        ) as save,
    ):
        await app(scope, receive, send)

    status_code, _payload = _extract_response(messages)
    assert status_code == 499
    scan.assert_awaited_once()
    assert scan.await_args is not None
    assert scan.await_args.args == (png_bytes,)
    assert scan.await_args.kwargs["locale"] == "en"
    assert scan.await_args.kwargs["size_bytes"] == len(png_bytes)
    assert scan.await_args.kwargs["quarantine_payload"] == png_bytes
    assert callable(scan.await_args.kwargs["quarantine_handler"])
    save.assert_not_awaited()
    service.register_uploaded_image.assert_not_awaited()


@pytest.mark.asyncio
async def test_news_upload_image_asgi_saves_and_registers_when_connected(
    app: FastAPI,
) -> None:
    admin = _user(UserRole.ADMIN)
    service = AsyncMock()
    png_bytes = _valid_png_bytes()
    body = _build_multipart_body(
        boundary=MULTIPART_BOUNDARY,
        fields={},
        filename="news.png",
        content_type="image/png",
        content=png_bytes,
    )
    disconnected = asyncio.Event()
    messages: list[dict[str, object]] = []

    async def send(message: dict[str, object]) -> None:
        messages.append(message)

    scope = _build_asgi_scope(
        path="/api/v1/news/upload_image",
        boundary=MULTIPART_BOUNDARY,
        content_length=len(body),
        host=_allowed_host(),
    )
    receive = _make_receive(body, disconnected)

    with (
        _temporary_dependency_overrides(
            app,
            {get_current_admin_user_from_dishka: lambda: admin},
        ),
        dishka_overrides(app, NewsService=service),
        patch.object(news_api, "scan_for_malware", AsyncMock()) as scan,
        patch.object(
            news_api, "save_upload", AsyncMock(return_value=NEWS_IMAGE_URL)
        ) as save,
    ):
        await app(scope, receive, send)

    status_code, payload = _extract_response(messages)
    assert status_code == 200
    assert payload == {"url": NEWS_IMAGE_URL}
    scan.assert_awaited_once()
    assert scan.await_args is not None
    assert scan.await_args.kwargs["locale"] == "en"
    assert scan.await_args.kwargs["size_bytes"] == len(png_bytes)
    save.assert_awaited_once()
    assert save.await_args is not None
    assert save.await_args.args[1:3] == ("news_images", "news")
    assert save.await_args.kwargs["locale"] == "en"
    service.register_uploaded_image.assert_awaited_once_with(
        NEWS_IMAGE_URL, owner_user_id=admin.id
    )


def _operational_error(message: str = "registration failed") -> OperationalError:
    return OperationalError("stmt", {}, Exception(message))


def _verify_session_factory(verify_db: AsyncMock) -> MagicMock:
    ctx = MagicMock()
    ctx.__aenter__ = AsyncMock(return_value=verify_db)
    ctx.__aexit__ = AsyncMock(return_value=False)
    return MagicMock(return_value=ctx)


@pytest.mark.asyncio
async def test_upload_news_image_deletes_orphan_when_no_asset_row_exists() -> None:
    user = _user(UserRole.ADMIN)
    upload = _png_upload(_valid_png_bytes())
    error = _operational_error()
    service = AsyncMock()
    service.register_uploaded_image.side_effect = error
    verify_db = AsyncMock()
    verify_db.scalar.return_value = None
    request = _stub_request(AsyncMock(return_value=False))

    with (
        patch.object(news_api, "resolve_locale", return_value="en"),
        patch.object(news_api, "scan_for_malware", AsyncMock()),
        patch.object(news_api, "save_upload", AsyncMock(return_value=NEWS_IMAGE_URL)),
        patch(
            "app.core.database.async_session",
            _verify_session_factory(verify_db),
        ),
        patch(
            "app.utils.files.delete_static_file", new_callable=AsyncMock
        ) as delete_file,
        pytest.raises(OperationalError) as exc_info,
    ):
        await call_injected(
            news_api.upload_news_image,
            upload,
            request=request,
            user=user,
            provides={"NewsService": service},
        )

    assert exc_info.value is error
    verify_db.scalar.assert_awaited_once()
    delete_file.assert_awaited_once_with(NEWS_IMAGE_URL)


@pytest.mark.asyncio
async def test_upload_news_image_retains_file_when_asset_row_exists() -> None:
    user = _user(UserRole.ADMIN)
    upload = _png_upload(_valid_png_bytes())
    error = _operational_error("commit outcome ambiguous")
    service = AsyncMock()
    service.register_uploaded_image.side_effect = error
    verify_db = AsyncMock()
    verify_db.scalar.return_value = uuid.uuid4()
    request = _stub_request(AsyncMock(return_value=False))

    with (
        patch.object(news_api, "resolve_locale", return_value="en"),
        patch.object(news_api, "scan_for_malware", AsyncMock()),
        patch.object(news_api, "save_upload", AsyncMock(return_value=NEWS_IMAGE_URL)),
        patch(
            "app.core.database.async_session",
            _verify_session_factory(verify_db),
        ),
        patch(
            "app.utils.files.delete_static_file", new_callable=AsyncMock
        ) as delete_file,
        pytest.raises(OperationalError) as exc_info,
    ):
        await call_injected(
            news_api.upload_news_image,
            upload,
            request=request,
            user=user,
            provides={"NewsService": service},
        )

    assert exc_info.value is error
    verify_db.scalar.assert_awaited_once()
    delete_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_news_image_retains_file_when_verification_fails() -> None:
    user = _user(UserRole.ADMIN)
    upload = _png_upload(_valid_png_bytes())
    error = _operational_error()
    service = AsyncMock()
    service.register_uploaded_image.side_effect = error
    verify_db = AsyncMock()
    verify_db.scalar.side_effect = _operational_error("primary unavailable")
    request = _stub_request(AsyncMock(return_value=False))

    with (
        patch.object(news_api, "resolve_locale", return_value="en"),
        patch.object(news_api, "scan_for_malware", AsyncMock()),
        patch.object(news_api, "save_upload", AsyncMock(return_value=NEWS_IMAGE_URL)),
        patch(
            "app.core.database.async_session",
            _verify_session_factory(verify_db),
        ),
        patch(
            "app.utils.files.delete_static_file", new_callable=AsyncMock
        ) as delete_file,
        pytest.raises(OperationalError) as exc_info,
    ):
        await call_injected(
            news_api.upload_news_image,
            upload,
            request=request,
            user=user,
            provides={"NewsService": service},
        )

    assert exc_info.value is error
    verify_db.scalar.assert_awaited_once()
    delete_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_news_image_retains_file_when_session_uninitialized() -> None:
    user = _user(UserRole.ADMIN)
    upload = _png_upload(_valid_png_bytes())
    error = _operational_error()
    service = AsyncMock()
    service.register_uploaded_image.side_effect = error
    request = _stub_request(AsyncMock(return_value=False))

    with (
        patch.object(news_api, "resolve_locale", return_value="en"),
        patch.object(news_api, "scan_for_malware", AsyncMock()),
        patch.object(news_api, "save_upload", AsyncMock(return_value=NEWS_IMAGE_URL)),
        patch(
            "app.core.database.async_session",
            side_effect=RuntimeError("not initialized"),
        ),
        patch(
            "app.utils.files.delete_static_file", new_callable=AsyncMock
        ) as delete_file,
        pytest.raises(OperationalError) as exc_info,
    ):
        await call_injected(
            news_api.upload_news_image,
            upload,
            request=request,
            user=user,
            provides={"NewsService": service},
        )

    assert exc_info.value is error
    delete_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_upload_news_image_preserves_error_when_orphan_delete_fails() -> None:
    user = _user(UserRole.ADMIN)
    upload = _png_upload(_valid_png_bytes())
    error = _operational_error()
    service = AsyncMock()
    service.register_uploaded_image.side_effect = error
    verify_db = AsyncMock()
    verify_db.scalar.return_value = None
    request = _stub_request(AsyncMock(return_value=False))

    with (
        patch.object(news_api, "resolve_locale", return_value="en"),
        patch.object(news_api, "scan_for_malware", AsyncMock()),
        patch.object(news_api, "save_upload", AsyncMock(return_value=NEWS_IMAGE_URL)),
        patch(
            "app.core.database.async_session",
            _verify_session_factory(verify_db),
        ),
        patch(
            "app.utils.files.delete_static_file",
            new_callable=AsyncMock,
            side_effect=OSError("disk busy"),
        ) as delete_file,
        pytest.raises(OperationalError) as exc_info,
    ):
        await call_injected(
            news_api.upload_news_image,
            upload,
            request=request,
            user=user,
            provides={"NewsService": service},
        )

    assert exc_info.value is error
    verify_db.scalar.assert_awaited_once()
    delete_file.assert_awaited_once_with(NEWS_IMAGE_URL)


@pytest.mark.asyncio
async def test_upload_news_image_retains_noncanonical_url_without_db_check() -> None:
    user = _user(UserRole.ADMIN)
    upload = _png_upload(_valid_png_bytes())
    error = _operational_error()
    service = AsyncMock()
    service.register_uploaded_image.side_effect = error
    request = _stub_request(AsyncMock(return_value=False))
    legacy_url = "/static/news_images/legacy.jpg"

    with (
        patch.object(news_api, "resolve_locale", return_value="en"),
        patch.object(news_api, "scan_for_malware", AsyncMock()),
        patch.object(news_api, "save_upload", AsyncMock(return_value=legacy_url)),
        patch("app.core.database.async_session") as session_factory,
        patch(
            "app.utils.files.delete_static_file", new_callable=AsyncMock
        ) as delete_file,
        pytest.raises(OperationalError) as exc_info,
    ):
        await call_injected(
            news_api.upload_news_image,
            upload,
            request=request,
            user=user,
            provides={"NewsService": service},
        )

    assert exc_info.value is error
    session_factory.assert_not_called()
    delete_file.assert_not_awaited()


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
async def test_news_upload_image_rejects_oversized_or_invalid_image_before_scan(
    app: FastAPI,
    filename: str,
    content_type: str,
    payload: bytes,
    expected_status: int,
) -> None:
    admin = _user(UserRole.ADMIN)
    service = AsyncMock()
    body = _build_multipart_body(
        boundary=MULTIPART_BOUNDARY,
        fields={},
        filename=filename,
        content_type=content_type,
        content=payload,
    )
    disconnected = asyncio.Event()
    messages: list[dict[str, object]] = []
    scan = AsyncMock()

    async def send(message: dict[str, object]) -> None:
        messages.append(message)

    scope = _build_asgi_scope(
        path="/api/v1/news/upload_image",
        boundary=MULTIPART_BOUNDARY,
        content_length=len(body),
        host=_allowed_host(),
    )
    receive = _make_receive(body, disconnected)

    with (
        _temporary_dependency_overrides(
            app,
            {get_current_admin_user_from_dishka: lambda: admin},
        ),
        dishka_overrides(app, NewsService=service),
        patch.object(news_api, "scan_for_malware", scan),
        patch.object(file_utils, "scan_for_malware", scan),
    ):
        await app(scope, receive, send)

    status_code, _payload = _extract_response(messages)
    assert status_code == expected_status
    scan.assert_not_awaited()
    service.register_uploaded_image.assert_not_awaited()


@pytest.mark.asyncio
async def test_news_upload_image_quarantines_infected_valid_image(
    app: FastAPI,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    admin = _user(UserRole.ADMIN)
    service = AsyncMock()
    png_bytes = _valid_png_bytes()
    body = _build_multipart_body(
        boundary=MULTIPART_BOUNDARY,
        fields={},
        filename="news.png",
        content_type="image/png",
        content=png_bytes,
    )
    disconnected = asyncio.Event()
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

    scope = _build_asgi_scope(
        path="/api/v1/news/upload_image",
        boundary=MULTIPART_BOUNDARY,
        content_length=len(body),
        host=_allowed_host(),
    )
    receive = _make_receive(body, disconnected)

    with (
        _temporary_dependency_overrides(
            app,
            {get_current_admin_user_from_dishka: lambda: admin},
        ),
        dishka_overrides(app, NewsService=service),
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
            news_api, "save_upload", AsyncMock(return_value=NEWS_IMAGE_URL)
        ) as save,
    ):
        await app(scope, receive, send)

    status_code, _payload = _extract_response(messages)
    assert status_code == 400
    quarantine.assert_awaited_once()
    assert quarantine.await_args is not None
    assert quarantine.await_args.args == (png_bytes,)
    assert quarantine.await_args.kwargs["subdir"] == "news_images"
    assert quarantine.await_args.kwargs["prefix"] == "news"
    assert quarantine.await_args.kwargs["reason"] == "signature-Eicar-Test-Signature"
    save.assert_not_awaited()
    service.register_uploaded_image.assert_not_awaited()
