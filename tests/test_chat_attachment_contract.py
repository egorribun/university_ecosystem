"""The frontend attachment picker mirrors the backend chat attachment policy."""

from __future__ import annotations

import re
from pathlib import Path

from app.core.config.base import _coerce_str_list
from app.core.config.storage import StorageSettings

LIMITS = (
    Path(__file__).resolve().parents[1]
    / "frontend/src/api/schemas/chatAttachmentLimits.ts"
)


def _ts_string_array(name: str) -> list[str]:
    match = re.search(rf"export const {name} = \[(.*?)\] as const", _source(), re.S)
    assert match is not None, name
    return re.findall(r'"([^"]+)"', match.group(1))


def _ts_number(name: str) -> int:
    match = re.search(rf"export const {name} = (\d+) as const", _source())
    assert match is not None, name
    return int(match.group(1))


def _source() -> str:
    return LIMITS.read_text(encoding="utf-8")


def test_picker_allowlist_matches_the_backend_defaults() -> None:
    settings = StorageSettings(_allow_missing=True)

    assert _ts_string_array("CHAT_ATTACHMENT_ALLOWED_EXTENSIONS") == _coerce_str_list(
        settings.chat_attachment_allowed_extensions
    )
    assert _ts_string_array("CHAT_ATTACHMENT_ALLOWED_MIME_TYPES") == _coerce_str_list(
        settings.chat_attachment_allowed_mime_types
    )


def test_picker_size_and_count_limits_match_the_backend_defaults() -> None:
    settings = StorageSettings(_allow_missing=True)

    assert _ts_number("CHAT_ATTACHMENT_MAX_FILES") == settings.chat_attachment_max_files
    assert (
        _ts_number("CHAT_ATTACHMENT_MAX_FILE_BYTES")
        == settings.chat_attachment_max_size_bytes
    )
    assert (
        _ts_number("CHAT_ATTACHMENT_MAX_TOTAL_BYTES")
        == settings.chat_attachment_max_total_bytes
    )
