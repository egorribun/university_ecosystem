"""The recorder picks one finished, unrecorded nightly run and never guesses."""

from __future__ import annotations

import json
import runpy
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from scripts.quality import select_nightly_mutation_run_cli as chooser
from scripts.quality.download_stryker_cost_artifacts import (
    ArtifactDownloadError,
    HttpResponse,
    Request,
)
from scripts.quality.select_stryker_history_artifact_cli import InvalidHistory

REPO = "example/university-ecosystem"
NIGHTLY = ".github/workflows/nightly-full-gate.yml"
RECORDER = ".github/workflows/mutation-score-record.yml"
PREFIX = "mutation-score-record-stryker-"
REFUSAL = "mutation-score-refusal-stryker-"
NOW = datetime(2026, 12, 16, 12, 0, tzinfo=UTC)
SHA = "c" * 40


class Network:
    """Fake GitHub with nightly runs, record artifacts and recorder runs."""

    def __init__(self) -> None:
        self.runs: list[Any] = []
        self.details: dict[int, dict[str, Any]] = {}
        self.records: dict[str, list[Any]] = {}
        self.listing_override: dict[str, Any] | None = None
        self.lookup_override: dict[str, Any] | None = None
        self.listing_status = 200
        self.calls: list[str] = []
        self.fail_with: Exception | None = None

    def nightly(
        self,
        run_id: int,
        *,
        attempt: int = 1,
        status: str = "completed",
        detail_status: str | None = None,
        conclusion: Any = "failure",
        event: str = "schedule",
        branch: str = "main",
        age_days: float = 1,
        created_at: Any = "unset",
        detail: dict[str, Any] | None = None,
    ) -> None:
        created = (
            (NOW - timedelta(days=age_days)).isoformat()
            if created_at == "unset"
            else created_at
        )
        self.runs.append(
            {
                "id": run_id,
                "status": status,
                "event": event,
                "head_branch": branch,
                "created_at": created,
            }
        )
        self.details[run_id] = {
            "id": run_id,
            "status": detail_status or status,
            "conclusion": conclusion,
            "event": event,
            "path": NIGHTLY,
            "head_branch": branch,
            "head_sha": SHA,
            "run_attempt": attempt,
            "repository": {"full_name": REPO},
            **(detail or {}),
        }

    def recorded(
        self,
        nightly: int,
        attempt: int = 1,
        *,
        recorder: int = 9000,
        expired: bool = False,
        recorder_detail: dict[str, Any] | None = None,
        entry: Any = None,
        prefix: str = PREFIX,
    ) -> None:
        name = f"{prefix}{nightly}-{attempt}"
        self.details[recorder] = {
            "id": recorder,
            "path": RECORDER,
            "head_branch": "main",
            "event": "schedule",
            "repository": {"full_name": REPO},
            **(recorder_detail or {}),
        }
        self.records.setdefault(name, []).append(
            entry
            if entry is not None
            else {"name": name, "expired": expired, "workflow_run": {"id": recorder}}
        )

    def __call__(self, request: Request, maximum_bytes: int) -> HttpResponse:
        self.calls.append(request.full_url)
        if self.fail_with is not None:
            raise self.fail_with
        url = request.full_url
        if "/actions/workflows/" in url:
            assert "branch=main&per_page=50&page=1" in url
            payload = self.listing_override or {
                "total_count": len(self.runs),
                "workflow_runs": self.runs,
            }
            return HttpResponse(self.listing_status, {}, json.dumps(payload).encode())
        if "/actions/artifacts?name=" in url:
            name = url.split("name=")[1].split("&")[0]
            items = self.records.get(name, [])
            payload = self.lookup_override or {
                "total_count": len(items),
                "artifacts": items,
            }
            return HttpResponse(200, {}, json.dumps(payload).encode())
        run_id = int(url.rsplit("/", 1)[1])
        return HttpResponse(200, {}, json.dumps(self.details[run_id]).encode())


def _arguments(**overrides: Any) -> chooser.NightlyArguments:
    values: dict[str, Any] = {
        "repository": REPO,
        "nightly_workflow_path": NIGHTLY,
        "recorder_workflow_path": RECORDER,
        "nightly_events": ("schedule", "workflow_dispatch"),
        "branch": "main",
        "artifact_prefix": PREFIX,
        "window_days": 7,
    }
    values.update(overrides)
    return chooser.NightlyArguments(**values)


def _choose(network: Network, **overrides: Any) -> chooser.NightlyChoice:
    return chooser.choose_nightly_run(
        _arguments(**overrides), token="token", request=network, now=NOW
    )


def test_the_oldest_unrecorded_finished_run_is_chosen() -> None:
    network = Network()
    network.nightly(300)
    network.nightly(290, conclusion="cancelled", attempt=2)
    network.nightly(280)
    network.nightly(270)
    network.recorded(300)
    network.recorded(290, 2)
    network.recorded(
        280, recorder=9001, recorder_detail={"event": "repository_dispatch"}
    )

    choice = _choose(network)

    assert (choice.run_id, choice.run_attempt) == (270, 1)
    assert (choice.head_sha, choice.conclusion) == (SHA, "failure")
    assert choice.pending == [] and choice.notes == []


def test_a_run_that_is_still_running_is_left_for_the_next_time() -> None:
    network = Network()
    network.nightly(300, status="in_progress", conclusion=None)
    network.nightly(290, status="queued", conclusion=None)
    network.nightly(280, detail_status="in_progress", conclusion=None)
    network.nightly(270)
    network.recorded(270)

    choice = _choose(network)

    assert choice.run_id is None
    assert choice.pending == [300, 290, 280]
    assert not any("/runs/300" in call or "/runs/290" in call for call in network.calls)


def test_an_unrecorded_run_waits_while_a_newer_one_is_running() -> None:
    network = Network()
    network.nightly(300, status="in_progress", conclusion=None)
    network.nightly(290)

    choice = _choose(network)

    assert choice.run_id == 290
    assert choice.pending == [300]


def test_a_new_attempt_of_a_recorded_run_is_recorded_again() -> None:
    network = Network()
    network.nightly(300, attempt=2)
    network.recorded(300, 1)

    choice = _choose(network)

    assert (choice.run_id, choice.run_attempt) == (300, 2)


def test_nothing_is_due_when_every_finished_run_has_a_record() -> None:
    network = Network()
    network.nightly(300)
    network.recorded(300)

    choice = _choose(network)

    assert choice.run_id is None
    assert _choose(Network()).run_id is None


@pytest.mark.parametrize(
    "case",
    [
        {"event": "push"},
        {"branch": "feature"},
        {"age_days": 8},
        {"age_days": -1},
        {"created_at": None},
        {"created_at": "not-a-date"},
        {"created_at": "2026-12-15T01:00:00"},
    ],
)
def test_runs_outside_the_trusted_window_are_not_candidates(
    case: dict[str, Any],
) -> None:
    network = Network()
    network.nightly(300, **case)
    network.runs.append("not-a-run")

    choice = _choose(network)

    assert choice.run_id is None
    assert not any("/runs/300" in call for call in network.calls)


def test_a_foreign_or_expired_artifact_does_not_count_as_a_record() -> None:
    network = Network()
    network.nightly(300)
    network.nightly(290)
    network.nightly(280)
    network.nightly(270)
    network.recorded(300, recorder_detail={"path": ".github/workflows/other.yml"})
    network.recorded(290, recorder=9001, recorder_detail={"head_branch": "feature"})
    network.recorded(280, recorder=9002, expired=True)
    network.recorded(270, recorder=9003, recorder_detail={"id": 1})

    choice = _choose(network)

    assert choice.run_id == 270
    assert choice.notes == [
        f"{PREFIX}300-1: ignored an artifact of run 9000",
        f"{PREFIX}290-1: ignored an artifact of run 9001",
        f"{PREFIX}270-1: ignored an artifact of run 9003",
    ]
    network = Network()
    network.nightly(300)
    network.recorded(300, recorder_detail={"repository": {"full_name": "other/repo"}})
    assert _choose(network).run_id == 300
    network = Network()
    network.nightly(300)
    network.recorded(300, recorder_detail={"repository": None})
    assert _choose(network).run_id == 300


@pytest.mark.parametrize(
    ("detail", "message"),
    [
        ({"event": "push"}, "event changed"),
        ({"path": ".github/workflows/other.yml"}, "identity mismatch"),
        ({"id": 1}, "identity mismatch"),
        # The recorder reads the sources of this commit: a full SHA, nothing else.
        ({"head_sha": None}, "identity mismatch"),
        ({"head_sha": "main"}, "identity mismatch"),
        ({"head_sha": "C" * 40}, "identity mismatch"),
        ({"head_sha": "c" * 39}, "identity mismatch"),
        ({"head_sha": "c" * 40 + "\n"}, "identity mismatch"),
        ({"head_sha": "c" * 40 + "/../x"}, "identity mismatch"),
        ({"conclusion": None}, "no valid conclusion"),
        ({"conclusion": "Bad Value\nx"}, "no valid conclusion"),
        ({"conclusion": 7}, "no valid conclusion"),
    ],
)
def test_nightly_run_detail_must_be_exact(detail: dict[str, Any], message: str) -> None:
    network = Network()
    network.nightly(300, detail=detail)

    with pytest.raises(InvalidHistory, match=message):
        _choose(network)


def test_invalid_nightly_run_ids_fail_closed() -> None:
    network = Network()
    network.nightly(300)
    network.runs[0]["id"] = "300"
    with pytest.raises(InvalidHistory, match="run id is invalid"):
        _choose(network)
    network.runs[0]["id"] = 0
    with pytest.raises(InvalidHistory, match="run id is invalid"):
        _choose(network)


@pytest.mark.parametrize(
    "lookup",
    [
        {"total_count": "1", "artifacts": []},
        {"total_count": 1, "artifacts": "x"},
        {"total_count": 2, "artifacts": [{}]},
        {"total_count": 101, "artifacts": [{}] * 101},
        {"total_count": 1, "artifacts": ["entry"]},
        {"total_count": 1, "artifacts": [{"name": "other"}]},
        {"total_count": 1, "artifacts": [{"name": f"{PREFIX}300-1", "expired": False}]},
        {
            "total_count": 1,
            "artifacts": [
                {
                    "name": f"{PREFIX}300-1",
                    "expired": False,
                    "workflow_run": {"id": "9"},
                }
            ],
        },
    ],
)
def test_a_malformed_record_lookup_fails_closed(lookup: dict[str, Any]) -> None:
    network = Network()
    network.nightly(300)
    network.lookup_override = lookup

    with pytest.raises(InvalidHistory, match="lookup"):
        _choose(network)


@pytest.mark.parametrize(
    ("listing", "status", "message"),
    [
        ({"workflow_runs": [], "total_count": 0}, 500, "non-success"),
        ({"workflow_runs": "x", "total_count": 0}, 200, "catalog is malformed"),
        ({"workflow_runs": [], "total_count": "0"}, 200, "catalog is malformed"),
        ({"workflow_runs": [{}, {}], "total_count": 1}, 200, "catalog is malformed"),
    ],
)
def test_a_broken_listing_fails_closed(
    listing: dict[str, Any], status: int, message: str
) -> None:
    network = Network()
    network.listing_override = listing
    network.listing_status = status

    with pytest.raises(InvalidHistory, match=message):
        _choose(network)


@pytest.mark.parametrize(
    "overrides",
    [
        {"repository": "bad repo"},
        {"repository": "../x"},
        {"branch": "bad branch"},
        {"nightly_workflow_path": "scripts/x.yml"},
        {"recorder_workflow_path": "scripts/x.yml"},
        {"nightly_events": ()},
        {"nightly_events": ("Push",)},
        {"artifact_prefix": "Bad Prefix"},
        {"window_days": 0},
        {"window_days": 61},
        {"window_days": True},
    ],
)
def test_arguments_are_validated_before_any_request(overrides: dict[str, Any]) -> None:
    network = Network()

    with pytest.raises(InvalidHistory, match="arguments are invalid"):
        _choose(network, **overrides)
    assert network.calls == []
    with pytest.raises(InvalidHistory, match="arguments are invalid"):
        chooser.choose_nightly_run(_arguments(), token="", request=network)


def test_the_candidate_count_and_call_budget_are_bounded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    network = Network()
    for run_id in (300, 290, 280):
        network.nightly(run_id)
        network.recorded(run_id)
    monkeypatch.setattr(chooser, "MAX_CANDIDATES", 2)
    _choose(network)
    assert sum("/actions/artifacts?name=" in call for call in network.calls) == 2

    monkeypatch.setattr(chooser.baseline, "MAX_CALLS", 2)
    with pytest.raises(InvalidHistory, match="budget exhausted"):
        _choose(network)


def test_a_transport_failure_aborts() -> None:
    network = Network()
    network.nightly(300)
    network.fail_with = ArtifactDownloadError("offline")

    with pytest.raises(InvalidHistory, match="request failed"):
        _choose(network)


CLI_ARGUMENTS = [
    "--repository",
    REPO,
    "--nightly-workflow-path",
    NIGHTLY,
    "--recorder-workflow-path",
    RECORDER,
    "--nightly-event",
    "schedule",
    "--branch",
    "main",
    "--artifact-prefix",
    PREFIX,
]


def _fresh(network: Network) -> Network:
    for run in network.runs:
        run["created_at"] = datetime.now(UTC).isoformat()
    return network


def test_cli_reports_the_run_to_record_and_the_runs_left_for_later(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    network = Network()
    network.nightly(300, status="in_progress", conclusion=None)
    network.nightly(290, conclusion="timed_out")
    network.nightly(280)
    network.recorded(280)
    network.recorded(290, recorder=9001, recorder_detail={"path": "x"})
    output = tmp_path / "github-output"

    code = chooser.main(
        [*CLI_ARGUMENTS, "--github-output", str(output)],
        token="t",
        request=_fresh(network),
    )

    assert code == 0
    assert output.read_text("utf-8").splitlines() == [
        "has_run=true",
        "nightly_run_id=290",
        "nightly_run_attempt=1",
        f"nightly_head_sha={SHA}",
        "nightly_conclusion=timed_out",
        "nightly_event=schedule",
    ]
    printed = capsys.readouterr()
    assert "left for later: nightly run 300 is not completed" in printed.out
    assert "record nightly run 290 attempt 1 (timed_out)" in printed.out
    assert "ignored an artifact of run 9001" in printed.err


def test_cli_reports_nothing_due_and_fails_closed_on_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    output = tmp_path / "github-output"
    assert (
        chooser.main(
            [*CLI_ARGUMENTS, "--github-output", str(output)],
            token="t",
            request=Network(),
        )
        == 0
    )
    assert output.read_text("utf-8") == "has_run=false\n"
    assert "no completed nightly run is waiting for a record" in capsys.readouterr().out
    assert chooser.main(CLI_ARGUMENTS, token="t", request=Network()) == 0

    monkeypatch.delenv("GH_TOKEN", raising=False)
    assert chooser.main(CLI_ARGUMENTS, request=Network()) == 1
    assert "arguments are invalid" in capsys.readouterr().err
    monkeypatch.setenv("GH_TOKEN", "from-env")
    assert chooser.main(CLI_ARGUMENTS, request=Network()) == 0

    broken = Network()
    broken.listing_status = 502
    assert chooser.main(CLI_ARGUMENTS, token="t", request=broken) == 1
    unwritable = tmp_path / "directory"
    unwritable.mkdir()
    assert (
        chooser.main(
            [*CLI_ARGUMENTS, "--github-output", str(unwritable)],
            token="t",
            request=Network(),
        )
        == 1
    )


def test_module_runs_as_a_script(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    root = Path(__file__).resolve().parents[1]
    monkeypatch.setattr(sys, "argv", ["select_nightly_mutation_run_cli.py", "--help"])

    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(
            str(root / "scripts/quality/select_nightly_mutation_run_cli.py"),
            run_name="__main__",
        )

    assert exit_info.value.code == 0
    assert "usage:" in capsys.readouterr().out


def test_a_refused_attempt_is_not_chosen_again_but_a_new_attempt_is() -> None:
    network = Network()
    network.nightly(300, attempt=2)
    network.nightly(290)
    network.nightly(280)
    network.recorded(300, 1, prefix=REFUSAL)
    network.recorded(290, prefix=REFUSAL)

    choice = _choose(network, refusal_prefix=REFUSAL)

    # 290 was refused, 300 has a new attempt: the oldest run still due is 280.
    assert (choice.run_id, choice.run_attempt, choice.event) == (280, 1, "schedule")
    network.recorded(280)
    choice = _choose(network, refusal_prefix=REFUSAL)
    assert (choice.run_id, choice.run_attempt) == (300, 2)
    # Without the refusal prefix a refusal note means nothing.
    assert _choose(network).run_id == 290


def test_only_the_recorder_can_refuse_an_attempt() -> None:
    network = Network()
    network.nightly(300)
    network.recorded(
        300, prefix=REFUSAL, recorder_detail={"path": ".github/workflows/x.yml"}
    )

    choice = _choose(network, refusal_prefix=REFUSAL)

    assert choice.run_id == 300
    assert choice.notes == [f"{REFUSAL}300-1: ignored an artifact of run 9000"]


def test_one_record_per_run_closes_every_later_attempt() -> None:
    network = Network()
    network.nightly(300, attempt=3)
    network.recorded(300, 1)

    assert _choose(network, record_scope="run").run_id is None
    assert _choose(network, record_scope="attempt").run_id == 300


def test_one_record_per_run_still_retries_after_a_refused_attempt() -> None:
    network = Network()
    network.nightly(300, attempt=2)
    network.recorded(300, 1, prefix=REFUSAL)

    choice = _choose(network, record_scope="run", refusal_prefix=REFUSAL)

    assert (choice.run_id, choice.run_attempt) == (300, 2)


@pytest.mark.parametrize(
    "overrides", [{"record_scope": "night"}, {"refusal_prefix": "no spaces"}]
)
def test_the_record_scope_and_refusal_prefix_are_validated(
    overrides: dict[str, Any],
) -> None:
    network = Network()
    with pytest.raises(InvalidHistory, match="arguments are invalid"):
        _choose(network, **overrides)
    assert network.calls == []


def test_cli_passes_the_scope_and_refusal_prefix_to_the_search(
    capsys: pytest.CaptureFixture[str],
) -> None:
    network = Network()
    network.nightly(300, attempt=2)
    network.recorded(300, 1)

    code = chooser.main(
        [*CLI_ARGUMENTS, "--record-scope", "run", "--refusal-prefix", REFUSAL],
        token="t",
        request=_fresh(network),
    )

    assert code == 0
    assert "no completed nightly run is waiting" in capsys.readouterr().out
