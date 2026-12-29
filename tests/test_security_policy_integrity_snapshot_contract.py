"""Contracts for the immutable policy workflow's API snapshot boundary."""

from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github" / "workflows" / "security-policy-integrity.yml"


def _active_step_run(workflow_text: str) -> str:
    workflow = yaml.safe_load(workflow_text)
    assert isinstance(workflow, dict)
    job = workflow["jobs"]["security-policy-integrity"]
    assert job.get("if") in (None, True)
    steps = job["steps"]
    step = next(
        item
        for item in steps
        if item.get("name") == "Verify immutable trusted workflow source"
    )
    assert step.get("if") in (None, True)
    run = step["run"]
    assert isinstance(run, str)
    return "\n".join(
        line
        for line in run.splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    )


def _source() -> str:
    return _active_step_run(WORKFLOW.read_text(encoding="utf-8"))


def test_policy_snapshot_is_revalidated_after_paginated_file_listing() -> None:
    source = _source()

    metadata_endpoint = '"repos/$GITHUB_REPOSITORY/pulls/$PR_NUMBER"'
    assert source.count(metadata_endpoint) >= 2
    assert "pr_metadata_after" in source
    assert ".changed_files == $expected_changed_files" in source
    assert "metadata changed while enumerating" in source


def test_policy_snapshot_rejects_duplicate_changed_paths() -> None:
    source = _source()

    assert "group_by(.)" in source
    assert "select(length > 1)" in source
    assert "duplicate changed-file path" in source


def test_active_step_run_strips_commented_checks() -> None:
    sample = (
        "jobs:\n"
        "  security-policy-integrity:\n"
        "    steps:\n"
        "      - name: Verify immutable trusted workflow source\n"
        "        run: |\n"
        "          # duplicate changed-file path\n"
        "          echo ok\n"
    )

    assert "duplicate changed-file path" not in _active_step_run(sample)
