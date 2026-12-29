"""Behaviour checks for backup restore bucket guards and same-second naming."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from pathlib import Path

import pytest

from scripts import backup_agent as agent
from tests.test_backup_agent import Stack, _stamped

_NOON = int(datetime(2026, 12, 22, 12, 0, tzinfo=UTC).timestamp())


@pytest.fixture
def backup_stack(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Stack:
    return Stack(tmp_path, monkeypatch)


def test_same_second_snapshot_without_offhost_avoids_last_success_manifest_name(
    backup_stack: Stack, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = backup_stack.config(offhost=False)
    assert config.offhost is None
    _stamped(monkeypatch, _NOON)

    backup_stack.source.put("a", b"first")
    asyncio.run(agent.snapshot_files(config))
    (first_name,) = backup_stack.manifests()

    (backup_stack.files / "manifests" / first_name).unlink()
    assert (backup_stack.files / ".last-success-files").is_file()

    backup_stack.source.put("a", b"second")
    asyncio.run(agent.snapshot_files(config))
    (second_name,) = backup_stack.manifests()

    assert second_name != first_name
    assert second_name.endswith("-2.json")
