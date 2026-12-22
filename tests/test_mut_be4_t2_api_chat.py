"""Mutation-closure tests for chat attachment URL ownership matching."""

from __future__ import annotations

import uuid

from app.api.chat import _chat_attachment_url_matches_resource


def test_flat_attachment_url_requires_exact_filename_match() -> None:
    chat_id = uuid.UUID("11111111-1111-4111-8111-111111111111")
    expected_filename = f"chat_{chat_id}_{'a' * 32}.pdf"
    other_filename = f"chat_{chat_id}_{'b' * 32}.pdf"

    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/{expected_filename}",
            chat_id,
            expected_filename,
        )
        is True
    )
    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/{other_filename}",
            chat_id,
            expected_filename,
        )
        is False
    )
    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/{expected_filename}/nested",
            chat_id,
            expected_filename,
        )
        is False
    )
    assert (
        _chat_attachment_url_matches_resource(
            "/static/chat_uploads",
            chat_id,
            expected_filename,
        )
        is False
    )


def test_hierarchical_attachment_url_requires_exact_filename_match() -> None:
    chat_id = uuid.UUID("22222222-2222-4222-8222-222222222222")
    filename = "report.pdf"

    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/chat_{chat_id}/{filename}",
            chat_id,
            filename,
        )
        is True
    )
    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/chat_{chat_id}/other.pdf",
            chat_id,
            filename,
        )
        is False
    )
    assert (
        _chat_attachment_url_matches_resource(
            f"/static/chat_uploads/chat_{chat_id}/{filename}/nested",
            chat_id,
            filename,
        )
        is False
    )
