"""Contract tests confirming removal of retired E2E spec files and references."""

from __future__ import annotations

from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_target_size_geometry_spec_is_removed() -> None:
    """The retired target-size-geometry E2E spec must not exist."""
    assert not (
        REPO_ROOT / "frontend" / "tests" / "e2e" / "target-size-geometry.spec.ts"
    ).exists()


def test_visual_regression_spec_is_removed() -> None:
    """The retired visual-regression E2E spec must not exist."""
    assert not (
        REPO_ROOT / "frontend" / "tests" / "e2e" / "visual-regression.spec.ts"
    ).exists()


def test_visual_regression_snapshots_directory_is_removed() -> None:
    """The retired visual-regression snapshot directory must not exist."""
    assert not (
        REPO_ROOT / "frontend" / "tests" / "e2e" / "visual-regression.spec.ts-snapshots"
    ).exists()


def test_traceability_matrix_has_no_removed_e2e_spec_references() -> None:
    """The MVP traceability matrix must not mention removed E2E specs."""
    text = (REPO_ROOT / "docs" / "testing" / "mvp-traceability-matrix.md").read_text(
        encoding="utf-8"
    )

    assert "target-size-geometry" not in text
    assert "visual-regression" not in text


def test_home_empty_baseline_readme_has_no_visual_regression_reference() -> None:
    """The home-empty visual baseline README must not mention visual-regression."""
    readme = (
        REPO_ROOT
        / "frontend"
        / "visual-baselines"
        / "live"
        / "home-empty"
        / "README.md"
    )
    if not readme.exists():
        assert not (REPO_ROOT / "frontend" / "visual-baselines").exists()
        return

    assert "visual-regression" not in readme.read_text(encoding="utf-8")


def test_retained_visual_spec_and_target_size_helper_exist() -> None:
    """Active visual E2E spec and targetSize helper must remain present."""
    assert (REPO_ROOT / "frontend" / "tests" / "e2e" / "visual.spec.ts").is_file()
    assert (
        REPO_ROOT / "frontend" / "tests" / "e2e" / "utils" / "targetSize.ts"
    ).is_file()
