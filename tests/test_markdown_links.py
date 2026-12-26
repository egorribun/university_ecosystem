"""Keep current authored Markdown links resolvable and test checker behavior.

The unit tests pin ``scripts/docs/check_markdown_links.py`` behavior. Legacy
archives have been retired from the working tree. Archive inclusion remains a
diagnostic mode for restored snapshots, covered by a temporary-directory test
rather than a repository-specific allowlist.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from scripts.docs.check_markdown_links import (
    find_missing,
    github_slug,
    heading_anchors,
    main,
    tracked_markdown,
    tracked_targets,
)

ROOT = Path(__file__).resolve().parents[1]


def test_find_missing_reports_relative_file_target(tmp_path: Path) -> None:
    document = tmp_path / "README.md"
    document.write_text("[missing](docs/missing.md)\n", encoding="utf-8")

    assert find_missing(tmp_path, [document]) == ["README.md:1 -> docs/missing.md"]


def test_find_missing_accepts_existing_files_and_external_links(tmp_path: Path) -> None:
    target = tmp_path / "docs" / "guide.md"
    target.parent.mkdir()
    target.write_text("# Guide\n\n## Setup\n", encoding="utf-8")
    document = tmp_path / "README.md"
    document.write_text(
        "[guide](docs/guide.md#setup)\n[site](https://example.test/docs)\n",
        encoding="utf-8",
    )

    assert find_missing(tmp_path, [document]) == []


def test_find_missing_handles_reference_and_html_links(tmp_path: Path) -> None:
    target = tmp_path / "CONTRIBUTING.md"
    target.write_text("# Contributing\n", encoding="utf-8")
    document = tmp_path / "README.md"
    document.write_text(
        "[contributing]: CONTRIBUTING.md\n"
        '<a href="LICENSE">license</a> <img src="logo.svg">\n',
        encoding="utf-8",
    )

    assert find_missing(tmp_path, [document]) == [
        "README.md:2 -> LICENSE",
        "README.md:2 -> logo.svg",
    ]


def test_find_missing_can_include_archived_documents(tmp_path: Path) -> None:
    target = tmp_path / "frontend" / "src" / "main.tsx"
    target.parent.mkdir(parents=True)
    target.write_text("export {};\n", encoding="utf-8")
    document = tmp_path / "docs" / "audits" / "archive" / "AUDIT.md"
    document.parent.mkdir(parents=True)
    document.write_text(
        "[source](../../../frontend/src/main.tsx)\n[gone](../../../gone.md)\n",
        encoding="utf-8",
    )

    assert find_missing(tmp_path, [document]) == []
    assert find_missing(tmp_path, [document], include_archives=True) == [
        "docs/audits/archive/AUDIT.md:2 -> ../../../gone.md"
    ]


def test_find_missing_ignores_links_in_code_and_comments(tmp_path: Path) -> None:
    document = tmp_path / "README.md"
    document.write_text(
        "The prose mentions `[link](missing-in-example.md)` as syntax.\n"
        "~~~markdown\n[fenced](missing-in-fence.md)\n```\n~~~\n"
        "<!-- [commented](missing-in-comment.md) -->\n"
        "The real link is [missing](missing.md).\n",
        encoding="utf-8",
    )

    assert find_missing(tmp_path, [document]) == ["README.md:7 -> missing.md"]


def test_find_missing_rejects_existing_but_untracked_targets(tmp_path: Path) -> None:
    (tmp_path / "docs").mkdir()
    (tmp_path / "docs" / "tracked.md").write_text("# Tracked\n", encoding="utf-8")
    (tmp_path / "docs" / "local-draft.md").write_text("# Draft\n", encoding="utf-8")
    document = tmp_path / "README.md"
    document.write_text(
        "[tracked](docs/tracked.md)\n[dir](docs)\n[draft](docs/local-draft.md)\n",
        encoding="utf-8",
    )
    tracked = {"README.md", "docs/tracked.md", "docs", "."}

    assert find_missing(tmp_path, [document], tracked=tracked) == [
        "README.md:3 -> docs/local-draft.md"
    ]
    assert find_missing(tmp_path, [document]) == []


def test_find_missing_checks_heading_anchors(tmp_path: Path) -> None:
    (tmp_path / "guide.md").write_text(
        "# Быстрый старт (Docker)\n\nSetext Title\n------------\n\n"
        '## Run\n\n## Run\n\n<a id="custom"></a>\n',
        encoding="utf-8",
    )
    document = tmp_path / "README.md"
    document.write_text(
        "[ru](guide.md#быстрый-старт-docker) [setext](guide.md#setext-title)\n"
        "[dup](guide.md#run-1) [html](guide.md#custom) [code](main.py#L1)\n"
        "[encoded](guide.md#%D0%B1%D1%8B%D1%81%D1%82%D1%80%D1%8B%D0%B9-"
        "%D1%81%D1%82%D0%B0%D1%80%D1%82-docker)\n"
        "[stale](guide.md#setup) [self](#missing) [top](#top)\n\n# Top\n",
        encoding="utf-8",
    )
    (tmp_path / "main.py").write_text("", encoding="utf-8")

    assert find_missing(tmp_path, [document]) == [
        "README.md:4 -> guide.md#setup",
        "README.md:4 -> #missing",
    ]


def test_heading_anchors_follow_github_slug_rules() -> None:
    assert github_slug("1. Workspace Architecture & Subsystem Layout") == (
        "1-workspace-architecture--subsystem-layout"
    )
    assert github_slug("`uv run` and [ADR-013](adr/ADR-013.md)") == (
        "uv-run-and-adr-013"
    )
    assert github_slug("snake_case __bold__ name") == "snake_case-bold-name"
    assert heading_anchors("---\ntitle: x\n---\n# Real ###\n```\n# Code\n```\n") == {
        "real"
    }


def test_current_authored_markdown_relative_links_resolve() -> None:
    documents = tracked_markdown(ROOT)
    tracked = tracked_targets(ROOT)
    names = {document.relative_to(ROOT).as_posix() for document in documents}
    if tracked is None or "docs/README.md" not in names:
        # QUALITY-123 @egorribun — mutmut's isolated copy and the test image
        # omit docs/ and the Git metadata; the full-suite checkout runs this.
        pytest.skip(  # QUALITY-123 @egorribun — isolated mutant copies omit docs and Git metadata
            "authored documentation tree is unavailable in this checkout"
        )

    missing = find_missing(ROOT, documents, tracked=tracked)
    assert missing == []


@pytest.mark.parametrize(
    ("headings", "expected"),
    [
        (["Run", "Run-1", "Run"], {"run", "run-1", "run-2"}),
        (["Run", "Run", "Run-1"], {"run", "run-1", "run-1-1"}),
        (
            ["Run", "Run-1", "Run-2", "Run", "Run"],
            {"run", "run-1", "run-2", "run-3", "run-4"},
        ),
    ],
)
def test_heading_anchors_reserve_generated_slugs(
    headings: list[str], expected: set[str]
) -> None:
    content = "\n".join(f"# {heading}" for heading in headings)
    assert heading_anchors(content) == expected


def test_find_missing_accepts_collision_resolved_heading(tmp_path: Path) -> None:
    document = tmp_path / "README.md"
    document.write_text(
        "# Run\n# Run-1\n# Run\n[third](#run-2)\n[absent](#run-3)\n",
        encoding="utf-8",
    )

    assert find_missing(tmp_path, [document]) == ["README.md:5 -> #run-3"]


def test_main_fails_for_missing_file_argument(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    existing = tmp_path / "README.md"
    existing.write_text("# Home\n", encoding="utf-8")

    monkeypatch.setattr(
        sys,
        "argv",
        ["check_markdown_links.py", "--root", str(tmp_path), "does-not-exist.md"],
    )
    assert main() == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "does-not-exist.md" in captured.err

    monkeypatch.setattr(
        sys,
        "argv",
        [
            "check_markdown_links.py",
            "--root",
            str(tmp_path),
            "README.md",
            "missing-second.md",
        ],
    )
    assert main() == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "missing-second.md" in captured.err
    assert "README.md" not in captured.err


def test_main_fails_for_missing_root(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    missing_root = tmp_path / "missing-root"
    monkeypatch.setattr(
        sys,
        "argv",
        ["check_markdown_links.py", "--root", str(missing_root)],
    )
    assert main() == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "missing-root" in captured.err

    regular_file = tmp_path / "README.md"
    regular_file.write_text("# Home\n", encoding="utf-8")
    monkeypatch.setattr(
        sys,
        "argv",
        ["check_markdown_links.py", "--root", str(regular_file)],
    )
    assert main() == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "README.md" in captured.err


def test_main_fails_when_no_markdown_files_are_found(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("GIT_DIR", str(tmp_path / ".no-git"))
    empty_dir = tmp_path / "empty"
    empty_dir.mkdir()

    monkeypatch.setattr(
        sys,
        "argv",
        ["check_markdown_links.py", "--root", str(empty_dir)],
    )
    assert main() == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "no Markdown files" in captured.err

    monkeypatch.setattr(
        sys,
        "argv",
        ["check_markdown_links.py", "--root", str(tmp_path), "empty"],
    )
    assert main() == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "no Markdown files" in captured.err


def test_main_preserves_exit_codes_and_output_for_existing_files(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("GIT_DIR", str(tmp_path / ".no-git"))
    guide = tmp_path / "docs" / "guide.md"
    guide.parent.mkdir()
    guide.write_text("# Guide\n", encoding="utf-8")
    readme = tmp_path / "README.md"
    readme.write_text("[guide](docs/guide.md)\n", encoding="utf-8")

    monkeypatch.setattr(
        sys,
        "argv",
        ["check_markdown_links.py", "--root", str(tmp_path), "README.md"],
    )
    assert main() == 0
    captured = capsys.readouterr()
    assert captured.out == "checked 1 Markdown files; no broken local links\n"
    assert captured.err == ""

    monkeypatch.setattr(
        sys,
        "argv",
        ["check_markdown_links.py", "--root", str(tmp_path), "docs"],
    )
    assert main() == 0
    captured = capsys.readouterr()
    assert captured.out == "checked 1 Markdown files; no broken local links\n"
    assert captured.err == ""

    monkeypatch.setattr(
        sys,
        "argv",
        ["check_markdown_links.py", "--root", str(tmp_path)],
    )
    assert main() == 0
    captured = capsys.readouterr()
    assert captured.out == "checked 2 Markdown files; no broken local links\n"
    assert captured.err == ""

    broken = tmp_path / "broken.md"
    broken.write_text("[gone](gone.md)\n", encoding="utf-8")
    monkeypatch.setattr(
        sys,
        "argv",
        ["check_markdown_links.py", "--root", str(tmp_path), "broken.md"],
    )
    assert main() == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "broken local Markdown links:" in captured.err
    assert "broken.md:1 -> gone.md" in captured.err
