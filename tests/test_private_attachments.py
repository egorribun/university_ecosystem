from __future__ import annotations

import asyncio
from datetime import datetime
from types import SimpleNamespace
from typing import Any
from uuid import UUID, uuid4

import pytest
from starlette.responses import Response

from app.api.ws.serializers import serialize_message
from app.core import static as static_module
from app.core.static import PublicStaticFiles, is_private_static_path
from app.schemas.chat import AttachmentResponse, MessageResponse
from app.schemas.schemas import EventFileOut
from app.services import private_attachments as private_attachments_module
from app.services.private_attachments import (
    _path_segments,
    is_private_attachment_path,
    private_attachment_filename,
    private_attachment_response,
    private_attachment_storage_key,
    private_attachment_url,
)


def test_private_attachment_urls_cover_local_s3_and_legacy_values() -> None:
    chat_id = uuid4()
    event_id = uuid4()
    chat_flat = (
        f"/static/chat_uploads/chat_{chat_id}_0123456789abcdef0123456789abcdef.pdf"
    )
    event_flat = (
        f"https://cdn.example/event_files/event_{event_id}_"
        "fedcba9876543210fedcba9876543210.docx"
    )
    chat_flat_name = chat_flat.rsplit("/", 1)[-1]
    event_flat_name = event_flat.rsplit("/", 1)[-1]
    assert private_attachment_filename(chat_flat, "chat") == chat_flat_name
    assert (
        private_attachment_url("chat", chat_id, chat_flat)
        == f"/api/v1/chats/{chat_id}/attachments/{chat_flat_name}"
    )
    assert private_attachment_filename(event_flat, "event") == event_flat_name
    assert (
        private_attachment_filename(
            f"/static/chat_uploads/chat_{chat_id}/report.pdf", "chat"
        )
        == "report.pdf"
    )
    assert (
        private_attachment_filename(
            f"https://cdn.example/event_files/event_{event_id}/agenda.docx?download=1",
            "event",
        )
        == "agenda.docx"
    )
    # Raw storage paths may contain a query suffix too.  Only the first
    # delimiter belongs to the URL grammar; a second delimiter must not leak
    # into the validated filename or weaken the private-path classification.
    raw_query_path = f"chat_uploads/chat_{chat_id}/report.pdf?download=1?redirect=0"
    assert private_attachment_filename(raw_query_path, "chat") == "report.pdf"
    assert (
        private_attachment_url(
            "chat", chat_id, f"/static/chat_uploads/chat_{chat_id}/report.pdf"
        )
        == f"/api/v1/chats/{chat_id}/attachments/report.pdf"
    )
    assert (
        private_attachment_url(
            "event",
            event_id,
            f"https://cdn.example/event_files/event_{event_id}/agenda.docx",
        )
        == f"/api/v1/events/{event_id}/files/agenda.docx"
    )
    assert private_attachment_url("chat", chat_id, "/static/avatars/avatar.png") == (
        "/static/avatars/avatar.png"
    )
    assert (
        private_attachment_url(
            "chat", chat_id, f"/api/v1/chats/{chat_id}/attachments/report.pdf"
        )
        == f"/api/v1/chats/{chat_id}/attachments/report.pdf"
    )
    assert (
        private_attachment_url(
            "chat", chat_id, f"/static/event_files/event_{event_id}/agenda.docx"
        )
        == ""
    )
    assert is_private_attachment_path("chat_uploads/chat_id/report.pdf")
    assert is_private_attachment_path("%2563hat_uploads%2Fchat_id%2Freport.pdf")
    # A protocol-relative URL whose host merely resembles the protected
    # prefix must not be classified as a private storage path.  Only the URL
    # path is security-relevant; treating the authority as a path segment
    # would incorrectly route a public resource through the private handler.
    assert not is_private_attachment_path("//chat_uploads/public.txt")
    assert not is_private_attachment_path("avatars/avatar.png")


def test_private_attachment_helpers_fail_closed_for_invalid_paths() -> None:
    attachment_id = uuid4()
    assert private_attachment_filename("", "chat") is None
    assert (
        private_attachment_filename(
            f"/static/chat_uploads/chat_{attachment_id}/bad%2Fname.pdf", "chat"
        )
        is None
    )
    assert (
        private_attachment_filename(
            f"/static/chat_uploads/other_{attachment_id}/file.pdf", "chat"
        )
        is None
    )
    # A flat key under the protected prefix must match the generated-key
    # contract; otherwise it must not be exposed as a downloadable filename.
    assert (
        private_attachment_filename(
            "/static/chat_uploads/not-a-valid-flat-name.pdf", "chat"
        )
        is None
    )
    # The hierarchical compatibility path must reject an invalid resource id
    # instead of treating a user-controlled key as a valid private attachment.
    assert (
        private_attachment_filename("/static/chat_uploads/chat_bad!id/file.pdf", "chat")
        is None
    )
    assert (
        private_attachment_filename(
            f"/static/chat_uploads/chat_{attachment_id}/bad file.pdf", "chat"
        )
        is None
    )
    assert (
        private_attachment_url(
            "event", attachment_id, "/static/event_files/event_id/../../secret"
        )
        == ""
    )
    with pytest.raises(ValueError):
        private_attachment_url(
            "chat", "../escape", "/static/chat_uploads/chat_x/file.txt"
        )
    assert private_attachment_storage_key("chat", attachment_id, "file.txt") == (
        f"chat_uploads/chat_{attachment_id}/file.txt"
    )
    assert private_attachment_storage_key("event", 42, "agenda.pdf") == (
        "event_files/event_42/agenda.pdf"
    )
    with pytest.raises(ValueError, match=r"^Invalid attachment filename$"):
        private_attachment_storage_key("chat", "x", "../file.txt")
    with pytest.raises(ValueError, match=r"^Invalid attachment resource id$"):
        private_attachment_storage_key("chat", ".", "file.txt")
    for resource_id, filename in (
        ("../x", "file.txt"),
        (".", "file.txt"),
        ("x", "../file.txt"),
        ("x", ""),
        ("x", "a/b"),
    ):
        with pytest.raises(ValueError):
            private_attachment_storage_key("chat", resource_id, filename)


@pytest.mark.parametrize("storage_url", ["", None, 0, False])
def test_path_segments_treat_every_empty_storage_value_as_no_path(
    storage_url: object,
) -> None:
    """A missing storage value must yield no segments, never a literal one.

    ``private_attachment_url`` classifies a value by whether any segment names
    a private prefix, so inventing a segment for an absent URL would change
    that classification.
    """

    assert _path_segments(storage_url) == []  # type: ignore[arg-type]
    assert private_attachment_filename(storage_url, "chat") is None  # type: ignore[arg-type]
    # Nothing was classified as private, so the compatibility path returns the
    # caller's value untouched rather than inventing a download URL.
    assert private_attachment_url("chat", uuid4(), storage_url) is storage_url  # type: ignore[arg-type]


def test_path_segments_normalize_backslash_separators_before_splitting(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Windows-style separators must split into segments like forward slashes.

    ``is_private_attachment_path`` and the download URL builder both decide on
    whole segments, so a path that keeps its backslashes would read as a single
    opaque segment and escape the private-prefix classification entirely.
    """

    real_unquote = private_attachments_module.unquote
    decode_calls = 0

    def bounded_unquote(value: str) -> str:
        nonlocal decode_calls
        decode_calls += 1
        if decode_calls > 8:
            raise AssertionError("Private attachment URL decoding did not converge")
        return real_unquote(value)

    monkeypatch.setattr(private_attachments_module, "unquote", bounded_unquote)

    assert _path_segments("chat_uploads\\chat_7\\report.pdf") == [
        "chat_uploads",
        "chat_7",
        "report.pdf",
    ]
    assert _path_segments("/static\\event_files\\agenda.pdf") == [
        "static",
        "event_files",
        "agenda.pdf",
    ]
    # Mixed separators normalize to the same segment list.
    assert _path_segments("/static/chat_uploads\\chat_7/report.pdf") == [
        "static",
        "chat_uploads",
        "chat_7",
        "report.pdf",
    ]
    # The classification that depends on it follows.
    assert is_private_attachment_path("/static\\chat_uploads\\chat_7\\report.pdf")


async def _capture_http_response(
    response: Response,
) -> tuple[int, dict[str, str], bytes]:
    messages: list[dict[str, Any]] = []

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: dict[str, Any]) -> None:
        messages.append(message)

    await response({"type": "http"}, receive, send)
    start = next(
        message for message in messages if message["type"] == "http.response.start"
    )
    headers = {
        name.decode("latin-1").lower(): value.decode("latin-1")
        for name, value in start["headers"]
    }
    body = b"".join(
        message.get("body", b"")
        for message in messages
        if message["type"] == "http.response.body"
    )
    return start["status"], headers, body


@pytest.mark.parametrize(
    ("filename", "expected_content_type", "expected_disposition"),
    [
        ("photo.jpg", "image/jpeg", "inline"),
        ("photo.jpeg", "image/jpeg", "inline"),
        ("photo.png", "image/png", "inline"),
        ("photo.webp", "image/webp", "inline"),
        ("photo.gif", "image/gif", "inline"),
        ("report.pdf", "application/pdf", "attachment"),
        ("notes.txt", "text/plain; charset=utf-8", "attachment"),
        ("page.html", "text/html; charset=utf-8", "attachment"),
        ("diagram.svg", "image/svg+xml", "attachment"),
        ("archive.unknownextension", "application/octet-stream", "attachment"),
    ],
)
def test_private_attachment_response_sends_safe_http_headers(
    filename: str, expected_content_type: str, expected_disposition: str
) -> None:
    status, headers, body = asyncio.run(
        _capture_http_response(
            private_attachment_response(b"attachment bytes", filename)
        )
    )

    assert status == 200
    assert headers["content-type"] == expected_content_type
    assert headers["content-disposition"] == (
        f'{expected_disposition}; filename="{filename}"'
    )
    assert headers["cache-control"] == "private, no-store"
    assert headers["x-content-type-options"] == "nosniff"
    assert body == b"attachment bytes"


def test_static_private_path_selector_and_blocked_response() -> None:
    assert is_private_static_path("/static/chat_uploads/chat_x/file.txt")
    assert is_private_static_path(r"chat_uploads\chat_x\file.txt")
    assert is_private_static_path("event_files/event_x/file.txt")
    assert is_private_static_path("/static/%2571uarantine/news_images/rejected.bin")
    assert is_private_static_path("/static/%2563hat_uploads/chat_x/file.txt")
    assert is_private_static_path("foo/../chat_uploads/chat_x/file.txt")
    assert is_private_static_path("/static/foo/%252e%252e/event_files/event_x/file.txt")
    # Only leading slashes are ignored; arbitrary leading ``X`` characters
    # must not be stripped as a side effect of path normalization.
    assert not is_private_static_path("Xchat_uploads/chat_x/file.txt")
    assert not is_private_static_path("/static/avatars/avatar.png")

    static = PublicStaticFiles(directory=".")
    response = __import__("asyncio").run(
        static.get_response("chat_uploads/chat_x/file.txt", {"type": "http"})
    )
    assert response.status_code == 404
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-content-type-options"] == "nosniff"


def test_static_path_classifier_handles_empty_path() -> None:
    assert not is_private_static_path("")


def test_static_path_cannot_escape_and_reenter_private_prefix(tmp_path) -> None:
    static_root = tmp_path / "static"
    private_file = static_root / "chat_uploads" / "chat_x" / "secret.txt"
    private_file.parent.mkdir(parents=True)
    private_file.write_text("secret", encoding="utf-8")
    static = PublicStaticFiles(directory=str(static_root))

    response = __import__("asyncio").run(
        static.get_response(
            "../static/chat_uploads/chat_x/secret.txt",
            {
                "type": "http",
                "method": "GET",
                "path": "/../static/chat_uploads/chat_x/secret.txt",
                "headers": [],
            },
        )
    )

    assert response.status_code == 404
    assert response.headers["cache-control"] == "no-store"


def test_private_static_response_uses_canonical_security_header_names(
    monkeypatch,
) -> None:
    captured: dict[str, object] = {}

    def fake_response(*, status_code: int, headers: dict[str, str]):
        captured["status_code"] = status_code
        captured["headers"] = headers
        return object()

    monkeypatch.setattr(static_module, "Response", fake_response)
    response = __import__("asyncio").run(
        PublicStaticFiles(directory=".").get_response(
            "chat_uploads/chat_x/file.txt", {"type": "http"}
        )
    )

    assert response is not None
    assert captured == {
        "status_code": 404,
        "headers": {
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    }


def test_public_static_files_delegate_to_starlette(tmp_path) -> None:
    public_file = tmp_path / "public.txt"
    public_file.write_text("public", encoding="utf-8")
    static = PublicStaticFiles(directory=str(tmp_path))

    response = __import__("asyncio").run(
        static.get_response(
            "public.txt",
            {"type": "http", "method": "GET", "path": "/public.txt", "headers": []},
        )
    )

    assert response.status_code == 200
    assert response.headers["content-length"] == "6"
    assert response.path == str(public_file)


def test_uuid_type_is_supported_without_string_coercion() -> None:
    value = UUID(str(uuid4()))
    assert private_attachment_storage_key("chat", value, "x.bin").startswith(
        "chat_uploads/chat_"
    )


def test_rest_and_websocket_serializers_publish_private_api_urls() -> None:
    chat_id = uuid4()
    message_id = uuid4()
    attachment_id = uuid4()
    raw_url = f"/static/chat_uploads/chat_{chat_id}/photo.png"
    attachment = AttachmentResponse(
        id=attachment_id,
        url=raw_url,
        file_type="image",
        filename="photo.png",
        size=3,
    )
    response = MessageResponse(
        id=message_id,
        chat_id=chat_id,
        sender_id=uuid4(),
        content="hello",
        created_at=datetime.now(),
        read_status=False,
        attachments=[attachment],
    )
    expected = f"/api/v1/chats/{chat_id}/attachments/photo.png"
    assert response.attachments[0].url == expected

    orm_message = SimpleNamespace(
        id=message_id,
        chat_id=chat_id,
        sender_id=response.sender_id,
        content="hello",
        created_at=datetime.now(),
        read_status=False,
        read_at=None,
        edited_at=None,
        deleted_at=None,
        sender=None,
        attachments=[
            SimpleNamespace(
                id=attachment_id,
                url=raw_url,
                file_type="image",
                filename="photo.png",
                size=3,
            )
        ],
        forwarded_from_name=None,
    )
    wire = serialize_message(orm_message)
    assert wire["attachments"][0]["url"] == expected

    event_file = EventFileOut(
        id=uuid4(),
        event_id=chat_id,
        file_url=f"/static/event_files/event_{chat_id}/agenda.pdf",
    )
    assert event_file.file_url == f"/api/v1/events/{chat_id}/files/agenda.pdf"


def test_path_segments_returns_empty_for_blank_input() -> None:
    assert _path_segments("") == []
    assert _path_segments("   ") == []


def test_path_segments_and_helpers_normalize_backslashes() -> None:
    raw = "chat_uploads\\chat_room-1\\report.pdf"
    encoded = "chat_uploads%5Cchat_room-1%5Creport.pdf"
    expected = ["chat_uploads", "chat_room-1", "report.pdf"]

    assert _path_segments(raw) == expected
    assert _path_segments(encoded) == expected
    assert is_private_attachment_path(raw) is True
    assert is_private_attachment_path(encoded) is True
    assert private_attachment_filename(raw, "chat") == "report.pdf"
    assert private_attachment_filename(encoded, "chat") == "report.pdf"


def test_private_attachment_response_defaults_to_octet_stream_attachment() -> None:
    response = private_attachment_response(b"payload", "attachment-without-ext")

    assert response.media_type == "application/octet-stream"
    assert response.headers["content-type"] == "application/octet-stream"
    assert (
        response.headers["content-disposition"]
        == 'attachment; filename="attachment-without-ext"'
    )
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.body == b"payload"


def test_private_attachment_response_forces_attachment_for_svg() -> None:
    response = private_attachment_response(b"<svg/>", "vector.svg")

    assert (
        response.headers["content-disposition"] == 'attachment; filename="vector.svg"'
    )
    assert response.headers["x-content-type-options"] == "nosniff"


def test_an_encoded_leading_slash_does_not_hide_a_private_folder() -> None:
    assert is_private_static_path("%2Fchat_uploads/chat_x/file.txt")
    # A space is part of the folder name: this is another, public folder.
    assert not is_private_static_path(" chat_uploads/chat_x/file.txt")
