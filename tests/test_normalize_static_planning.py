"""Rename planning and rollback of the static file normalisation command."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.management.normalize_static import (
    _apply_planned_renames,
    _normalize_path,
    _plan_renames,
    _PlannedRename,
)


def test_normalize_path_preserves_multi_underscore_remainder(tmp_path: Path) -> None:
    avatars = tmp_path / "avatars"
    avatars.mkdir()
    source = avatars / "Bad Name_Keep_Part.png"
    source.write_bytes(b"avatar")

    result = _normalize_path(source)

    assert result == (
        avatars / "bad-name_Keep_Part.png",
        "/static/avatars/bad-name_Keep_Part.png",
    )


def test_normalize_path_collision_probes_distinct_candidates(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    avatars = tmp_path / "avatars"
    avatars.mkdir()
    source = avatars / "Unsafe  file.png"
    source.write_bytes(b"source")
    (avatars / "unsafe-file.png").write_bytes(b"first")
    (avatars / "unsafe-file-1.png").write_bytes(b"second")

    real_exists = Path.exists
    probed: set[Path] = set()

    def _tracking_exists(self: Path) -> bool:
        if self.parent == avatars:
            assert self not in probed, f"Candidate path probed repeatedly: {self.name}"
            probed.add(self)
        return real_exists(self)

    monkeypatch.setattr(Path, "exists", _tracking_exists)

    result = _normalize_path(source)

    assert result == (
        avatars / "unsafe-file-2.png",
        "/static/avatars/unsafe-file-2.png",
    )
    assert probed == {
        avatars / "unsafe-file.png",
        avatars / "unsafe-file-1.png",
        avatars / "unsafe-file-2.png",
    }


def test_plan_renames_continues_past_missing_and_safe_entries_and_reserves_targets(
    tmp_path: Path,
) -> None:
    covers = tmp_path / "covers"
    covers.mkdir()
    cover = covers / "Bad Cover.png"
    cover.write_bytes(b"cover")

    missing_avatars_plans = _plan_renames(tmp_path)
    assert missing_avatars_plans == [
        _PlannedRename(
            source=cover,
            target=covers / "bad-cover.png",
            subdir="covers",
            old_url="/static/covers/Bad Cover.png",
            new_url="/static/covers/bad-cover.png",
        )
    ]

    avatars = tmp_path / "avatars"
    avatars.mkdir()
    (avatars / "0_safe.png").write_bytes(b"safe")
    first = avatars / "Bad  Name_1.png"
    first.write_bytes(b"first")
    second = avatars / "Bad Name_1.png"
    second.write_bytes(b"second")

    plans = _plan_renames(tmp_path)
    assert plans == [
        _PlannedRename(
            source=first,
            target=avatars / "bad-name_1.png",
            subdir="avatars",
            old_url="/static/avatars/Bad  Name_1.png",
            new_url="/static/avatars/bad-name_1.png",
        ),
        _PlannedRename(
            source=second,
            target=avatars / "bad-name_1-1.png",
            subdir="avatars",
            old_url="/static/avatars/Bad Name_1.png",
            new_url="/static/avatars/bad-name_1-1.png",
        ),
        _PlannedRename(
            source=cover,
            target=covers / "bad-cover.png",
            subdir="covers",
            old_url="/static/covers/Bad Cover.png",
            new_url="/static/covers/bad-cover.png",
        ),
    ]


def test_apply_planned_renames_creates_nested_parent(
    tmp_path: Path,
) -> None:
    source = tmp_path / "src" / "Old Name.png"
    source.parent.mkdir()
    source.write_bytes(b"img")
    target = tmp_path / "nested" / "deep" / "avatars" / "old-name.png"
    plan = _PlannedRename(
        source=source,
        target=target,
        subdir="avatars",
        old_url="/static/avatars/Old Name.png",
        new_url="/static/avatars/old-name.png",
    )

    avatars, covers, completed = _apply_planned_renames([plan])

    assert target.read_bytes() == b"img"
    assert not source.exists()
    assert avatars == {"/static/avatars/Old Name.png": "/static/avatars/old-name.png"}
    assert covers == {}
    assert completed == [(source, target)]
