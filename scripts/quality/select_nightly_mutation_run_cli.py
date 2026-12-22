"""Choose the finished nightly run whose mutation score is not recorded yet.

The recording workflow runs on a schedule and never edits the nightly workflow.
Each invocation records at most one nightly run per tool, the *oldest* finished
run in the window that has no record yet, so that every run is judged against
the run before it. Rules, all fail-closed:

* A nightly run that is not completed (queued, running or being re-run) is left
  for a later invocation and is never recorded early.
* A run counts as recorded only when a non-expired record artifact with the exact
  name exists and belongs to a run of the recording workflow on the same branch;
  an artifact of another workflow with that name does not block recording.
* The record scope says what such a record closes: ``attempt`` closes that run
  attempt, ``run`` closes the run, so no later attempt gets a second record.
* A refusal note of the recording workflow (``--refusal-prefix``) closes the one
  attempt whose evidence could not be recorded, so that newer runs are not held
  back; a new attempt of the run is chosen again.
* A completed run is chosen whatever its conclusion. What its evidence allows is
  decided by the steps that read it.
* An API, identity or catalog problem aborts with exit code 1 instead of
  guessing; ``has_run=false`` means the listing succeeded and nothing is due.

Two invocations that overlap are serialised by the workflow's concurrency group;
the exact-name check makes the second one a no-op.
"""

from __future__ import annotations

import argparse
import dataclasses
import os
import re
import sys
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.quality import download_stryker_cost_artifacts as transport
from scripts.quality import select_mutation_baseline_cli as baseline
from scripts.quality import select_stryker_history_artifact_cli as history

MAX_CANDIDATES = 30
_RECORDER_EVENTS = frozenset({"schedule", "repository_dispatch"})
_RECORD_SCOPES = ("attempt", "run")


@dataclass(frozen=True)
class NightlyArguments:
    repository: str
    nightly_workflow_path: str
    recorder_workflow_path: str
    nightly_events: tuple[str, ...]
    branch: str
    artifact_prefix: str
    window_days: int
    refusal_prefix: str | None = None
    record_scope: str = "attempt"


@dataclass(frozen=True)
class NightlyChoice:
    run_id: int | None
    run_attempt: int | None
    head_sha: str | None
    conclusion: str | None
    pending: list[int] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    event: str | None = None


def _validate(arguments: NightlyArguments, token: str) -> None:
    if (
        history._REPOSITORY.fullmatch(arguments.repository) is None
        or any(part in {".", ".."} for part in arguments.repository.split("/"))
        or history._BRANCH.fullmatch(arguments.branch) is None
        or history._WORKFLOW_PATH.fullmatch(arguments.nightly_workflow_path) is None
        or history._WORKFLOW_PATH.fullmatch(arguments.recorder_workflow_path) is None
        or not arguments.nightly_events
        or any(
            re.fullmatch(r"[a-z_]+", event) is None
            for event in arguments.nightly_events
        )
        or baseline._PREFIX.fullmatch(arguments.artifact_prefix) is None
        or type(arguments.window_days) is not int
        or not 1 <= arguments.window_days <= 60
        or (
            arguments.refusal_prefix is not None
            and baseline._PREFIX.fullmatch(arguments.refusal_prefix) is None
        )
        or arguments.record_scope not in _RECORD_SCOPES
        or not token
    ):
        raise history.InvalidHistory("nightly run search arguments are invalid")


def _within(run: dict[str, Any], now: datetime, days: int) -> bool:
    created = run.get("created_at")
    if not isinstance(created, str):
        return False
    try:
        parsed = datetime.fromisoformat(created.replace("Z", "+00:00"))
    except ValueError:
        return False
    return parsed.tzinfo is not None and now - timedelta(days=days) <= parsed <= now


def _is_closed(
    arguments: NightlyArguments,
    api: str,
    token: str,
    request: transport.RequestTransport,
    run_id: int,
    attempt: int,
    notes: list[str],
) -> bool:
    """Whether nothing is left to record for this run attempt."""

    first = 1 if arguments.record_scope == "run" else attempt
    names = [
        f"{arguments.artifact_prefix}{run_id}-{number}"
        for number in range(attempt, first - 1, -1)
    ]
    if arguments.refusal_prefix is not None:
        names.append(f"{arguments.refusal_prefix}{run_id}-{attempt}")
    return any(
        _recorder_published(arguments, api, token, request, name, notes)
        for name in names
    )


def _recorder_published(
    arguments: NightlyArguments,
    api: str,
    token: str,
    request: transport.RequestTransport,
    name: str,
    notes: list[str],
) -> bool:
    catalog = history._api_json(
        f"{api}/actions/artifacts?name={quote(name, safe='')}&per_page=100",
        token,
        request,
    )
    count = catalog.get("total_count")
    items = catalog.get("artifacts")
    if (
        type(count) is not int
        or not isinstance(items, list)
        or count != len(items)
        or count > 100
    ):
        raise history.InvalidHistory("record artifact lookup is malformed")
    for item in items:
        workflow_run = item.get("workflow_run") if isinstance(item, dict) else None
        if not isinstance(item, dict) or item.get("name") != name:
            raise history.InvalidHistory("record artifact lookup entry is malformed")
        if item.get("expired") is not False:
            continue
        if (
            not isinstance(workflow_run, dict)
            or type(workflow_run.get("id")) is not int
        ):
            raise history.InvalidHistory("record artifact lookup entry is malformed")
        recorder = history._api_json(
            f"{api}/actions/runs/{workflow_run['id']}", token, request
        )
        if (
            recorder.get("id") == workflow_run["id"]
            and recorder.get("path") == arguments.recorder_workflow_path
            and recorder.get("head_branch") == arguments.branch
            and recorder.get("event") in _RECORDER_EVENTS
            and isinstance(recorder.get("repository"), dict)
            and recorder["repository"].get("full_name") == arguments.repository
        ):
            return True
        notes.append(f"{name}: ignored an artifact of run {workflow_run['id']}")
    return False


def choose_nightly_run(
    arguments: NightlyArguments,
    *,
    token: str,
    request: transport.RequestTransport,
    now: datetime | None = None,
) -> NightlyChoice:
    """Return the oldest completed, unrecorded nightly run in the window."""

    _validate(arguments, token)
    bounded = baseline.budgeted(request)
    api = f"https://api.github.com/repos/{arguments.repository}"
    listing = history._api_json(
        f"{api}/actions/workflows/{arguments.nightly_workflow_path.rsplit('/', 1)[-1]}"
        f"/runs?branch={arguments.branch}&per_page=50&page=1",
        token,
        bounded,
    )
    runs = listing.get("workflow_runs")
    total = listing.get("total_count")
    if not isinstance(runs, list) or type(total) is not int or total < len(runs):
        raise history.InvalidHistory("nightly run catalog is malformed")
    moment = now or datetime.now(UTC)
    candidates = [
        run
        for run in runs
        if isinstance(run, dict)
        and run.get("event") in arguments.nightly_events
        and run.get("head_branch") == arguments.branch
        and _within(run, moment, arguments.window_days)
    ][:MAX_CANDIDATES]
    identity = history.HistoryArguments(
        repository=arguments.repository,
        current_run_id=1,
        current_run_attempt=1,
        current_source_sha="0" * 40,
        event="",
        workflow_path=arguments.nightly_workflow_path,
        branch=arguments.branch,
    )
    pending: list[int] = []
    notes: list[str] = []
    due: list[dict[str, Any]] = []
    for summary in candidates:
        run_id = summary.get("id")
        if type(run_id) is not int or run_id < 1:
            raise history.InvalidHistory("nightly run id is invalid")
        if summary.get("status") != "completed":
            pending.append(run_id)
            continue
        run = history._api_json(f"{api}/actions/runs/{run_id}", token, bounded)
        if run.get("event") not in arguments.nightly_events:
            raise history.InvalidHistory("nightly run event changed")
        history._identity(
            run, dataclasses.replace(identity, event=run["event"]), run_id
        )
        if run.get("status") != "completed":
            pending.append(run_id)
            continue
        conclusion = run.get("conclusion")
        if (
            not isinstance(conclusion, str)
            or re.fullmatch(r"[a-z_]+", conclusion) is None
        ):
            raise history.InvalidHistory(
                "completed nightly run has no valid conclusion"
            )
        if not _is_closed(
            arguments, api, token, bounded, run_id, run["run_attempt"], notes
        ):
            due.append(run)
    if not due:
        return NightlyChoice(None, None, None, None, pending, notes)
    oldest = min(due, key=lambda run: (run["id"], run["run_attempt"]))
    return NightlyChoice(
        oldest["id"],
        oldest["run_attempt"],
        oldest["head_sha"],
        oldest["conclusion"],
        pending,
        notes,
        oldest["event"],
    )


def main(
    argv: list[str] | None = None,
    *,
    token: str | None = None,
    request: transport.RequestTransport = transport._default_request,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--repository", required=True)
    parser.add_argument("--nightly-workflow-path", required=True)
    parser.add_argument("--recorder-workflow-path", required=True)
    parser.add_argument(
        "--nightly-event", action="append", required=True, dest="events"
    )
    parser.add_argument("--branch", required=True)
    parser.add_argument("--artifact-prefix", required=True)
    parser.add_argument("--window-days", type=int, default=7)
    parser.add_argument("--refusal-prefix")
    parser.add_argument("--record-scope", choices=_RECORD_SCOPES, default="attempt")
    parser.add_argument("--github-output", type=Path)
    options = parser.parse_args(argv)
    arguments = NightlyArguments(
        repository=options.repository,
        nightly_workflow_path=options.nightly_workflow_path,
        recorder_workflow_path=options.recorder_workflow_path,
        nightly_events=tuple(options.events),
        branch=options.branch,
        artifact_prefix=options.artifact_prefix,
        window_days=options.window_days,
        refusal_prefix=options.refusal_prefix,
        record_scope=options.record_scope,
    )
    try:
        choice = choose_nightly_run(
            arguments,
            token=os.environ.get("GH_TOKEN", "") if token is None else token,
            request=request,
        )
        if options.github_output is not None:
            lines = [f"has_run={'true' if choice.run_id else 'false'}"]
            if choice.run_id:
                lines += [
                    f"nightly_run_id={choice.run_id}",
                    f"nightly_run_attempt={choice.run_attempt}",
                    f"nightly_head_sha={choice.head_sha}",
                    f"nightly_conclusion={choice.conclusion}",
                    f"nightly_event={choice.event}",
                ]
            with options.github_output.open("a", encoding="utf-8") as stream:
                stream.write("\n".join(lines) + "\n")
    except (history.InvalidHistory, transport.ArtifactDownloadError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    for note in choice.notes:
        print(f"note: {note}", file=sys.stderr)
    for run_id in choice.pending:
        print(f"left for later: nightly run {run_id} is not completed")
    if choice.run_id:
        print(
            f"record nightly run {choice.run_id} attempt {choice.run_attempt} "
            f"({choice.conclusion})"
        )
    else:
        print("no completed nightly run is waiting for a record")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
