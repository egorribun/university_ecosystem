#!/usr/bin/env python3
"""ADR-047 stage Q3: component coverage never falls below the last certified main run.

Compares two quality manifests written by ``normalize_coverage_reports.py``: the one
of the current run and the one of the last certified push run on ``main``. The floor
of every component metric is the ``main`` value rounded down to one decimal. A metric
that ``main`` does not measure keeps the current floor of 100 %. Tier 0 files stay at
100 % through the manifest itself.

Exit status: 0 passed, 1 coverage is below a floor, 2 the input cannot be used.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

METRICS = ("lines", "statements", "branches", "functions")
_SHA = re.compile(r"[0-9a-f]{40}")
_MAIN_RUN = "/.github/workflows/ci.yml@refs/heads/main"


class ManifestError(ValueError):
    """The input cannot be used as coverage evidence."""


def load_manifest(path: Path, commit_sha: str) -> dict[str, Any]:
    """Read a passing quality manifest of exactly ``commit_sha``."""
    if _SHA.fullmatch(commit_sha) is None:
        raise ManifestError(
            f"a commit SHA must be 40 lowercase hex digits: {commit_sha!r}"
        )
    try:
        manifest = json.loads(path.read_bytes())
    except (OSError, ValueError) as error:
        raise ManifestError(f"cannot read {path}: {error}") from error
    if not isinstance(manifest, dict) or manifest.get("schema_version") != 3:
        raise ManifestError(f"{path} is not a schema version 3 quality manifest")
    if manifest.get("commit_sha") != commit_sha:
        raise ManifestError(
            f"{path} belongs to commit {manifest.get('commit_sha')}, not {commit_sha}"
        )
    validation, tier0 = manifest.get("validation"), manifest.get("tier0")
    if not (
        isinstance(validation, dict)
        and validation.get("valid") is True
        and manifest.get("missing_reports") == []
        and isinstance(tier0, dict)
        and tier0.get("status") == "ready"
        and manifest.get("components")
    ):
        raise ManifestError(f"{path} is not a passing quality manifest")
    return manifest


def require_main_baseline(baseline: dict[str, Any], current: dict[str, Any]) -> None:
    """Accept a baseline only from a push run of the CI workflow on ``main``."""
    provenance = baseline["provenance"]
    if not (
        provenance["mode"] == "github-actions"
        and provenance["workflow_event"] == "push"
        and provenance["workflow_ref"].endswith(_MAIN_RUN)
    ):
        raise ManifestError("the baseline is not a push run of ci.yml on main")
    if (
        current["provenance"]["mode"] == "github-actions"
        and provenance["workflow_repository"]
        != current["provenance"]["workflow_repository"]
    ):
        raise ManifestError("the baseline belongs to another repository")


def _counts(component: dict[str, Any] | None, metric: str) -> tuple[int, int] | None:
    """Return covered and total units, or None when nothing is measured."""
    if component is None:
        return None
    entry = component["metrics"][metric]
    if entry["status"] not in {"native", "derived"} or entry["total"] == 0:
        return None
    return entry["covered"], entry["total"]


def ratchet_violations(current: dict[str, Any], baseline: dict[str, Any]) -> list[str]:
    """List every component metric that is below its floor."""
    now, before = current["components"], baseline["components"]
    violations: list[str] = []
    for name in sorted(now.keys() | before.keys()):
        for metric in METRICS:
            old = _counts(before.get(name), metric)
            new = _counts(now.get(name), metric)
            if old is None:
                if new is not None and new[0] != new[1]:
                    violations.append(
                        f"{name} {metric}: {new[0]}/{new[1]} has no main value, "
                        "so its floor stays 100 %"
                    )
                continue
            floor = old[0] * 1000 // old[1]  # tenths of a percent, rounded down
            if new is None:
                violations.append(
                    f"{name} {metric}: main measures it, this run does not"
                )
            elif new[0] * 1000 < floor * new[1]:
                violations.append(
                    f"{name} {metric}: {new[0]}/{new[1]} is below the main floor "
                    f"of {floor // 10}.{floor % 10} %"
                )
    return violations


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n")[0])
    parser.add_argument("--current", type=Path, required=True)
    parser.add_argument("--baseline", type=Path, required=True)
    parser.add_argument("--expected-commit-sha", required=True)
    parser.add_argument("--expected-baseline-sha", required=True)
    arguments = parser.parse_args(argv)
    try:
        current = load_manifest(arguments.current, arguments.expected_commit_sha)
        baseline = load_manifest(arguments.baseline, arguments.expected_baseline_sha)
        require_main_baseline(baseline, current)
        violations = ratchet_violations(current, baseline)
    except (AttributeError, KeyError, TypeError, ManifestError) as error:
        print(f"coverage ratchet: unusable input: {error}", file=sys.stderr)
        return 2
    if violations:
        print("coverage ratchet: below the floor", *violations, sep="\n  ")
        return 1
    print("coverage ratchet: passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
