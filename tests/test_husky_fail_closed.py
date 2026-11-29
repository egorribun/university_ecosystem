import os
import stat
from pathlib import Path

import pytest

from scripts.check_no_python2_except import _run_git


def test_pre_commit_aborts_when_lint_staged_fails() -> None:
    hook = Path(".husky/pre-commit").read_text(encoding="utf-8")
    lines = hook.splitlines()

    assert lines[0] == "#!/usr/bin/env sh"
    assert lines[1] == "set -eu"
    assert hook.index("set -eu") < hook.index("npm --prefix frontend run lint-staged")


def test_pre_commit_finds_locked_windows_virtualenv_executable() -> None:
    hook = Path(".husky/pre-commit").read_text(encoding="utf-8")

    assert "elif [ -x .venv/Scripts/pre-commit.exe ]; then" in hook
    assert "  ./.venv/Scripts/pre-commit.exe run --hook-stage pre-commit" in hook


def _pre_commit_is_executable(root: Path) -> bool:
    hook = ".husky/pre-commit"
    if (root / ".git").exists():
        staged = _run_git(
            ["ls-files", "--stage", "--", hook], cwd=root, output_limit=4096
        )
        return staged.startswith(b"100755 ")
    # Dockerfile.test and mutmut copy the hook without the Git index.
    return bool((root / hook).stat().st_mode & stat.S_IXUSR)


def test_pre_commit_is_executable() -> None:
    assert _pre_commit_is_executable(Path(".")), ".husky/pre-commit must be executable"


@pytest.mark.parametrize(
    ("mode", "expected"), [(b"100755", True), (b"100644", False), (b"", False)]
)
def test_pre_commit_checks_the_checkout_index(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, mode: bytes, expected: bool
) -> None:
    (tmp_path / ".git").touch()

    def run_git(args: list[str], *, cwd: Path | None, output_limit: int) -> bytes:
        assert args == ["ls-files", "--stage", "--", ".husky/pre-commit"]
        assert cwd == tmp_path
        assert output_limit == 4096
        return mode + b" synthetic\n" if mode else b""

    monkeypatch.setitem(globals(), "_run_git", run_git)
    assert _pre_commit_is_executable(tmp_path) is expected


@pytest.mark.parametrize(("mode", "expected"), [(0o755, True), (0o644, False)])
def test_pre_commit_checks_the_copied_file_mode(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, mode: int, expected: bool
) -> None:
    hook = tmp_path / ".husky" / "pre-commit"
    hook.parent.mkdir()
    hook.touch()
    real_stat = Path.stat

    def file_stat(path: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        result = real_stat(path, follow_symlinks=follow_symlinks)
        if path == hook:
            return os.stat_result((stat.S_IFREG | mode, *result[1:]))
        return result

    monkeypatch.setattr(Path, "stat", file_stat)
    assert _pre_commit_is_executable(tmp_path) is expected
