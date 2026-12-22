"""Record the provenance of a refreshed pytest duration map.

The weekly refresh has no permission to open a pull request.  It publishes the
refreshed ``test-durations.json`` as a workflow artifact together with the record
written here, so whoever lands the map through an ordinary pull request can check
which run and source commit produced it and that the downloaded bytes are the
produced bytes.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Any

_SOURCE_SHA = re.compile(r"[0-9a-f]{40}")
_RUN_NUMBER = re.compile(r"[1-9][0-9]*")


def build_provenance(
    *,
    map_path: Path,
    checked_in_path: Path,
    report_path: Path,
    source_sha: str,
    run_id: str,
    run_attempt: str,
) -> dict[str, Any]:
    """Bind the refreshed map to the run, commit and JUnit report behind it."""

    if not _SOURCE_SHA.fullmatch(source_sha):
        raise ValueError("source SHA must be a full lowercase commit SHA")
    for label, value in (("run id", run_id), ("run attempt", run_attempt)):
        if not _RUN_NUMBER.fullmatch(value):
            raise ValueError(f"{label} must be a positive integer")

    map_bytes = map_path.read_bytes()
    payload = json.loads(map_bytes)
    durations = payload.get("durations") if isinstance(payload, dict) else None
    if not isinstance(durations, dict) or not durations:
        raise ValueError("the refreshed map holds no file durations")

    return {
        "version": 1,
        "run_id": int(run_id),
        "run_attempt": int(run_attempt),
        "source_sha": source_sha,
        "file": map_path.name,
        "sha256": hashlib.sha256(map_bytes).hexdigest(),
        "junit_report_sha256": hashlib.sha256(report_path.read_bytes()).hexdigest(),
        "file_count": len(durations),
        "differs_from_source": map_bytes != checked_in_path.read_bytes(),
    }


def render_summary(provenance: dict[str, Any]) -> str:
    """Return the job summary of one refresh."""

    state = (
        "differs from the checked-in map"
        if provenance["differs_from_source"]
        else "is identical to the checked-in map"
    )
    return "\n".join(
        [
            "## Refreshed pytest duration map",
            "",
            f"The map {state}. Nothing was committed; land it through a pull",
            "request as described in `docs/testing/ci-check-catalog-runbook.md`.",
            "",
            "| Field | Value |",
            "|---|---|",
            f"| Run | `{provenance['run_id']}` |",
            f"| Attempt | `{provenance['run_attempt']}` |",
            f"| Source SHA | `{provenance['source_sha']}` |",
            f"| SHA-256 of `{provenance['file']}` | `{provenance['sha256']}` |",
            f"| Test files in the map | {provenance['file_count']} |",
            "",
        ]
    )


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--map", type=Path, required=True, dest="map_path")
    parser.add_argument("--checked-in", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    parser.add_argument("--source-sha", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--run-attempt", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--summary", type=Path, help="GitHub job summary file")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    arguments = _parse_args(argv)
    try:
        provenance = build_provenance(
            map_path=arguments.map_path,
            checked_in_path=arguments.checked_in,
            report_path=arguments.report,
            source_sha=arguments.source_sha,
            run_id=arguments.run_id,
            run_attempt=arguments.run_attempt,
        )
    except (OSError, ValueError) as error:
        raise SystemExit(f"cannot record duration map provenance: {error}") from error

    arguments.output.write_text(
        json.dumps(provenance, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    if arguments.summary:
        with arguments.summary.open("a", encoding="utf-8") as summary:
            summary.write(render_summary(provenance))
    print(f"Recorded provenance of {provenance['file']}: {provenance['sha256']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
