#!/usr/bin/env python3
"""Summarize the evidence of full mutation shards, complete or not.

The score gate only says that a run is incomplete. This report says what was
measured: killed mutants, survivors confirmed with the full test map, survivors
of the first pass that were not confirmed, suspicious and unmeasured mutants.
It reports and never gates.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

_TITLES = {
    "killed": "Killed",
    "confirmed_survivor": "Survived, confirmed with the full test map",
    "cut_survivor": "Survived, only a part of the test map ran",
    "not_confirmed": "Survived the first pass, not confirmed",
    "suspicious": "Suspicious",
    "unmeasured": "Not measured",
    "other": "Other (timeout, no tests, segfault)",
}
_FILES = {
    "killed": "killed.txt",
    "confirmed_survivor": "confirmed-survivors.txt",
    "cut_survivor": "cut-survivors.tsv",
    "not_confirmed": "not-confirmed.tsv",
    "suspicious": "suspicious.txt",
    "unmeasured": "unmeasured.txt",
    "other": "other.tsv",
}
_NOT_CHECKED = "not checked"
# One artifact per shard and run attempt; the plan artifact has no shard number.
_SHARD_ARTIFACT = re.compile(r"-mutmut-shard-\d+-(\d+)-(\d+)$")
# The step summary of one job step holds 1 MiB.
_NAMES_IN_MARKDOWN = 100


def _load(path: Path) -> Any:
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _statuses(payload: Any) -> dict[str, str]:
    return {
        record["mutant_name"]: record["status"]
        for record in (payload or {}).get("selected_results", [])
    }


def _classify(
    final: str,
    primary: str | None,
    confirmation_ran: bool,
    record: Mapping[str, float] | None,
) -> str:
    """Name what the two passes together say about one mutant."""

    status = final
    if status == _NOT_CHECKED:
        # The confirmation forgets a survivor's first verdict before it runs.
        if primary == "survived":
            return "not_confirmed"
        status = primary or _NOT_CHECKED
        if status == _NOT_CHECKED:
            return "unmeasured"
    if status == "survived":
        if not confirmation_ran or primary != "survived" or record is None:
            return "not_confirmed"
        whole = record["run_tests"] >= record["mapped_tests"]
        return "confirmed_survivor" if whole else "cut_survivor"
    return status if status in ("killed", "suspicious") else "other"


def read_shard(evidence: Path) -> dict[str, Any]:
    """Classify every mutant of one shard's evidence directory."""

    final = _load(evidence / "selected-results.json")
    primary = _load(evidence / "primary-selected-results.json")
    confirmation = _load(evidence / "confirmation.json")
    proof = _load(evidence / "execution-proof.json") or {}
    primary_statuses = _statuses(primary)
    ran = primary is not None and confirmation is not None
    estimates = (confirmation or {}).get("survivors", {})
    rounds = (confirmation or {}).get("rounds", {})
    mutants: dict[str, list[tuple[str, str]]] = {name: [] for name in _TITLES}
    for name, status in sorted(_statuses(final).items()):
        first = primary_statuses.get(name)
        category = _classify(status, first, ran, rounds.get(name))
        detail = ""
        if category == "not_confirmed" and name in estimates:
            detail = f"{estimates[name]:.0f}"
        elif category == "cut_survivor":
            record = rounds[name]
            detail = (
                f"cut: ran {record['run_seconds']:.0f} of "
                f"{record['mapped_seconds']:.0f} s"
            )
        elif category == "other":
            detail = status if status != _NOT_CHECKED else str(first)
        mutants[category].append((name, detail))
    complete = bool(final) and final.get("execution_complete") is not False
    return {
        "complete": complete,
        "failure_reason": "" if complete else str(proof.get("failure_reason", "")),
        "mutants": mutants,
        "not_confirmed_seconds": sum(
            estimates.get(name, 0.0) for name, _ in mutants["not_confirmed"]
        ),
    }


def collect_shards(input_root: Path) -> dict[int, dict[str, Any]]:
    """Read the newest attempt of every shard from the downloaded artifacts."""

    newest: dict[int, tuple[int, Path]] = {}
    for artifact in input_root.glob("*"):
        match = _SHARD_ARTIFACT.search(artifact.name)
        if match:
            attempt, shard = int(match[1]), int(match[2])
            if shard not in newest or attempt > newest[shard][0]:
                newest[shard] = (attempt, artifact)
    return {
        shard: read_shard(artifact / "mutmut-exact-evidence")
        for shard, (_, artifact) in sorted(newest.items())
        if (artifact / "mutmut-exact-evidence" / "selected-results.json").is_file()
    }


def summarize(shards: dict[int, dict[str, Any]], expected: int) -> dict[str, Any]:
    missing = [shard for shard in range(1, expected + 1) if shard not in shards]
    return {
        "schema_version": 1,
        "expected_shards": expected,
        "reported_shards": len(shards),
        "complete_shards": sum(shard["complete"] for shard in shards.values()),
        "missing_shards": missing,
        "totals": {
            category: sum(len(shard["mutants"][category]) for shard in shards.values())
            for category in _TITLES
        },
        "not_confirmed_estimated_seconds": sum(
            shard["not_confirmed_seconds"] for shard in shards.values()
        ),
        "shards": {
            str(number): {
                "complete": shard["complete"],
                "failure_reason": shard["failure_reason"],
                **{category: len(shard["mutants"][category]) for category in _TITLES},
            }
            for number, shard in sorted(shards.items())
        },
    }


def _names(shards: dict[int, dict[str, Any]], category: str) -> list[tuple[str, str]]:
    return sorted(
        item for shard in shards.values() for item in shard["mutants"][category]
    )


def write_name_lists(shards: dict[int, dict[str, Any]], output_dir: Path) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    for category, filename in _FILES.items():
        lines = [
            f"{name}\t{detail}" if detail else name
            for name, detail in _names(shards, category)
        ]
        (output_dir / filename).write_text(
            "".join(f"{line}\n" for line in lines), encoding="utf-8"
        )


def render_markdown(summary: dict[str, Any], shards: dict[int, dict[str, Any]]) -> str:
    lines = [
        "## Full mutation run: shard evidence",
        "",
        f"Shards with evidence: {summary['reported_shards']} of "
        f"{summary['expected_shards']}, complete: {summary['complete_shards']}.",
    ]
    if summary["missing_shards"]:
        missing = ", ".join(str(shard) for shard in summary["missing_shards"])
        lines.append(f"Shards without any evidence: {missing}.")
    lines += ["", "| Result | Mutants |", "|---|---:|"]
    lines += [
        f"| {title} | {summary['totals'][category]} |"
        for category, title in _TITLES.items()
    ]
    hours = summary["not_confirmed_estimated_seconds"] / 3600
    lines += ["", f"Test time of the not confirmed mutants: {hours:.1f} hours."]
    incomplete = [
        (number, shard)
        for number, shard in summary["shards"].items()
        if not shard["complete"]
    ]
    if incomplete:
        lines += [
            "",
            "### Incomplete shards",
            "",
            "| Shard | Not confirmed | Suspicious | Not measured | Reason |",
            "|---:|---:|---:|---:|---|",
        ]
        lines += [
            f"| {number} | {shard['not_confirmed']} | {shard['suspicious']} | "
            f"{shard['unmeasured']} | {shard['failure_reason']} |"
            for number, shard in incomplete
        ]
    for category in ("confirmed_survivor", "cut_survivor", "suspicious"):
        names = _names(shards, category)
        if not names:
            continue
        shown = names[:_NAMES_IN_MARKDOWN]
        lines += ["", f"### {_TITLES[category]} ({len(shown)} of {len(names)})", ""]
        lines += [
            f"- `{name}`: {detail}" if detail else f"- `{name}`"
            for name, detail in shown
        ]
    lines += ["", "All names are in the aggregate mutation evidence artifact.", ""]
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-root", type=Path, required=True)
    parser.add_argument("--expected-shards", type=int, required=True)
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.expected_shards < 1:
        parser.error("--expected-shards must be positive")
    shards = collect_shards(args.input_root)
    summary = summarize(shards, args.expected_shards)
    write_name_lists(shards, args.output_dir)
    (args.output_dir / "summary.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8"
    )
    # Mutant names are not ASCII; a redirected stream may default to less.
    sys.stdout.reconfigure(encoding="utf-8")
    print(render_markdown(summary, shards))


if __name__ == "__main__":
    main()
