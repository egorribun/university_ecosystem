#!/usr/bin/env python3
"""Render a small, deterministic quality trend dashboard from JSON snapshots.

The script intentionally consumes the normalized quality manifest rather than
parsing tool-specific coverage formats.  This keeps the dashboard honest: a
missing report is shown as missing instead of being silently treated as 0%.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from datetime import date
from fractions import Fraction
from pathlib import Path
from typing import Any

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.quality import mutation_regression

REPOSITORY_ROOT = Path(__file__).resolve().parents[2]


def _read_json(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"{path} must contain a JSON object")
    return value


def _percent(component: dict[str, Any], metric: str) -> str:
    metrics = component.get("metrics", {})
    entry = metrics.get(metric, {}) if isinstance(metrics, dict) else {}
    value = entry.get("percent") if isinstance(entry, dict) else None
    return "—" if value is None else f"{float(value):.2f}%"


def _snapshot_row(path: Path, snapshot: dict[str, Any]) -> str:
    generated = snapshot.get("generated_at", "unknown")
    commit = snapshot.get("commit_sha", "unknown")
    components = snapshot.get("components", {})
    python = components.get("python", {})
    frontend = components.get("frontend", {})
    go_values = [
        components.get(name, {}).get("metrics", {}).get("statements", {}).get("percent")
        for name in ("go-gateway", "go-ws-hub", "go-file-processor", "go-shared")
    ]
    go_values = [float(value) for value in go_values if value is not None]
    go_summary = "—" if not go_values else f"{sum(go_values) / len(go_values):.2f}%"
    return (
        f"| `{generated}` | `{commit[:12]}` | {_percent(python, 'lines')} | "
        f"{_percent(frontend, 'lines')} | {go_summary} | "
        f"[{path.as_posix()}]({path.as_posix()}) |"
    )


def _register_rows(register: list[dict[str, Any]], today: date) -> list[str]:
    rows: list[str] = []
    for item in register:
        identifier = item.get("id", "unknown")
        owner = item.get("owner", "unknown")
        expires = item.get("expires_on", "")
        try:
            days = (date.fromisoformat(expires) - today).days
            status = "expired" if days < 0 else f"{days}d left"
        except (TypeError, ValueError):
            status = "invalid expiry"
        rows.append(f"| `{identifier}` | {owner} | `{expires}` | **{status}** |")
    return rows or ["| — | — | — | none |"]


def _cell(value: str) -> str:
    return value.replace("|", "\\|").replace("\n", " ")


def _scope_percent(record: dict[str, Any], scope: str) -> Fraction | None:
    entry = record["scopes"].get(scope)
    return None if entry is None else mutation_regression.score_of(entry["counts"])


def _mutation_rows(records: list[tuple[Path, dict[str, Any]]]) -> list[str]:
    """Render verified mutation-score records, oldest first, with deltas."""

    ordered = sorted(
        records,
        key=lambda item: (
            item[1]["generated_at"],
            int(item[1]["run"]["workflow_run_id"]),
            item[1]["run"]["run_attempt"],
        ),
    )
    previous_total: dict[str, Fraction] = {}
    rows: list[str] = []
    for path, record in ordered:
        run = record["run"]
        tool = record["tool"]
        total = _scope_percent(record, "total")
        if record["complete"]:
            components = "; ".join(
                f"{name.removeprefix('component:')} "
                f"{mutation_regression.format_percent(_scope_percent(record, name))}"
                for name in sorted(record["scopes"])
                if name.startswith("component:")
            )
            status = "complete"
        else:
            components = "—"
            status = f"**incomplete**: {record['incomplete_reasons'][0]}"
        last = previous_total.get(tool)
        delta = (
            "—"
            if total is None or last is None
            else f"{float((total - last) * 100):+.2f} pp"
        )
        if total is not None:
            previous_total[tool] = total
        rows.append(
            f"| `{record['generated_at']}` | {tool} | {run['workflow_run_id']}"
            f"/{run['run_attempt']} | `{(run['source_sha'] or 'unknown')[:12]}` | "
            f"{_cell(status)} | {mutation_regression.format_percent(total)} | "
            f"{mutation_regression.format_percent(_scope_percent(record, 'tier0'))} | "
            f"{_cell(components)} | {delta} | "
            f"[{path.as_posix()}]({path.as_posix()}) |"
        )
    return rows or ["| — | — | — | — | no mutation records | — | — | — | — | — |"]


def render_dashboard(
    snapshots: list[tuple[Path, dict[str, Any]]],
    contract: dict[str, Any],
    *,
    today: date | None = None,
    mutation_records: list[tuple[Path, dict[str, Any]]] | None = None,
) -> str:
    """Return deterministic Markdown for the supplied quality history."""

    today = today or date.today()
    snapshots = sorted(snapshots, key=lambda item: str(item[1].get("generated_at", "")))
    rows = [_snapshot_row(path, snapshot) for path, snapshot in snapshots]
    if not rows:
        rows = ["| — | — | — | — | — | no snapshots |"]

    snapshot_note = (
        [
            "No certified quality snapshot is currently published (`quality-history/` has",
            "no normalized manifest). The empty trend row is therefore intentional and",
            "must not be read as a pass.",
            "",
        ]
        if not snapshots
        else []
    )
    policy = contract.get("policy", {})
    exclusions = contract.get("exclusions", [])
    quarantines = contract.get("quarantines", [])
    if not isinstance(exclusions, list):
        exclusions = []
    if not isinstance(quarantines, list):
        quarantines = []

    return "\n".join(
        [
            "# Quality dashboard",
            "",
            "This file is generated from normalized quality manifests. A `—` means "
            "evidence was not observed; it is never interpreted as a passing score.",
            "",
            *snapshot_note,
            "Historical CI-capacity observations are diagnostic context only, not current",
            "release evidence. The [MVP master plan](../superpowers/plans/MVP_MASTER_PLAN.md)",
            "defines future O1–O8 comparable-run evidence; historical measurements are not",
            "a fresh baseline.",
            "",
            f"Last rendered: `{today.isoformat()}`",
            f"Configured current patch-coverage floor: **{policy.get('patch_coverage', 'unknown')}%**",
            "Tier 0 keeps 100% coverage, subject only to the finite migration decision",
            "in [ADR-047](../adr/ADR-047-risk-based-quality-policy.md).",
            "Current component floors remain blocking until ADR-047 Q3.",
            "The planned Q3 coverage ratchet and 90% non-Tier 0 patch floor are not implemented.",
            f"Configured viable-mutation score value: **{policy.get('viable_mutant_score', 'unknown')}%**",
            "ADR-047 Q1 keeps full mutmut/Stryker runs on nightly/manual lanes and removes",
            "mutation jobs from the MVP release gate. The Q2 regression check",
            "(`scripts/quality/mutation_regression.py`) and the mutation trend below are",
            "implemented; the Mutation Score Record workflow supplies the records only",
            "after the owner enables it, so an empty mutation trend is not a passing score.",
            "",
            "## Coverage trend",
            "",
            "| Generated | Commit | Python lines | Frontend lines | Go statements (mean) | Evidence |",
            "| --- | --- | ---: | ---: | ---: | --- |",
            *rows,
            "",
            "## Mutation score trend",
            "",
            "Scores are `killed / viable` mutants of one complete nightly run; an",
            "incomplete run carries no score and is never a baseline. The delta compares",
            "a complete run with the previous complete run of the same tool; a fall of",
            "more than one percentage point fails the regression check (ADR-047",
            "decision 3).",
            "",
            "| Generated | Tool | Run/attempt | Source | Status | Total | Tier 0 | Components | Δ total | Evidence |",
            "| --- | --- | --- | --- | --- | ---: | ---: | --- | ---: | --- |",
            *_mutation_rows(mutation_records or []),
            "",
            "## Exclusions",
            "",
            "| ID | Owner | Expires | Status |",
            "| --- | --- | --- | --- |",
            *_register_rows(exclusions, today),
            "",
            "## Quarantines",
            "",
            "| ID | Owner | Expires | Status |",
            "| --- | --- | --- | --- |",
            *_register_rows(quarantines, today),
            "",
            "## Interpretation",
            "",
            "A release certification record requires the exact required-check matrix, same-SHA",
            "quality publication, current coverage floors and manifest, contract tests,",
            "and required Tier 0 evidence pass. Mutation jobs do not block the MVP release",
            "under ADR-047 Q1; their full runs remain nightly/manual evidence. The Q2",
            "mutation score record workflow stays disabled until the owner enables it and",
            "the Q3 coverage changes are a future stage. This dashboard is trend evidence,",
            "not a bypass for CI.",
            "",
            "The auditable release-critical inventory is",
            "[`quality/release-required-checks.json`](../../quality/release-required-checks.json).",
            "It lists the stable `CI Success` aggregate, the same-SHA `Trusted Codecov Upload`,",
            "and independent required security checks without duplicating every matrix entry.",
            "The aggregate's prerequisites are defined in `.github/workflows/ci.yml` and",
            "cataloged in `quality/ci-check-catalog.json`; mutation jobs are not among them",
            "after ADR-047 Q1. A check may conclude `skipped` only when the exact event policy",
            "explicitly sets `safe_to_skip: true` and documents a `skip_reason`; the protected",
            "`push_main` policy currently permits no skips.",
            "",
            "The release workflow fetches every page of the exact release SHA's latest check",
            "runs, verifies GitHub's declared total, and rejects foreign-SHA, missing, pending,",
            "failed, skipped, or duplicate required-check evidence before signing a",
            "certification record.",
            "",
        ]
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--history-dir",
        type=Path,
        default=REPOSITORY_ROOT / "docs" / "testing" / "quality-history",
    )
    parser.add_argument(
        "--contract",
        type=Path,
        default=REPOSITORY_ROOT / "quality" / "quality-contract.json",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=REPOSITORY_ROOT / "docs" / "testing" / "dashboard.md",
    )
    parser.add_argument(
        "--mutation-history-dir",
        type=Path,
        default=REPOSITORY_ROOT / "docs" / "testing" / "mutation-history",
        help="directory of nightly mutation-score records (scripts/quality/"
        "mutation_regression.py); every record is verified and a malformed one "
        "fails the run",
    )
    parser.add_argument("--limit", type=int, default=30)
    args = parser.parse_args()
    if args.limit < 1:
        parser.error("--limit must be positive")

    history = (
        [(path, _read_json(path)) for path in sorted(args.history_dir.glob("*.json"))]
        if args.history_dir.exists()
        else []
    )
    latest_history = sorted(
        history,
        key=lambda item: str(item[1].get("generated_at", "")),
    )[-args.limit :]
    output_parent = args.output.resolve().parent
    snapshots = [
        (
            Path(os.path.relpath(path.resolve(), start=output_parent)),
            snapshot,
        )
        for path, snapshot in latest_history
    ]
    mutation_records = (
        [
            (
                Path(os.path.relpath(path.resolve(), start=output_parent)),
                mutation_regression.load_record(path),
            )
            for path in sorted(args.mutation_history_dir.glob("*.json"))
        ]
        if args.mutation_history_dir.exists()
        else []
    )
    dashboard = render_dashboard(
        snapshots,
        _read_json(args.contract),
        mutation_records=sorted(
            mutation_records, key=lambda item: item[1]["generated_at"]
        )[-args.limit :],
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(dashboard, encoding="utf-8", newline="\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
