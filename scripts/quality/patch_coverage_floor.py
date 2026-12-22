#!/usr/bin/env python3
"""ADR-047 stage Q3: changed lines outside Tier 0 need at least 90 % coverage.

Reads the line reports that the quality manifest of this run names, checks their
SHA-256 against it and measures the executable lines that ``base...HEAD`` adds or
changes, separately for every component. Tier 0 files are left to the manifest,
which already requires them at 100 % as whole files.

Exit status: 0 passed, 1 a component is below the floor, 2 the input cannot be used.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

# The normalizer imports its validator as a sibling module.
if str(Path(__file__).resolve().parent) not in sys.path:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import normalize_coverage_reports as normalizer
from coverage_ratchet import ManifestError, load_manifest

PATCH_FLOOR = 90
_HUNK = re.compile(rb"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")

Hits = dict[str, dict[int, bool]]


def _python_hits(raw: bytes) -> Hits:
    return {
        source: {
            **dict.fromkeys(data["missing_lines"], False),
            **dict.fromkeys(data["executed_lines"], True),
        }
        for source, data in json.loads(raw)["files"].items()
    }


def _lcov_hits(raw: bytes) -> Hits:
    files: Hits = {}
    source = ""
    for line in raw.decode("utf-8").splitlines():
        if line.startswith("SF:"):
            source = line[3:]
            files.setdefault(source, {})
        elif line.startswith("DA:"):
            number, count = line[3:].split(",")[:2]
            lines = files[source]
            lines[int(number)] = lines.get(int(number), False) or int(count) > 0
    return files


def _go_hits(raw: bytes) -> Hits:
    files: Hits = {}
    for record in raw.decode("utf-8").splitlines()[1:]:
        if not record.strip():
            continue
        block = normalizer.GO_RECORD_PATTERN.fullmatch(record)
        if block is None:
            raise ManifestError(f"malformed Go coverprofile record: {record!r}")
        lines = files.setdefault(block["filename"], {})
        for number in range(int(block["start_line"]), int(block["end_line"]) + 1):
            lines[number] = lines.get(number, False) or int(block["count"]) > 0
    return files


_LINE_PARSERS = {
    "coverage-py-json": _python_hits,
    "lcov": _lcov_hits,
    "go-coverprofile": _go_hits,
}


def _component_hits(manifest: dict[str, Any], component: str) -> Hits:
    """Read the line hits of one component from the reports the manifest names."""
    hits: Hits = {}
    parsed = 0
    for report in manifest["reports"]:
        parse = _LINE_PARSERS.get(report["format"])
        if report["component"] != component or parse is None:
            continue
        raw = normalizer._read_report_bytes(normalizer.REPOSITORY_ROOT / report["path"])
        if hashlib.sha256(raw).hexdigest() != report["sha256"]:
            raise ManifestError(f"{report['path']} differs from the manifest")
        parsed += 1
        for source, lines in parse(raw).items():
            identity = normalizer._canonical_source_identity(component, source)
            merged = hits.setdefault(identity, {})
            for number, hit in lines.items():
                merged[number] = merged.get(number, False) or hit
    if not parsed:
        raise ManifestError(f"the manifest names no line report for {component}")
    return hits


def _git(*arguments: str) -> bytes:
    # File names such as ``[id].tsx`` must not be read as patterns.
    return normalizer._git_output(
        ["--literal-pathspecs", "diff", "-M", *arguments], "read the change"
    )


def _changed_files(revisions: str) -> list[list[str]]:
    """Return ``[path]``, or ``[old, new]`` for a rename, of every changed file."""
    output = _git("--name-status", "-z", "--diff-filter=AMRT", revisions)
    tokens = iter(output.decode("utf-8").split("\0")[:-1])
    return [
        [next(tokens) for _ in range(2 if status.startswith("R") else 1)]
        for status in tokens
    ]


def _added_lines(revisions: str, paths: Sequence[str]) -> set[int]:
    output = _git(
        "-U0",
        "--text",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        revisions,
        "--",
        *paths,
    )
    added: set[int] = set()
    for line in output.split(b"\n"):
        hunk = _HUNK.match(line)
        if hunk:
            start = int(hunk[1])
            added.update(range(start, start + int(hunk[2] or 1)))
    return added


def changed_line_coverage(
    manifest: dict[str, Any], base_sha: str
) -> dict[str, tuple[int, int, list[str]]]:
    """Return covered lines, total lines and uncovered locations per component."""
    normalizer.FRONTEND_COVERAGE_INCLUDE, normalizer.FRONTEND_COVERAGE_EXCLUDE = (
        normalizer._load_frontend_coverage_policy()
    )
    inventory = normalizer._tracked_source_inventory(manifest["coverage_scope"])
    rules, error = normalizer._load_tier0_rules()
    if error:
        raise ManifestError(error)

    revisions = f"{base_sha}...HEAD"
    reports: dict[str, Hits] = {}
    results: dict[str, tuple[int, int, list[str]]] = {}
    for paths in _changed_files(revisions):
        path = paths[-1]
        identity = normalizer._source_path_key(path)
        component = next(
            (name for name, sources in inventory.items() if identity in sources), None
        )
        if component is None or any(
            normalizer._tier0_rule_matches(path, rule) for rule in rules
        ):
            continue
        added = _added_lines(revisions, paths)
        if not added:
            continue
        if component not in reports:
            reports[component] = _component_hits(manifest, component)
        lines = reports[component].get(identity)
        if lines is None:
            raise ManifestError(f"{path} is missing from the {component} report")
        executable = sorted(added & lines.keys())
        covered, total, missed = results.get(component, (0, 0, []))
        results[component] = (
            covered + sum(lines[number] for number in executable),
            total + len(executable),
            missed + [f"{path}:{number}" for number in executable if not lines[number]],
        )
    return results


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n")[0])
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--expected-commit-sha", required=True)
    parser.add_argument("--base-sha", required=True)
    arguments = parser.parse_args(argv)
    try:
        manifest = load_manifest(arguments.manifest, arguments.expected_commit_sha)
        if normalizer._current_git_head() != arguments.expected_commit_sha:
            raise ManifestError("the checkout is not at the expected commit")
        if manifest.get("base_sha") != arguments.base_sha:
            raise ManifestError("the manifest was built against another base commit")
        results = changed_line_coverage(manifest, arguments.base_sha)
    except (AttributeError, KeyError, TypeError, ValueError) as error:
        # ManifestError and the normalizer's input errors are ValueErrors.
        print(f"patch coverage: unusable input: {error}", file=sys.stderr)
        return 2

    status = 0
    for component, (covered, total, missed) in sorted(results.items()):
        below = covered * 100 < PATCH_FLOOR * total
        status = max(status, int(below))
        print(
            f"patch coverage: {component} {covered}/{total} changed lines"
            f"{f', below {PATCH_FLOOR} %' if below else ''}"
        )
        for location in missed:
            print(f"  not covered: {location}")
    if not any(total for _, total, _ in results.values()):
        print("patch coverage: no changed executable lines outside Tier 0")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
