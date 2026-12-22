"""Select the newest complete same-run Vitest shard evidence across attempts.

The frontend ``unit-tests-shard`` matrix uploads one coverage artifact and one
Vitest report per shard, named ``...-shard-<n>-attempt-<run attempt>``.  A
"Re-run failed jobs" request re-executes only the failed shards under a new
``github.run_attempt``; the shards that already passed keep the artifacts of
their own earlier attempt.  An aggregate that demands one fixed attempt suffix
can therefore never pass after a partial rerun.

This selector lets the aggregate consume mixed attempts without relaxing the
provenance contract:

* candidate names are parsed strictly.  An unknown shard, a non-canonical
  name, or an attempt newer than the consuming run attempt aborts selection;
* every shard uses its newest attempt, and nothing falls back to an older
  attempt when the newest one is invalid or incomplete;
* each selected sidecar is verified by ``coverage_provenance.verify_metadata``
  against its *own* attempt (an exact match, so the directory name, the
  artifact name and the sidecar cannot disagree) and against the immutable
  consumer identity: commit, repository, run id, workflow ref and SHA, event,
  producer job and artifact name;
* the sidecar must authenticate exactly the shard's ``coverage-final.json`` at
  its consumer path, so an unauthenticated report can never be merged;
* the Vitest report of a shard must come from the attempt of its coverage, and
  a report newer than the newest coverage means that a later attempt of the
  shard did not finish, which is rejected.

A coverage artifact is uploaded by the final step of the shard job, so its
existence in attempt N means that shard's job ran to completion in attempt N.
The workflow keeps its guard that the latest result of every matrix job is
``success`` ahead of this step, which rules out a newer failed run of a shard.

Only the selected, verified shards are copied into the destination roots; the
destinations are removed again if any check fails.

The attempt indexing, path guards and sidecar verification are shared with
``select_mutation_shard_artifacts``, which applies the same rules to the mutmut
shard evidence.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import cast

# Keep direct repository-script invocation compatible with the other quality
# CLIs while the workflow itself uses the package-safe ``python -m`` form.
if __name__ == "__main__" and not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.quality.coverage_provenance import ProvenanceError, verify_metadata

COVERAGE_ARTIFACT_PREFIX = "frontend-coverage-shard-"
REPORT_ARTIFACT_PREFIX = "frontend-vitest-report-shard-"
PRODUCER_JOB = "unit-tests-shard"
COVERAGE_REPORT_NAME = "coverage-final.json"
COVERAGE_METADATA_NAME = "coverage-provenance.json"
REPORT_MEMBER_NAME = "vitest-report.xml"
SHARD_REPORT_COMPONENT = "frontend-shard"
SHARD_REPORT_FORMAT = "istanbul-json"

_MAX_SHARDS = 64
_SUFFIX = re.compile(r"(?P<shard>[1-9][0-9]{0,2})-attempt-(?P<attempt>[1-9][0-9]{0,8})")
_POSITIVE_DECIMAL = re.compile(r"[1-9][0-9]{0,8}")
_COVERAGE_MEMBERS = frozenset({COVERAGE_REPORT_NAME, COVERAGE_METADATA_NAME})
_REPORT_MEMBERS = frozenset({REPORT_MEMBER_NAME})


class ShardSelectionError(ValueError):
    """Raised when the shard evidence is incomplete, stale, or not trustworthy."""


@dataclass(frozen=True)
class ShardSelection:
    """The attempt and physical artifacts chosen for one shard."""

    shard: int
    attempt: int
    coverage_artifact: str
    report_artifact: str


@dataclass(frozen=True)
class ConsumerIdentity:
    """The immutable identity every producer of one workflow run must share."""

    sha: str
    repository: str
    run_id: str
    workflow_ref: str
    workflow_sha: str
    event: str
    # False only for a consumer that records a finished run from another commit.
    checked_out_commit: bool = True


def _is_link_or_junction(path: Path) -> bool:
    if path.is_symlink():
        return True
    isjunction = getattr(os.path, "isjunction", None)
    return bool(isjunction is not None and isjunction(path))


def positive_int(value: str, field: str) -> int:
    if _POSITIVE_DECIMAL.fullmatch(value) is None:
        raise ShardSelectionError(f"{field} must be a positive decimal number")
    return int(value)


def resolve_repository_root(repository_root: Path) -> Path:
    try:
        root = repository_root.resolve(strict=True)
    except OSError as error:
        raise ShardSelectionError(
            f"repository root is unavailable: {repository_root}"
        ) from error
    if not root.is_dir():
        raise ShardSelectionError(f"repository root is not a directory: {root}")
    return root


def repository_path(root: Path, value: Path, field: str) -> tuple[Path, str]:
    """Resolve a repository-relative path and return it with its POSIX form."""

    candidate = Path(os.path.abspath(value if value.is_absolute() else root / value))
    try:
        relative = candidate.relative_to(root)
    except ValueError as error:
        raise ShardSelectionError(
            f"{field} must stay inside the repository root"
        ) from error
    if not relative.parts or relative.parts[0] == ".git":
        raise ShardSelectionError(f"{field} is not a usable repository path")
    current = root
    for part in relative.parts:
        current /= part
        if current.exists() and _is_link_or_junction(current):
            raise ShardSelectionError(
                f"{field} traverses a symlink or junction: {current}"
            )
    return candidate, PurePosixPath(*relative.parts).as_posix()


def candidate_root(root: Path, value: Path, field: str) -> Path:
    path, _ = repository_path(root, value, field)
    if not path.is_dir():
        raise ShardSelectionError(f"{field} is not a directory: {path}")
    return path


def directory_entries(root: Path) -> list[tuple[str, Path]]:
    """Return the downloaded artifacts below ``root`` as (name, directory)."""

    return [
        (entry.name, entry)
        for entry in sorted(root.iterdir(), key=lambda item: item.name)
    ]


def index_shard_candidates(
    entries: Iterable[tuple[str, Path]],
    prefix: str,
    *,
    shards: range,
    run_attempt: int,
    field: str,
    pattern: re.Pattern[str] = _SUFFIX,
) -> dict[int, dict[int, Path]]:
    """Index artifacts named ``<prefix><pattern>`` by shard and attempt.

    ``pattern`` names the ``attempt`` group and, for a sharded family, the
    ``shard`` group; a family without shards is indexed under ``shards.start``.
    """

    candidates: dict[int, dict[int, Path]] = {}
    for name, entry in entries:
        match = (
            pattern.fullmatch(name.removeprefix(prefix))
            if name.startswith(prefix)
            else None
        )
        if match is None:
            raise ShardSelectionError(f"{field} contains an unexpected entry: {name}")
        if _is_link_or_junction(entry) or not entry.is_dir():
            raise ShardSelectionError(f"{field} entry must be a real directory: {name}")
        shard = int(match.groupdict().get("shard", shards.start))
        attempt = int(match["attempt"])
        if shard not in shards:
            raise ShardSelectionError(f"{field} contains an unexpected shard: {name}")
        if attempt > run_attempt:
            raise ShardSelectionError(
                f"{field} entry claims an attempt newer than the current run "
                f"attempt {run_attempt}: {name}"
            )
        candidates.setdefault(shard, {})[attempt] = entry
    return candidates


def require_regular_file(path: Path, name: str, field: str) -> None:
    if _is_link_or_junction(path) or not path.is_file():
        raise ShardSelectionError(f"{field} member must be a regular file: {name}")
    metadata = path.stat()
    if metadata.st_nlink != 1:
        raise ShardSelectionError(f"{field} member must not be a hard link: {name}")
    if metadata.st_size <= 0:
        raise ShardSelectionError(f"{field} member must be non-empty: {name}")


def _require_members(directory: Path, expected: frozenset[str], field: str) -> None:
    actual: set[str] = set()
    for member in sorted(directory.iterdir(), key=lambda item: item.name):
        require_regular_file(member, member.name, field)
        actual.add(member.name)
    missing = sorted(expected - actual)
    unexpected = sorted(actual - expected)
    if missing:
        raise ShardSelectionError(f"{field} is missing members: {', '.join(missing)}")
    if unexpected:
        raise ShardSelectionError(
            f"{field} has unexpected members: {', '.join(unexpected)}"
        )


def _select_attempts(
    coverage: Mapping[int, Mapping[int, Path]],
    reports: Mapping[int, Mapping[int, Path]],
    expected_shards: int,
) -> list[tuple[int, int]]:
    selected: list[tuple[int, int]] = []
    for shard in range(1, expected_shards + 1):
        attempts = coverage.get(shard)
        if not attempts:
            raise ShardSelectionError(f"missing coverage artifact for shard {shard}")
        attempt = max(attempts)
        report_attempts = reports.get(shard, {})
        if attempt not in report_attempts:
            raise ShardSelectionError(
                f"missing Vitest report for shard {shard} attempt {attempt}"
            )
        if max(report_attempts) > attempt:
            raise ShardSelectionError(
                f"shard {shard} has a Vitest report from attempt "
                f"{max(report_attempts)} but no coverage from it; "
                "the newer attempt did not finish"
            )
        selected.append((shard, attempt))
    return selected


def _copy_directory(source: Path, target: Path) -> None:
    target.mkdir(parents=True)
    for member in sorted(source.iterdir(), key=lambda item: item.name):
        shutil.copyfile(member, target / member.name, follow_symlinks=False)


def verify_sidecar(
    *,
    root: Path,
    sidecar: Path,
    identity: ConsumerIdentity,
    attempt: int,
    job: str,
    artifact: str,
    expected_reports: Sequence[tuple[str, str, str]],
    label: str,
    content: str,
) -> None:
    """Verify one sidecar against its own attempt and its exact report list."""

    try:
        documents = verify_metadata(
            repository_root=root,
            metadata_paths=[sidecar],
            expected_sha=identity.sha,
            expected_repository=identity.repository,
            expected_run_id=identity.run_id,
            expected_run_attempt=str(attempt),
            expected_job=job,
            expected_artifact=artifact,
            expected_workflow_ref=identity.workflow_ref,
            expected_workflow_sha=identity.workflow_sha,
            expected_event=identity.event,
            checked_out_commit=identity.checked_out_commit,
        )
    except ProvenanceError as error:
        raise ShardSelectionError(f"{label}: {error}") from error
    reports = cast(list[dict[str, object]], documents[0]["reports"])
    actual_reports = [
        (report["component"], report["format"], report["path"]) for report in reports
    ]
    if Counter(actual_reports) != Counter(expected_reports):
        raise ShardSelectionError(
            f"{label}: provenance does not authenticate exactly {content}"
        )


def _verify_shard(
    *,
    root: Path,
    destination: str,
    selection: ShardSelection,
    identity: ConsumerIdentity,
) -> None:
    artifact = selection.coverage_artifact
    shard_root = root.joinpath(*PurePosixPath(destination).parts, artifact)
    verify_sidecar(
        root=root,
        sidecar=shard_root / COVERAGE_METADATA_NAME,
        identity=identity,
        attempt=selection.attempt,
        job=PRODUCER_JOB,
        artifact=artifact,
        expected_reports=[
            (
                SHARD_REPORT_COMPONENT,
                SHARD_REPORT_FORMAT,
                f"{destination}/{artifact}/{COVERAGE_REPORT_NAME}",
            )
        ],
        label=f"shard {selection.shard}",
        content=COVERAGE_REPORT_NAME,
    )


def select_shard_artifacts(
    *,
    repository_root: Path,
    coverage_candidates: Path,
    report_candidates: Path,
    coverage_destination: Path,
    report_destination: Path,
    expected_shards: int,
    expected_sha: str,
    expected_repository: str,
    expected_run_id: str,
    expected_run_attempt: str,
    expected_workflow_ref: str,
    expected_workflow_sha: str,
    expected_event: str,
) -> tuple[ShardSelection, ...]:
    """Select, copy and verify one coverage artifact and report per shard."""

    if (
        isinstance(expected_shards, bool)
        or not isinstance(expected_shards, int)
        or not 1 <= expected_shards <= _MAX_SHARDS
    ):
        raise ShardSelectionError(
            f"expected_shards must be an integer from 1 to {_MAX_SHARDS}"
        )
    run_attempt = positive_int(expected_run_attempt, "expected_run_attempt")
    root = resolve_repository_root(repository_root)
    coverage_root = candidate_root(root, coverage_candidates, "coverage candidates")
    report_root = candidate_root(root, report_candidates, "report candidates")
    coverage_target, coverage_relative = repository_path(
        root, coverage_destination, "coverage destination"
    )
    report_target, _ = repository_path(root, report_destination, "report destination")
    for target in (coverage_target, report_target):
        if target.exists() or _is_link_or_junction(target):
            raise ShardSelectionError(f"destination must not already exist: {target}")
    if coverage_target == report_target:
        raise ShardSelectionError("destinations must be distinct")

    coverage = index_shard_candidates(
        directory_entries(coverage_root),
        COVERAGE_ARTIFACT_PREFIX,
        shards=range(1, expected_shards + 1),
        run_attempt=run_attempt,
        field="coverage candidates",
    )
    reports = index_shard_candidates(
        directory_entries(report_root),
        REPORT_ARTIFACT_PREFIX,
        shards=range(1, expected_shards + 1),
        run_attempt=run_attempt,
        field="report candidates",
    )
    chosen = _select_attempts(coverage, reports, expected_shards)
    selections = tuple(
        ShardSelection(
            shard=shard,
            attempt=attempt,
            coverage_artifact=f"{COVERAGE_ARTIFACT_PREFIX}{shard}-attempt-{attempt}",
            report_artifact=f"{REPORT_ARTIFACT_PREFIX}{shard}-attempt-{attempt}",
        )
        for shard, attempt in chosen
    )
    for selection in selections:
        _require_members(
            coverage[selection.shard][selection.attempt],
            _COVERAGE_MEMBERS,
            f"coverage artifact {selection.coverage_artifact}",
        )
        _require_members(
            reports[selection.shard][selection.attempt],
            _REPORT_MEMBERS,
            f"report artifact {selection.report_artifact}",
        )

    completed = False
    try:
        for selection in selections:
            _copy_directory(
                coverage[selection.shard][selection.attempt],
                coverage_target / selection.coverage_artifact,
            )
            _copy_directory(
                reports[selection.shard][selection.attempt],
                report_target / selection.report_artifact,
            )
        identity = ConsumerIdentity(
            sha=expected_sha,
            repository=expected_repository,
            run_id=expected_run_id,
            workflow_ref=expected_workflow_ref,
            workflow_sha=expected_workflow_sha,
            event=expected_event,
        )
        for selection in selections:
            _verify_shard(
                root=root,
                destination=coverage_relative,
                selection=selection,
                identity=identity,
            )
        completed = True
    finally:
        if not completed:
            shutil.rmtree(coverage_target, ignore_errors=True)
            shutil.rmtree(report_target, ignore_errors=True)
    return selections


def _arguments(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository-root", type=Path, required=True)
    parser.add_argument("--coverage-candidates", type=Path, required=True)
    parser.add_argument("--report-candidates", type=Path, required=True)
    parser.add_argument("--coverage-destination", type=Path, required=True)
    parser.add_argument("--report-destination", type=Path, required=True)
    parser.add_argument("--expected-shards", type=int, required=True)
    parser.add_argument("--expected-sha", required=True)
    parser.add_argument("--expected-repository", required=True)
    parser.add_argument("--expected-run-id", required=True)
    parser.add_argument("--expected-run-attempt", required=True)
    parser.add_argument("--expected-workflow-ref", required=True)
    parser.add_argument("--expected-workflow-sha", required=True)
    parser.add_argument("--expected-event", required=True)
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """Select the shard evidence and print a one-line JSON summary."""

    arguments = _arguments(argv)
    try:
        selections = select_shard_artifacts(
            repository_root=arguments.repository_root,
            coverage_candidates=arguments.coverage_candidates,
            report_candidates=arguments.report_candidates,
            coverage_destination=arguments.coverage_destination,
            report_destination=arguments.report_destination,
            expected_shards=arguments.expected_shards,
            expected_sha=arguments.expected_sha,
            expected_repository=arguments.expected_repository,
            expected_run_id=arguments.expected_run_id,
            expected_run_attempt=arguments.expected_run_attempt,
            expected_workflow_ref=arguments.expected_workflow_ref,
            expected_workflow_sha=arguments.expected_workflow_sha,
            expected_event=arguments.expected_event,
        )
    except (ShardSelectionError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    print(
        json.dumps(
            {
                "selections": [
                    {
                        "shard": selection.shard,
                        "attempt": selection.attempt,
                        "coverage_artifact": selection.coverage_artifact,
                        "report_artifact": selection.report_artifact,
                    }
                    for selection in selections
                ]
            },
            sort_keys=True,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
