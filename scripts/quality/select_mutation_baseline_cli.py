"""Select the last passing complete mutation-score record from earlier workflow runs.

The regression check compares a run with the last *passing complete* run: the
earlier complete records are replayed oldest first with the check itself, so a
night that regressed never becomes the baseline. This helper finds that run's
score record (``mutation_regression.py build``) among the artifacts of the
earlier runs of the workflow that publishes them. The replay starts at the oldest
record inside the scanned window. It reuses the
trust-boundary helpers of ``select_stryker_history_artifact_cli`` (run identity,
redirect and digest verification, single-member archives, strict JSON) and the
bounded transport of ``download_stryker_cost_artifacts``.

Fail-closed behaviour:

* A GitHub API, redirect, digest or archive problem aborts with exit code 1.
  The check must not pass because its baseline could not be fetched.
* A record that is malformed, belongs to another tool, is not older than the
  current run, is incomplete or regressed against the last passing record is
  skipped and reported. It is never a baseline.
* ``has_baseline=false`` is reported only when the run listing succeeded and
  no earlier passing complete record exists.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import re
import sys
import time
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.quality import download_stryker_cost_artifacts as transport
from scripts.quality import mutation_regression as regression
from scripts.quality import select_stryker_history_artifact_cli as history

RECORD_MEMBER = "mutation-score-record.json"
MAX_RUNS_SCANNED = 30
MAX_CALLS = 160
MAX_SECONDS = 120.0
MAX_AGE = timedelta(days=90)
_ARTIFACT_PAGES = 5
_EVENT = re.compile(r"[a-z_]+$")
_PREFIX = re.compile(r"[a-z0-9][a-z0-9._-]*-$")


@dataclass(frozen=True)
class BaselineArguments:
    """Where to look and which nightly run the new record belongs to."""

    repository: str
    current_run_id: int
    nightly_run_id: str
    workflow_path: str
    events: tuple[str, ...]
    branch: str
    tool: str
    artifact_prefix: str


@dataclass(frozen=True)
class BaselineSelection:
    record: dict[str, Any] | None
    diagnostic: str
    skipped: list[str] = field(default_factory=list)
    history_records: list[dict[str, Any]] = field(default_factory=list)


def budgeted(request: transport.RequestTransport) -> transport.RequestTransport:
    remaining = MAX_CALLS
    deadline = time.monotonic() + MAX_SECONDS

    def bounded(item: transport.Request, limit: int) -> transport.HttpResponse:
        nonlocal remaining
        if remaining <= 0 or time.monotonic() >= deadline:
            raise history.InvalidHistory("baseline search budget exhausted")
        remaining -= 1
        try:
            response = request(item, limit)
        except (OSError, transport.ArtifactDownloadError) as error:
            raise history.InvalidHistory("baseline API request failed") from error
        if not isinstance(response.body, bytes) or len(response.body) > limit:
            raise history.InvalidHistory("baseline response violates its bounds")
        return response

    return bounded


def _validate(arguments: BaselineArguments, token: str) -> None:
    if (
        history._REPOSITORY.fullmatch(arguments.repository) is None
        or any(part in {".", ".."} for part in arguments.repository.split("/"))
        or history._BRANCH.fullmatch(arguments.branch) is None
        or history._WORKFLOW_PATH.fullmatch(arguments.workflow_path) is None
        or type(arguments.current_run_id) is not int
        or arguments.current_run_id < 1
        or regression._DECIMAL.fullmatch(arguments.nightly_run_id) is None
        or arguments.tool not in regression.TOOLS
        or not arguments.events
        or any(_EVENT.fullmatch(event) is None for event in arguments.events)
        or _PREFIX.fullmatch(arguments.artifact_prefix) is None
        or not token
    ):
        raise history.InvalidHistory("baseline search arguments are invalid")


def recent(run: dict[str, Any], now: datetime) -> bool:
    created = run.get("created_at")
    if not isinstance(created, str):
        return False
    try:
        parsed = datetime.fromisoformat(created.replace("Z", "+00:00"))
    except ValueError:
        return False
    return parsed.tzinfo is not None and now - MAX_AGE <= parsed <= now


def artifact_catalog(
    api: str, run_id: int, token: str, request: transport.RequestTransport
) -> list[Any]:
    artifacts: list[Any] = []
    expected_total: int | None = None
    for page in range(1, _ARTIFACT_PAGES + 1):
        catalog = history._api_json(
            f"{api}/actions/runs/{run_id}/artifacts?per_page=100&page={page}",
            token,
            request,
        )
        count = catalog.get("total_count")
        records = catalog.get("artifacts")
        if (
            type(count) is not int
            or count < 0
            or not isinstance(records, list)
            or len(records) > 100
            or (expected_total is not None and count != expected_total)
        ):
            raise history.InvalidHistory("artifact catalog is malformed")
        expected_total = count
        artifacts.extend(records)
        if len(artifacts) == count:
            return artifacts
        if not records or len(artifacts) > count:
            raise history.InvalidHistory("artifact catalog is partial")
    raise history.InvalidHistory("artifact catalog exceeded its page bound")


def record_artifacts(
    prefix: str, run: dict[str, Any], artifacts: list[Any]
) -> list[tuple[str, int, dict[str, Any]]]:
    """Return ``(nightly run id, attempt, artifact)`` for every record artifact.

    The name carries the nightly run the record describes; the artifact itself
    must belong to ``run``, whichever workflow that is.
    """

    pattern = re.compile(rf"{re.escape(prefix)}([1-9][0-9]*)-([1-9][0-9]*)$")
    found: list[tuple[str, int, dict[str, Any]]] = []
    for item in artifacts:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str):
            raise history.InvalidHistory("artifact inventory entry is malformed")
        match = pattern.fullmatch(item["name"])
        if match is None:
            continue
        workflow_run = item.get("workflow_run")
        if (
            type(item.get("id")) is not int
            or item["id"] <= 0
            or type(item.get("size_in_bytes")) is not int
            or not 0 < item["size_in_bytes"] <= history._MAX_ZIP_BYTES
            or item.get("expired") is not False
            or not isinstance(item.get("digest"), str)
            or history._DIGEST.fullmatch(item["digest"]) is None
            or not isinstance(workflow_run, dict)
            or workflow_run.get("id") != run["id"]
            or workflow_run.get("head_sha") != run["head_sha"]
        ):
            raise history.InvalidHistory("record artifact provenance is invalid")
        found.append((match.group(1), int(match.group(2)), item))
    if len({(nightly, attempt) for nightly, attempt, _ in found}) != len(found):
        raise history.InvalidHistory("duplicate record artifact")
    return found


def _scan_records(
    arguments: BaselineArguments,
    *,
    token: str,
    request: transport.RequestTransport,
    now: datetime | None,
    skipped: list[str],
) -> Iterator[dict[str, Any]]:
    """Yield every verified record of earlier runs, newest run first."""

    _validate(arguments, token)
    bounded = budgeted(request)
    api = f"https://api.github.com/repos/{arguments.repository}"
    listing = history._api_json(
        f"{api}/actions/workflows/{arguments.workflow_path.rsplit('/', 1)[-1]}/runs"
        f"?status=completed&branch={arguments.branch}&per_page=50&page=1",
        token,
        bounded,
    )
    runs = listing.get("workflow_runs")
    total = listing.get("total_count")
    if not isinstance(runs, list) or type(total) is not int or total < len(runs):
        raise history.InvalidHistory("workflow run catalog is malformed")
    moment = now or datetime.now(UTC)
    identity = history.HistoryArguments(
        repository=arguments.repository,
        current_run_id=arguments.current_run_id,
        current_run_attempt=1,
        current_source_sha="0" * 40,
        event="",
        workflow_path=arguments.workflow_path,
        branch=arguments.branch,
    )
    candidates = [
        run
        for run in runs
        if isinstance(run, dict)
        and run.get("id") != arguments.current_run_id
        and run.get("event") in arguments.events
        and run.get("head_branch") == arguments.branch
        and recent(run, moment)
    ][:MAX_RUNS_SCANNED]
    for summary in candidates:
        run_id = summary.get("id")
        if type(run_id) is not int or run_id < 1:
            raise history.InvalidHistory("workflow run id is invalid")
        run = history._api_json(f"{api}/actions/runs/{run_id}", token, bounded)
        if run.get("event") not in arguments.events:
            raise history.InvalidHistory("workflow run event changed")
        history._identity(
            run, dataclasses.replace(identity, event=run["event"]), run_id
        )
        found = record_artifacts(
            arguments.artifact_prefix,
            run,
            artifact_catalog(api, run_id, token, bounded),
        )
        if not found:
            skipped.append(f"workflow run {run_id}: no mutation record artifact")
        for nightly, attempt, artifact in sorted(
            found, key=lambda item: (int(item[0]), item[1]), reverse=True
        ):
            raw = history._download(artifact, identity, token, bounded, RECORD_MEMBER)
            try:
                record = regression.verify_record(
                    regression.parse_json_object(
                        raw, limit=regression.MAX_RECORD_BYTES, what="record"
                    )
                )
                if (
                    record["run"]["workflow_run_id"] != nightly
                    or record["run"]["run_attempt"] != attempt
                ):
                    raise regression.RecordError(
                        "record does not match its artifact name"
                    )
            except regression.RecordError as error:
                skipped.append(f"workflow run {run_id}: {error}")
                continue
            yield record


def select_baseline_record(
    arguments: BaselineArguments,
    *,
    token: str,
    request: transport.RequestTransport,
    now: datetime | None = None,
) -> BaselineSelection:
    """Return the last passing complete earlier record, or ``None`` with the reasons.

    Every record of the scanned window is read, because the last passing one is
    known only after the nights between it and the current run are judged.
    """

    skipped: list[str] = []
    records = list(
        _scan_records(arguments, token=token, request=request, now=now, skipped=skipped)
    )
    chosen, reasons = regression.select_baseline(
        records, tool=arguments.tool, current_run_id=arguments.nightly_run_id
    )
    skipped.extend(reasons)
    if chosen is not None:
        return BaselineSelection(
            chosen, "earlier passing complete record selected", skipped
        )
    return BaselineSelection(
        None, "no earlier passing complete mutation record", skipped
    )


def collect_history(
    arguments: BaselineArguments,
    *,
    token: str,
    request: transport.RequestTransport,
    limit: int,
    now: datetime | None = None,
) -> BaselineSelection:
    """Collect up to ``limit`` verified records of the tool, complete or not.

    Used only to render the dashboard trend; the regression check never reads
    this list. ``BaselineSelection.record`` is always ``None`` here and the
    collected records are returned through ``history_records``.
    """

    if type(limit) is not int or not 1 <= limit <= MAX_RUNS_SCANNED:
        raise history.InvalidHistory("history limit is invalid")
    skipped: list[str] = []
    records: list[dict[str, Any]] = []
    for record in _scan_records(
        arguments, token=token, request=request, now=now, skipped=skipped
    ):
        if record["tool"] != arguments.tool:
            skipped.append(f"run {record['run']['workflow_run_id']}: other tool")
            continue
        records.append(record)
        if len(records) == limit:
            break
    return BaselineSelection(
        None, f"{len(records)} earlier record(s) collected", skipped, records
    )


def main(
    argv: list[str] | None = None,
    *,
    token: str | None = None,
    request: transport.RequestTransport = transport._default_request,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--repository", required=True)
    parser.add_argument("--current-run-id", type=int, required=True)
    parser.add_argument("--nightly-run-id", required=True)
    parser.add_argument("--workflow-path", required=True)
    parser.add_argument("--event", action="append", required=True, dest="events")
    parser.add_argument("--branch", required=True)
    parser.add_argument("--tool", required=True)
    parser.add_argument("--artifact-prefix", required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--github-output", type=Path)
    parser.add_argument(
        "--history-dir",
        type=Path,
        help="collect earlier records here for the dashboard instead of selecting a baseline",
    )
    parser.add_argument("--history-limit", type=int, default=MAX_RUNS_SCANNED)
    options = parser.parse_args(argv)
    arguments = BaselineArguments(
        repository=options.repository,
        current_run_id=options.current_run_id,
        nightly_run_id=options.nightly_run_id,
        workflow_path=options.workflow_path,
        events=tuple(options.events),
        branch=options.branch,
        tool=options.tool,
        artifact_prefix=options.artifact_prefix,
    )
    token = os.environ.get("GH_TOKEN", "") if token is None else token
    try:
        if options.history_dir is not None:
            selection = collect_history(
                arguments,
                token=token,
                request=request,
                limit=options.history_limit,
            )
            options.history_dir.mkdir(parents=True, exist_ok=True)
            for record in selection.history_records:
                run = record["run"]
                (
                    options.history_dir
                    / f"{run['workflow_run_id']}-{run['run_attempt']}.json"
                ).write_text(
                    json.dumps(record, indent=2, sort_keys=True) + "\n",
                    encoding="utf-8",
                    newline="\n",
                )
        else:
            selection = select_baseline_record(arguments, token=token, request=request)
        if selection.record is not None and options.output is not None:
            options.output.parent.mkdir(parents=True, exist_ok=True)
            options.output.write_text(
                json.dumps(selection.record, indent=2, sort_keys=True) + "\n",
                encoding="utf-8",
                newline="\n",
            )
        if options.github_output is not None:
            with options.github_output.open("a", encoding="utf-8") as stream:
                stream.write(
                    f"has_baseline={'true' if selection.record else 'false'}\n"
                )
    except (history.InvalidHistory, transport.ArtifactDownloadError, OSError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    for reason in selection.skipped:
        print(f"skipped {reason}", file=sys.stderr)
    print(selection.diagnostic)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
