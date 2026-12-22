"""Behaviour tests for surviving mutants in ``app.api.health``."""

from __future__ import annotations

import pytest

from app.api.health import _lightweight_storage_probe


class _RecordingStorage:
    def __init__(self) -> None:
        self.checked_paths: list[str] = []

    async def save_file(
        self,
        relative_path: str,
        data: bytes,
        *,
        content_type: str | None = None,
        cache_control: str | None = None,
    ) -> str:
        return f"/{relative_path}"

    async def delete_file(self, file_url: str) -> None:
        return None

    async def exists(self, file_url_or_path: str) -> bool:
        self.checked_paths.append(file_url_or_path)
        return file_url_or_path == "/"

    async def read_file(
        self, file_url_or_path: str, *, max_bytes: int | None = None
    ) -> bytes:
        return b""


@pytest.mark.asyncio
async def test_lightweight_storage_probe_checks_root_path_on_generic_backend() -> None:
    backend = _RecordingStorage()

    result = await _lightweight_storage_probe(backend)

    assert result == "ok"
    assert backend.checked_paths == ["/"]
