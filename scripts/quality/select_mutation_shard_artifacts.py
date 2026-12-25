"""Select complete same-run mutmut shard evidence across run attempts.

The full-backend and manual mutation workflows fan out into stats and execution
shards.  "Re-run failed jobs" re-executes only the failed jobs under a new
``github.run_attempt``, so the jobs that passed keep the artifacts of their own
earlier attempt.  A consumer that demands one fixed attempt can never pass after
such a partial rerun.

This module applies the rules of ``select_frontend_shard_artifacts`` to the
mutmut evidence:

* every producer writes a sidecar (``coverage_provenance.write_metadata``) that
  binds its files to commit, repository, run id, attempt, workflow, event, job
  and artifact name;
* candidate names are parsed strictly; a foreign run, an unknown shard or an
  attempt newer than the consuming one aborts selection;
* every shard uses its newest attempt, and nothing falls back to an older one;
* every selected sidecar is verified against its own attempt and must
  authenticate exactly the files of its family;
* each execution shard carries the sidecar of the plan it ran.  The aggregate
  accepts it only when that sidecar is byte for byte the one of the newest plan
  of the run and the executed mutants are that plan's assignment for the shard.

The aggregate job additionally requires the latest result of the shard matrix to
be ``success``, which rules out a newer failed run of a shard.

The identity of the consuming run comes from the default ``GITHUB_*`` variables.
The mutation score recorder (``record``) reads a finished nightly run instead:
it names that run in ``NIGHTLY_*`` variables and does not check out its commit.
"""

from __future__ import annotations

import argparse
import importlib.metadata
import json
import os
import platform
import re
import shutil
import sys
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath

# Keep direct repository-script invocation compatible with the other quality
# CLIs while the workflows use the package-safe ``python -m`` form.
if __name__ == "__main__" and not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.merge_mutmut_cicd_stats import merge_stats
from scripts.quality.coverage_provenance import ProvenanceError, write_metadata
from scripts.quality.select_frontend_shard_artifacts import (
    ConsumerIdentity,
    ShardSelectionError,
    candidate_root,
    directory_entries,
    index_shard_candidates,
    positive_int,
    repository_path,
    require_regular_file,
    resolve_repository_root,
    verify_sidecar,
)

STATS_SHARDS = 8
EXECUTION_SHARDS = 128
STATS_SIDECAR = "mutmut-stats-provenance.json"
PLAN_SIDECAR = "mutmut-plan-provenance.json"
SHARD_SIDECAR = "mutmut-shard-provenance.json"
# Every producer works in the mutmut tree; its files are artifact-root relative.
SOURCE_ROOT = "mutants"
REPORT_COMPONENT = "mutmut"

_STATS_MEMBERS = ("mutmut-stats.json",)
_PLAN_MEMBERS = (
    "mutmut-stats.json",
    "mutmut-stats-full.json",
    "mutmut-stats-reduction.json",
    "mutmut-universe.json",
    "mutmut-full-plan/plan-manifest.json",
    *(
        f"mutmut-full-plan/{name}-{shard:02d}.{extension}"
        for name, extension in (("shard", "txt"), ("budget-shard", "json"))
        for shard in range(1, EXECUTION_SHARDS + 1)
    ),
)
_SELECTED_MUTANTS = "mutmut-exact-evidence/selected-mutants.json"
# What the aggregate reads, plus the sidecar of the plan the shard ran.
_EXECUTION_MEMBERS = (
    "mutmut-cicd-stats.json",
    "mutmut-exact-evidence/execution-proof.json",
    _SELECTED_MUTANTS,
    "mutmut-exact-evidence/selected-results.json",
    PLAN_SIDECAR,
)
# Exit status of ``record`` for evidence that must not become a score record.
REFUSED = 3
_RUN_ID = re.compile(r"[1-9][0-9]{0,19}")
_COMMIT = re.compile(r"[0-9a-f]{40}")
_NAMESPACE = re.compile(r"[a-z]+(?:-[a-z]+)*")
_SINGLE_SUFFIX = re.compile(r"(?P<attempt>[1-9][0-9]{0,8})")
_SHARD_SUFFIX = re.compile(r"(?P<attempt>[1-9][0-9]{0,8})-(?P<shard>0|[1-9][0-9]{0,2})")


@dataclass(frozen=True)
class Family:
    """One kind of mutmut artifact and where its consumer expects it."""

    key: str
    job: str
    stem: str
    sidecar: str
    members: tuple[str, ...]
    shards: range | None
    destination: str
    # Files that a producer has only in some runs; bound whenever present.
    optional_members: tuple[str, ...] = ()

    def present_members(self, directory: Path) -> tuple[str, ...]:
        optional = (m for m in self.optional_members if (directory / m).is_file())
        return (*self.members, *optional)

    def canonical_path(self, artifact: str, member: str) -> str:
        # The plan is unpacked into the mutmut tree, shards stay side by side.
        if self.shards is None:
            return f"{self.destination}/{member}"
        return f"{self.destination}/{artifact}/{member}"


FULL_STATS = Family(
    key="full-stats",
    job="mutation-tests-full-stats",
    stem="mutmut-stats",
    sidecar=STATS_SIDECAR,
    members=_STATS_MEMBERS,
    shards=range(STATS_SHARDS),
    destination="mutmut-stats",
)
MANUAL_STATS = Family(
    key="manual-stats",
    job="manual-mutation-stats",
    stem="mutmut-stats",
    sidecar=STATS_SIDECAR,
    members=_STATS_MEMBERS,
    shards=range(STATS_SHARDS),
    destination="mutmut-stats",
)
FULL_PLAN = Family(
    key="full-plan",
    job="mutation-tests-full-plan",
    stem="mutmut-plan",
    sidecar=PLAN_SIDECAR,
    members=_PLAN_MEMBERS,
    shards=None,
    destination=SOURCE_ROOT,
)
FULL_EXECUTION = Family(
    key="full-execution",
    job="mutation-tests-full",
    stem="mutmut-shard",
    sidecar=SHARD_SIDECAR,
    members=_EXECUTION_MEMBERS,
    shards=range(1, EXECUTION_SHARDS + 1),
    destination="mutmut-shards",
    # Only a shard with first-pass survivors confirms them.
    optional_members=("mutmut-exact-evidence/confirmation.json",),
)
FAMILIES = {
    family.key: family
    for family in (FULL_STATS, MANUAL_STATS, FULL_PLAN, FULL_EXECUTION)
}


@dataclass(frozen=True)
class Selection:
    """The attempt and physical artifact chosen for one shard or for the plan."""

    shard: int | None
    attempt: int
    artifact: str
    source: Path


def _variable(environment: Mapping[str, str], name: str) -> str:
    value = environment.get(name, "")
    if not value:
        raise ShardSelectionError(f"{name} is not set")
    return value


def _identity(environment: Mapping[str, str]) -> tuple[ConsumerIdentity, int]:
    """Return the identity of the current run and its attempt."""

    run_id = _variable(environment, "GITHUB_RUN_ID")
    if _RUN_ID.fullmatch(run_id) is None:
        raise ShardSelectionError("GITHUB_RUN_ID must be a positive decimal number")
    identity = ConsumerIdentity(
        sha=_variable(environment, "GITHUB_SHA"),
        repository=_variable(environment, "GITHUB_REPOSITORY"),
        run_id=run_id,
        workflow_ref=_variable(environment, "GITHUB_WORKFLOW_REF"),
        workflow_sha=_variable(environment, "GITHUB_WORKFLOW_SHA"),
        event=_variable(environment, "GITHUB_EVENT_NAME"),
    )
    attempt = positive_int(
        _variable(environment, "GITHUB_RUN_ATTEMPT"), "GITHUB_RUN_ATTEMPT"
    )
    return identity, attempt


def _nightly_identity(
    environment: Mapping[str, str], *, workflow_path: str, branch: str
) -> tuple[ConsumerIdentity, int]:
    """Return the identity of the finished run that is being recorded.

    A nightly run of ``branch`` runs the workflow of the commit it tested, and
    the recorder never checks that commit out.
    """

    run_id = _variable(environment, "NIGHTLY_RUN_ID")
    if _RUN_ID.fullmatch(run_id) is None:
        raise ShardSelectionError("NIGHTLY_RUN_ID must be a positive decimal number")
    sha = _variable(environment, "NIGHTLY_HEAD_SHA")
    if _COMMIT.fullmatch(sha) is None:
        raise ShardSelectionError("NIGHTLY_HEAD_SHA must be a full lowercase SHA")
    repository = _variable(environment, "GITHUB_REPOSITORY")
    identity = ConsumerIdentity(
        sha=sha,
        repository=repository,
        run_id=run_id,
        workflow_ref=f"{repository}/{workflow_path}@refs/heads/{branch}",
        workflow_sha=sha,
        event=_variable(environment, "NIGHTLY_EVENT"),
        checked_out_commit=False,
    )
    attempt = positive_int(
        _variable(environment, "NIGHTLY_RUN_ATTEMPT"), "NIGHTLY_RUN_ATTEMPT"
    )
    return identity, attempt


def _prefix(family: Family, namespace: str, run_id: str) -> str:
    if _NAMESPACE.fullmatch(namespace) is None:
        raise ShardSelectionError(f"invalid artifact namespace: {namespace!r}")
    return f"{namespace}-{family.stem}-{run_id}-"


def _expected_reports(
    family: Family, artifact: str, members: Sequence[str]
) -> list[tuple[str, str, str]]:
    return [
        (REPORT_COMPONENT, family.key, family.canonical_path(artifact, member))
        for member in members
    ]


def write_sidecar(
    *,
    repository_root: Path,
    family: Family,
    artifact: str,
    environment: Mapping[str, str],
) -> None:
    """Bind the producer's files to this job attempt before they are uploaded."""

    identity, attempt = _identity(environment)
    stem = rf"[a-z]+(?:-[a-z]+)*-{family.stem}-{identity.run_id}-{attempt}"
    match = re.fullmatch(
        stem + ("" if family.shards is None else r"-(0|[1-9][0-9]{0,2})"), artifact
    )
    if match is None or (
        family.shards is not None and int(match[1]) not in family.shards
    ):
        raise ShardSelectionError(
            f"artifact name does not belong to this {family.key} job attempt: "
            f"{artifact}"
        )
    members = family.present_members(repository_root / SOURCE_ROOT)
    write_metadata(
        repository_root=repository_root,
        output_path=Path(SOURCE_ROOT) / family.sidecar,
        reports=[
            (component, report_format, f"{SOURCE_ROOT}/{member}", canonical)
            for member, (component, report_format, canonical) in zip(
                members, _expected_reports(family, artifact, members), strict=True
            )
        ],
        tool_versions={
            "mutmut": importlib.metadata.version("mutmut"),
            "python": platform.python_version(),
        },
        expected_sha=identity.sha,
        identity_provider="github-actions",
        repository=identity.repository,
        workflow_ref=identity.workflow_ref,
        workflow_sha=identity.workflow_sha,
        run_id=identity.run_id,
        run_attempt=str(attempt),
        event=identity.event,
        job=family.job,
        artifact=artifact,
        collected_at=datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    )


def _load_object(path: Path, field: str) -> dict[str, object]:
    try:
        document = json.loads(path.read_bytes())
    except (OSError, ValueError) as error:
        raise ShardSelectionError(f"{field} is unreadable: {error}") from error
    if not isinstance(document, dict):
        raise ShardSelectionError(f"{field} is not a JSON object")
    return document


def _candidate_entries(root: Path, *sidecars: str) -> list[tuple[str, Path]]:
    """List the downloaded artifacts as (artifact name, directory).

    ``download-artifact`` extracts a lone match straight into the target
    directory instead of a subdirectory named after it; the sidecar then names
    the artifact, and the sidecar is verified like any other.
    """

    for sidecar in sidecars:
        if (root / sidecar).is_file():
            producer = _load_object(root / sidecar, sidecar).get("producer")
            name = producer.get("artifact") if isinstance(producer, dict) else None
            if not isinstance(name, str):
                raise ShardSelectionError(f"{sidecar} does not name its artifact")
            return [(name, root)]
    return directory_entries(root)


def _newest(
    family: Family,
    entries: Sequence[tuple[str, Path]],
    *,
    namespace: str,
    identity: ConsumerIdentity,
    run_attempt: int,
) -> list[Selection]:
    """Choose the newest attempt of every shard that the family requires."""

    prefix = _prefix(family, namespace, identity.run_id)
    shards = range(1) if family.shards is None else family.shards
    candidates = index_shard_candidates(
        entries,
        prefix,
        shards=shards,
        run_attempt=run_attempt,
        field=f"{family.key} candidates",
        pattern=_SINGLE_SUFFIX if family.shards is None else _SHARD_SUFFIX,
    )
    selections: list[Selection] = []
    for shard in shards:
        attempts = candidates.get(shard)
        if not attempts:
            wanted = "" if family.shards is None else f" for shard {shard}"
            raise ShardSelectionError(f"missing {family.key} artifact{wanted}")
        attempt = max(attempts)
        suffix = "" if family.shards is None else f"-{shard}"
        selections.append(
            Selection(
                shard=None if family.shards is None else shard,
                attempt=attempt,
                artifact=f"{prefix}{attempt}{suffix}",
                source=attempts[attempt],
            )
        )
    return selections


def _materialize(
    root: Path,
    family: Family,
    selection: Selection,
    identity: ConsumerIdentity,
    written: list[Path],
) -> Path:
    """Copy one selected artifact to its consumer path and verify it there."""

    target_root = root / family.destination
    if family.shards is not None:
        target_root /= selection.artifact
    field = f"{family.key} artifact {selection.artifact}"
    members = family.present_members(selection.source)
    for member in (family.sidecar, *members):
        parts = PurePosixPath(member).parts
        source, _ = repository_path(root, selection.source.joinpath(*parts), field)
        require_regular_file(source, member, field)
        target, _ = repository_path(root, target_root.joinpath(*parts), field)
        target.parent.mkdir(parents=True, exist_ok=True)
        written.append(target)
        shutil.copyfile(source, target, follow_symlinks=False)
    verify_sidecar(
        root=root,
        sidecar=target_root / family.sidecar,
        identity=identity,
        attempt=selection.attempt,
        job=family.job,
        artifact=selection.artifact,
        expected_reports=_expected_reports(family, selection.artifact, members),
        label=field,
        content=f"the {family.key} files",
    )
    return target_root


def _new_destination(root: Path, family: Family) -> Path:
    target, _ = repository_path(root, Path(family.destination), "destination")
    if target.exists():
        raise ShardSelectionError(f"destination must not already exist: {target}")
    return target


def _discard(written: Sequence[Path], *directories: Path) -> None:
    for path in written:
        path.unlink(missing_ok=True)
    for directory in directories:
        shutil.rmtree(directory, ignore_errors=True)


def select_stats(
    *,
    repository_root: Path,
    family: Family,
    candidates: Path,
    namespace: str,
    environment: Mapping[str, str],
) -> list[Selection]:
    """Select, copy and verify one stats artifact per shard."""

    identity, run_attempt = _identity(environment)
    root = resolve_repository_root(repository_root)
    source = candidate_root(root, candidates, "stats candidates")
    destination = _new_destination(root, family)
    selections = _newest(
        family,
        _candidate_entries(source, family.sidecar),
        namespace=namespace,
        identity=identity,
        run_attempt=run_attempt,
    )
    written: list[Path] = []
    completed = False
    try:
        for selection in selections:
            _materialize(root, family, selection, identity, written)
        completed = True
    finally:
        if not completed:
            _discard(written, destination)
    return selections


def select_plan(
    *,
    repository_root: Path,
    candidates: Path,
    namespace: str,
    environment: Mapping[str, str],
) -> Selection:
    """Unpack the newest verified plan of this run into the mutmut tree."""

    identity, run_attempt = _identity(environment)
    root = resolve_repository_root(repository_root)
    source = candidate_root(root, candidates, "plan candidates")
    (selection,) = _newest(
        FULL_PLAN,
        _candidate_entries(source, FULL_PLAN.sidecar),
        namespace=namespace,
        identity=identity,
        run_attempt=run_attempt,
    )
    written: list[Path] = []
    completed = False
    try:
        _materialize(root, FULL_PLAN, selection, identity, written)
        completed = True
    finally:
        if not completed:
            _discard(written)
    return selection


def _lines(path: Path) -> list[str]:
    return sorted(
        line for line in path.read_text(encoding="utf-8").splitlines() if line
    )


def _require_planned_assignment(
    root: Path, shard_root: Path, selection: Selection, plan: Selection
) -> None:
    """Accept a shard only for the current plan and exactly its assignment."""

    label = f"shard {selection.shard} (attempt {selection.attempt})"
    plan_tree = root / FULL_PLAN.destination
    if (shard_root / PLAN_SIDECAR).read_bytes() != (
        plan_tree / PLAN_SIDECAR
    ).read_bytes():
        raise ShardSelectionError(
            f"{label} ran against a different plan than the newest one of this run "
            f"(plan attempt {plan.attempt}); rerun the mutation shards"
        )
    executed = _load_object(shard_root / _SELECTED_MUTANTS, label).get(
        "selected_mutants"
    )
    planned = _lines(plan_tree / f"mutmut-full-plan/shard-{selection.shard:02d}.txt")
    if executed != planned:
        raise ShardSelectionError(
            f"{label} did not execute exactly its planned mutant assignment"
        )


def select_aggregate(
    *,
    repository_root: Path,
    candidates: Path,
    namespace: str,
    environment: Mapping[str, str],
) -> tuple[Selection, list[Selection]]:
    """Select the newest plan and the newest evidence of every execution shard."""

    identity, run_attempt = _identity(environment)
    return _select_run(
        repository_root=repository_root,
        candidates=candidates,
        namespace=namespace,
        identity=identity,
        run_attempt=run_attempt,
        require_universe=False,
    )


def _select_run(
    *,
    repository_root: Path,
    candidates: Path,
    namespace: str,
    identity: ConsumerIdentity,
    run_attempt: int,
    require_universe: bool,
) -> tuple[Selection, list[Selection]]:
    root = resolve_repository_root(repository_root)
    source = candidate_root(root, candidates, "shard candidates")
    destination = _new_destination(root, FULL_EXECUTION)
    entries = _candidate_entries(source, SHARD_SIDECAR, PLAN_SIDECAR)
    plan_prefix = _prefix(FULL_PLAN, namespace, identity.run_id)
    (plan,) = _newest(
        FULL_PLAN,
        [entry for entry in entries if entry[0].startswith(plan_prefix)],
        namespace=namespace,
        identity=identity,
        run_attempt=run_attempt,
    )
    shards = _newest(
        FULL_EXECUTION,
        [entry for entry in entries if not entry[0].startswith(plan_prefix)],
        namespace=namespace,
        identity=identity,
        run_attempt=run_attempt,
    )
    written: list[Path] = []
    completed = False
    try:
        _materialize(root, FULL_PLAN, plan, identity, written)
        for selection in shards:
            shard_root = _materialize(
                root, FULL_EXECUTION, selection, identity, written
            )
            _require_planned_assignment(root, shard_root, selection, plan)
        if require_universe:
            # The record builder merges the same statistics; the aggregate job
            # does so in its own step, the recorder must refuse before building.
            merge_stats(
                sorted(destination.rglob("mutmut-cicd-stats.json")),
                expected_shards=len(shards),
            )
        completed = True
    finally:
        if not completed:
            _discard(written, destination)
    return plan, shards


def record_run(
    *,
    repository_root: Path,
    candidates: Path,
    namespace: str,
    workflow_path: str,
    branch: str,
    refusal_output: Path,
    environment: Mapping[str, str],
) -> int:
    """Select a finished run's evidence, or say why nothing may be recorded.

    Returns 0 for complete verified evidence and ``REFUSED`` for evidence that
    is incomplete, foreign or of another commit or plan; the reason is then
    written to ``refusal_output``. A broken configuration or an unreadable disk
    is an error, not a refusal.
    """

    identity, run_attempt = _nightly_identity(
        environment, workflow_path=workflow_path, branch=branch
    )
    root = resolve_repository_root(repository_root)
    target, _ = repository_path(root, refusal_output, "refusal output")
    try:
        plan, shards = _select_run(
            repository_root=root,
            candidates=candidates,
            namespace=namespace,
            identity=identity,
            run_attempt=run_attempt,
            require_universe=True,
        )
    except ValueError as error:
        # Every refusal of the evidence, including selection and provenance.
        reason = " ".join(str(error).split())
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(
            json.dumps(
                {
                    "reason": reason,
                    "run_attempt": run_attempt,
                    "run_id": identity.run_id,
                },
                sort_keys=True,
            )
            + "\n",
            encoding="utf-8",
        )
        print(
            f"::error::Nothing is recorded for nightly run {identity.run_id} "
            f"attempt {run_attempt}: {reason}"
        )
        return REFUSED
    print(_summary([plan, *shards]))
    return 0


def _arguments(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repository-root", type=Path, default=Path("."))
    commands = parser.add_subparsers(dest="command", required=True)
    write = commands.add_parser("write", help="write a producer sidecar")
    write.add_argument("--family", choices=sorted(FAMILIES), required=True)
    write.add_argument("--artifact", required=True)
    stats = commands.add_parser("stats", help="select every stats shard")
    stats.add_argument(
        "--family", choices=[FULL_STATS.key, MANUAL_STATS.key], required=True
    )
    plan = commands.add_parser("plan", help="unpack the newest plan")
    aggregate = commands.add_parser("aggregate", help="select plan and shards")
    record = commands.add_parser("record", help="select a finished run to record")
    record.add_argument("--workflow-path", required=True)
    record.add_argument("--branch", required=True)
    record.add_argument("--refusal-output", type=Path, required=True)
    for command in (stats, plan, aggregate, record):
        command.add_argument("--artifact-namespace", required=True)
        command.add_argument("--candidates", type=Path, required=True)
    return parser.parse_args(argv)


def _summary(selections: Sequence[Selection]) -> str:
    return json.dumps(
        {
            "selections": [
                {
                    "shard": selection.shard,
                    "attempt": selection.attempt,
                    "artifact": selection.artifact,
                }
                for selection in selections
            ]
        },
        sort_keys=True,
    )


def main(argv: Sequence[str] | None = None) -> int:
    """Run one producer or consumer step and print what was selected."""

    arguments = _arguments(argv)
    try:
        if arguments.command == "write":
            write_sidecar(
                repository_root=arguments.repository_root,
                family=FAMILIES[arguments.family],
                artifact=arguments.artifact,
                environment=os.environ,
            )
            return 0
        common = {
            "repository_root": arguments.repository_root,
            "candidates": arguments.candidates,
            "namespace": arguments.artifact_namespace,
            "environment": os.environ,
        }
        if arguments.command == "record":
            return record_run(
                workflow_path=arguments.workflow_path,
                branch=arguments.branch,
                refusal_output=arguments.refusal_output,
                **common,
            )
        if arguments.command == "stats":
            selections = select_stats(family=FAMILIES[arguments.family], **common)
        elif arguments.command == "plan":
            selections = [select_plan(**common)]
        else:
            plan, shards = select_aggregate(**common)
            selections = [plan, *shards]
    except (ShardSelectionError, ProvenanceError, OSError, UnicodeError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    print(_summary(selections))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
