"""Contract tests isolating CI pre-commit cache namespaces."""

from __future__ import annotations

import copy
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS_DIR = ROOT / ".github" / "workflows"
CI_WORKFLOW_NAME = "ci.yml"
PRECOMMIT_CACHE_MARKERS = (
    "pre-commit-fast-v2",
    "pre-commit-security-types-v2",
    "~/.cache/pre-commit",
)
EXTRA_PRECOMMIT_CACHE_MARKERS = (
    "$HOME/.cache/pre-commit",
    "${HOME}/.cache/pre-commit",
    "/home/runner/.cache/pre-commit",
    "PRE_COMMIT_HOME",
)
PRIVILEGED_TRIGGERS = frozenset(
    {"workflow_dispatch", "workflow_run", "pull_request_target"}
)
PRIVILEGED_NAME_FRAGMENTS = ("release", "deploy")
CACHE_ACTION_PREFIXES = (
    "actions/cache@",
    "actions/cache/restore@",
    "actions/cache/save@",
)


def _iter_workflow_paths() -> list[Path]:
    paths = [
        *WORKFLOWS_DIR.glob("*.yml"),
        *WORKFLOWS_DIR.glob("*.yaml"),
    ]
    return sorted(paths)


def _load_workflow(path: Path) -> dict[str, Any]:
    parsed = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert isinstance(parsed, dict), f"Expected mapping in {path.name}"
    return parsed


def _iter_strings(node: Any) -> Iterator[str]:
    if isinstance(node, str):
        yield node
    elif isinstance(node, dict):
        for key, value in node.items():
            if isinstance(key, str):
                yield key
            yield from _iter_strings(value)
    elif isinstance(node, list):
        for item in node:
            yield from _iter_strings(item)


def _trigger_names(workflow: dict[str, Any]) -> set[str]:
    # YAML 1.1 safe_load parses the unquoted top-level `on` key as boolean True.
    raw = workflow[True] if True in workflow else workflow.get("on")
    if isinstance(raw, str):
        return {raw}
    if isinstance(raw, list):
        return {item for item in raw if isinstance(item, str)}
    if isinstance(raw, dict):
        return {key for key in raw if isinstance(key, str)}
    return set()


def _is_privileged_workflow(path: Path, workflow: dict[str, Any]) -> bool:
    lower_name = path.name.lower()
    if any(fragment in lower_name for fragment in PRIVILEGED_NAME_FRAGMENTS):
        return True
    return bool(_trigger_names(workflow) & PRIVILEGED_TRIGGERS)


def test_precommit_cache_markers_stay_confined_to_ci_workflow() -> None:
    workflows = _iter_workflow_paths()
    assert workflows, "Expected workflow definitions under .github/workflows"

    found: dict[str, list[str]] = {marker: [] for marker in PRECOMMIT_CACHE_MARKERS}
    extra_found: dict[str, list[str]] = {
        marker: [] for marker in EXTRA_PRECOMMIT_CACHE_MARKERS
    }
    for path in workflows:
        workflow = _load_workflow(path)
        strings = list(_iter_strings(workflow))
        for marker in PRECOMMIT_CACHE_MARKERS:
            if any(marker in value for value in strings):
                found[marker].append(path.name)
        if path.name != CI_WORKFLOW_NAME:
            for marker in EXTRA_PRECOMMIT_CACHE_MARKERS:
                if any(marker in value for value in strings):
                    extra_found[marker].append(path.name)

    for marker, owners in found.items():
        assert owners == [CI_WORKFLOW_NAME], (
            f"Expected {marker!r} only in {CI_WORKFLOW_NAME}, got {owners}"
        )
    for marker, owners in extra_found.items():
        assert owners == [], (
            f"Unexpected {marker!r} outside {CI_WORKFLOW_NAME}: {owners}"
        )


def test_privileged_workflows_never_reference_precommit_cache_markers() -> None:
    all_markers = (*PRECOMMIT_CACHE_MARKERS, *EXTRA_PRECOMMIT_CACHE_MARKERS)
    for path in _iter_workflow_paths():
        workflow = _load_workflow(path)
        if not _is_privileged_workflow(path, workflow):
            continue
        strings = list(_iter_strings(workflow))
        for marker in all_markers:
            assert not any(marker in value for value in strings), (
                f"Privileged workflow {path.name} references {marker!r}"
            )


def test_ci_precommit_cache_jobs_are_read_only_and_disjoint() -> None:
    ci_workflow = _load_workflow(WORKFLOWS_DIR / CI_WORKFLOW_NAME)
    assert not (_trigger_names(ci_workflow) & PRIVILEGED_TRIGGERS)

    jobs = ci_workflow.get("jobs", {})
    expected_jobs = {
        "pre-commit-check": "pre-commit-fast-v2-",
        "pre-commit-security-and-types": "pre-commit-security-types-v2-",
    }
    all_markers = (*PRECOMMIT_CACHE_MARKERS, *EXTRA_PRECOMMIT_CACHE_MARKERS)
    for job_id, job in jobs.items():
        if job_id in expected_jobs:
            continue
        strings = list(_iter_strings(job))
        for marker in all_markers:
            assert not any(marker in value for value in strings), (
                f"Non-allowlisted job {job_id!r} references {marker!r}"
            )
    for job_id, key_prefix in expected_jobs.items():
        job = jobs[job_id]
        assert job.get("permissions") == {"contents": "read"}, job_id
        cache_steps = [
            step
            for step in job.get("steps", [])
            if isinstance(step, dict)
            and str(step.get("uses", "")).startswith(CACHE_ACTION_PREFIXES)
        ]
        assert len(cache_steps) == 1, job_id
        assert str(cache_steps[0].get("uses", "")).startswith("actions/cache@"), job_id
        inputs = cache_steps[0].get("with", {})
        assert inputs.get("path") == "~/.cache/pre-commit", job_id
        assert str(inputs.get("key", "")).startswith(key_prefix), job_id
        assert "restore-keys" not in inputs, job_id


def test_ci_precommit_cache_jobs_rejects_non_allowlisted_job_using_marker(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_ci = _load_workflow(WORKFLOWS_DIR / CI_WORKFLOW_NAME)
    for marker in ("$HOME/.cache/pre-commit", "pre-commit-fast-v2-"):
        mutated = copy.deepcopy(real_ci)
        mutated["jobs"]["rogue-cache-job"] = {
            "permissions": {"contents": "read"},
            "steps": [{"run": f"echo {marker}"}],
        }

        def _fake_load(
            _path: Path,
            workflow: dict[str, Any] = mutated,
        ) -> dict[str, Any]:
            return workflow

        monkeypatch.setitem(globals(), "_load_workflow", _fake_load)
        with pytest.raises(AssertionError):
            test_ci_precommit_cache_jobs_are_read_only_and_disjoint()
