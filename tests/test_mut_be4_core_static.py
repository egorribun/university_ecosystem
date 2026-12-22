"""Mutation tests for app.core.static."""

from __future__ import annotations

from app.core.static import is_private_static_path


def test_is_private_static_path_does_not_strip_leading_whitespace() -> None:
    assert is_private_static_path(" chat_uploads/chat_1/file.txt") is False
    assert is_private_static_path("/chat_uploads/chat_1/file.txt") is True
