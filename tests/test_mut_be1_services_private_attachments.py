"""Mutant-killing behaviour tests for app/services/private_attachments.py."""

from __future__ import annotations

from app.services.private_attachments import (
    _path_segments,
    is_private_attachment_path,
    private_attachment_filename,
    private_attachment_response,
)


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
