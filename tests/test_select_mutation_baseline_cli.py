"""The mutation baseline selector only returns verified, complete, older records."""

from __future__ import annotations

import hashlib
import io
import json
import runpy
import sys
import zipfile
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from scripts.quality import mutation_regression as mr
from scripts.quality import select_mutation_baseline_cli as selector
from scripts.quality.download_stryker_cost_artifacts import (
    ArtifactDownloadError,
    HttpResponse,
    Request,
)
from scripts.quality.select_stryker_history_artifact_cli import InvalidHistory

REPO = "example/university-ecosystem"
WORKFLOW = ".github/workflows/mutation-score-record.yml"
PREFIX = "mutation-score-record-stryker-"
NOW = datetime(2026, 12, 16, 12, 0, tzinfo=UTC)
HEAD = "d" * 40
CDN = "https://pipelines.actions.githubusercontent.com/artifacts/{id}?signature=ok"


def _entry(killed: int, survived: int, key: str = "k") -> dict[str, Any]:
    counts = dict.fromkeys(mr.COUNT_FIELDS, 0)
    counts["killed"], counts["survived"] = killed, survived
    return {
        "component": "frontend",
        "tier0": False,
        "counts": counts,
        "universe_sha256": hashlib.sha256(key.encode()).hexdigest(),
    }


def _record(
    nightly_run: str,
    *,
    tool: str = "stryker",
    complete: bool = True,
    counts: tuple[int, int] = (9, 1),
) -> dict[str, Any]:
    return mr._finish_record(
        tool=tool,
        generated_at="2026-12-15T01:00:00Z",
        run={
            "workflow_run_id": nightly_run,
            "run_attempt": 1,
            "source_sha": HEAD,
            "shard_count": 1,
            "shards_present": [0],
        },
        reasons=[] if complete else ["shard-000 is missing"],
        files={"src/a.ts": _entry(*counts)} if complete else {},
    )


def _zip(member: str, payload: bytes) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(member, payload)
    return buffer.getvalue()


def _archive(record: object, member: str = selector.RECORD_MEMBER) -> bytes:
    return _zip(member, json.dumps(record).encode())


class Network:
    """One fake GitHub: runs, their artifacts and the signed archive CDN."""

    def __init__(self) -> None:
        self.runs: list[Any] = []
        self.details: dict[int, dict[str, Any]] = {}
        self.artifacts: dict[int, list[Any]] = {}
        self.archives: dict[int, bytes] = {}
        self.calls: list[str] = []
        self.listing_status = 200
        self.redirect_status = 302
        self.listing_override: dict[str, Any] | None = None
        self.catalog: Callable[[int], dict[str, Any]] | None = None
        self.page_size = 100
        self.fail_with: Exception | None = None
        self.body_override: Any = None

    def add_run(
        self,
        run_id: int,
        *,
        record: object | None = None,
        archive: bytes | None = None,
        event: str = "workflow_run",
        branch: str = "main",
        age_days: float = 1,
        attempt: int = 1,
        nightly: str | None = None,
        artifact: dict[str, Any] | None = None,
        detail: dict[str, Any] | None = None,
        created_at: Any = "unset",
    ) -> None:
        created = (
            (NOW - timedelta(days=age_days)).isoformat()
            if created_at == "unset"
            else created_at
        )
        self.runs.append(
            {
                "id": run_id,
                "event": event,
                "head_branch": branch,
                "created_at": created,
            }
        )
        self.details[run_id] = {
            "id": run_id,
            "event": event,
            "path": WORKFLOW,
            "head_branch": branch,
            "head_sha": HEAD,
            "run_attempt": attempt,
            "repository": {"full_name": REPO},
            **(detail or {}),
        }
        if record is None and archive is None:
            self.artifacts[run_id] = []
            return
        payload = archive if archive is not None else _archive(record)
        described = record["run"] if isinstance(record, dict) else {}
        artifact_id = run_id * 10 + attempt
        self.archives[artifact_id] = payload
        self.artifacts[run_id] = [
            {
                "id": artifact_id,
                "name": (
                    f"{PREFIX}{nightly or described.get('workflow_run_id', '1')}"
                    f"-{described.get('run_attempt', 1)}"
                ),
                "expired": False,
                "size_in_bytes": len(payload),
                "digest": f"sha256:{hashlib.sha256(payload).hexdigest()}",
                "workflow_run": {"id": run_id, "head_sha": HEAD},
                **(artifact or {}),
            }
        ]

    def _json(self, value: Any, status: int = 200) -> HttpResponse:
        body = (
            json.dumps(value).encode()
            if self.body_override is None
            else self.body_override
        )
        return HttpResponse(status=status, headers={}, body=body)

    def __call__(self, request: Request, maximum_bytes: int) -> HttpResponse:
        self.calls.append(request.full_url)
        if self.fail_with is not None:
            raise self.fail_with
        url = request.full_url
        if "/actions/workflows/" in url:
            assert "status=completed&branch=main&per_page=50" in url
            return self._json(
                self.listing_override
                or {"total_count": len(self.runs), "workflow_runs": self.runs},
                self.listing_status,
            )
        if "/artifacts?per_page=100&page=" in url:
            page = int(url.rsplit("page=", 1)[1])
            if self.catalog is not None:
                return self._json(self.catalog(page))
            run_id = int(url.split("/actions/runs/")[1].split("/")[0])
            items = self.artifacts[run_id]
            window = items[(page - 1) * self.page_size : page * self.page_size]
            return self._json({"total_count": len(items), "artifacts": window})
        if "/actions/runs/" in url:
            return self._json(self.details[int(url.rsplit("/", 1)[1])])
        if url.endswith("/zip"):
            artifact_id = int(url.split("/artifacts/")[1].split("/")[0])
            return HttpResponse(
                status=self.redirect_status,
                headers={"Location": CDN.format(id=artifact_id)},
                body=b"",
            )
        artifact_id = int(url.split("/artifacts/")[1].split("?")[0])
        return HttpResponse(status=200, headers={}, body=self.archives[artifact_id])


def _arguments(**overrides: Any) -> selector.BaselineArguments:
    values: dict[str, Any] = {
        "repository": REPO,
        "current_run_id": 900,
        "nightly_run_id": "500",
        "workflow_path": WORKFLOW,
        "events": ("workflow_run", "schedule"),
        "branch": "main",
        "tool": "stryker",
        "artifact_prefix": PREFIX,
    }
    values.update(overrides)
    return selector.BaselineArguments(**values)


def _select(network: Network, **overrides: Any) -> selector.BaselineSelection:
    return selector.select_baseline_record(
        _arguments(**overrides), token="token", request=network, now=NOW
    )


def test_newest_complete_record_wins_and_every_skip_is_explained() -> None:
    network = Network()
    network.add_run(890, record=_record("480", complete=False))
    network.add_run(880)
    network.add_run(870, archive=_archive(["not", "a", "record"]))
    network.add_run(860, record=_record("470", tool="mutmut"))
    network.add_run(850, record=_record("600"))
    network.add_run(840, record=_record("460"))
    network.add_run(830, record=_record("450"))

    selection = _select(network)

    assert selection.record is not None
    assert selection.record["run"]["workflow_run_id"] == "460"
    assert selection.diagnostic == "earlier passing complete record selected"
    assert selection.skipped == [
        "workflow run 880: no mutation record artifact",
        "workflow run 870: record must be a JSON object",
        "run 480: incomplete, never a baseline",
        "run 470: belongs to mutmut",
        "run 600: is not older than the current run",
    ]
    # The last passing record is known only after every night in the window is
    # judged, so the oldest run is read as well.
    assert any("/runs/830" in call for call in network.calls)


def test_the_last_passing_record_is_selected_not_the_newest_complete_one() -> None:
    network = Network()
    network.add_run(890, record=_record("480", counts=(70, 30)))
    network.add_run(880, record=_record("470", counts=(90, 10)))
    network.add_run(870, record=_record("460", counts=(91, 9)))

    selection = _select(network)

    assert selection.record is not None
    assert selection.record["run"]["workflow_run_id"] == "470"
    assert selection.diagnostic == "earlier passing complete record selected"
    assert len(selection.skipped) == 1
    assert selection.skipped[0].startswith("run 480: regressed, never a baseline (")


def test_no_earlier_complete_record_is_reported_not_invented() -> None:
    network = Network()
    network.add_run(890, record=_record("480", complete=False))

    selection = _select(network)

    assert selection.record is None
    assert selection.diagnostic == "no earlier passing complete mutation record"
    assert _select(Network()).record is None


def test_one_run_may_hold_several_records_and_the_newest_nightly_is_read_first() -> (
    None
):
    network = Network()
    network.add_run(890, record=_record("470"))
    first = network.artifacts[890][0]
    newer_archive = _archive(_record("480", complete=False))
    network.archives[8902] = newer_archive
    newer = {
        **first,
        "id": 8902,
        "name": f"{PREFIX}480-1",
        "size_in_bytes": len(newer_archive),
        "digest": f"sha256:{hashlib.sha256(newer_archive).hexdigest()}",
    }
    network.artifacts[890] = [
        {"id": 1, "name": "unrelated", "expired": False},
        first,
        newer,
    ]

    selection = _select(network)

    assert selection.record is not None
    assert selection.record["run"]["workflow_run_id"] == "470"
    assert selection.skipped == ["run 480: incomplete, never a baseline"]


def test_a_record_must_match_the_nightly_run_named_by_its_artifact() -> None:
    network = Network()
    network.add_run(890, record=_record("470"), nightly="471")
    network.add_run(880, record=_record("460"), artifact={"name": f"{PREFIX}460-2"})

    selection = _select(network)

    assert selection.record is None
    assert selection.skipped == [
        "workflow run 890: record does not match its artifact name",
        "workflow run 880: record does not match its artifact name",
    ]


@pytest.mark.parametrize(
    "case",
    [
        {"event": "push"},
        {"branch": "feature"},
        {"age_days": 91},
        {"created_at": None},
        {"created_at": "not-a-date"},
        {"created_at": "2026-12-15T01:00:00"},
        {"age_days": -1},
    ],
)
def test_runs_outside_the_trusted_window_are_not_candidates(
    case: dict[str, Any],
) -> None:
    network = Network()
    network.add_run(890, record=_record("480"), **case)
    network.runs.append({**network.runs[0], "id": 900, "created_at": NOW.isoformat()})
    network.runs.append("not-a-run")

    selection = _select(network)

    assert selection.record is None
    assert not any("/runs/890" in call or "/runs/900" in call for call in network.calls)


@pytest.mark.parametrize(
    "overrides",
    [
        {"repository": "bad repo"},
        {"repository": "../x"},
        {"branch": "bad branch"},
        {"workflow_path": "scripts/x.yml"},
        {"current_run_id": 0},
        {"current_run_id": True},
        {"nightly_run_id": "abc"},
        {"tool": "pytest"},
        {"events": ()},
        {"events": ("Push",)},
        {"artifact_prefix": "Bad Prefix"},
    ],
)
def test_arguments_are_validated_before_any_request(overrides: dict[str, Any]) -> None:
    network = Network()

    with pytest.raises(InvalidHistory, match="arguments are invalid"):
        _select(network, **overrides)
    assert network.calls == []


def test_a_token_is_required() -> None:
    with pytest.raises(InvalidHistory, match="arguments are invalid"):
        selector.select_baseline_record(_arguments(), token="", request=Network())


@pytest.mark.parametrize(
    ("listing", "status", "message"),
    [
        ({"workflow_runs": [], "total_count": 0}, 500, "non-success"),
        ({"workflow_runs": "x", "total_count": 0}, 200, "run catalog"),
        ({"workflow_runs": [], "total_count": "0"}, 200, "run catalog"),
        ({"workflow_runs": [{}, {}], "total_count": 1}, 200, "run catalog"),
    ],
)
def test_a_broken_run_listing_fails_closed(
    listing: dict[str, Any], status: int, message: str
) -> None:
    network = Network()
    network.listing_override = listing
    network.listing_status = status

    with pytest.raises(InvalidHistory, match=message):
        _select(network)


@pytest.mark.parametrize(
    ("detail", "message"),
    [
        ({"event": "push"}, "event changed"),
        ({"path": ".github/workflows/other.yml"}, "identity mismatch"),
        ({"id": 1}, "identity mismatch"),
        ({"head_sha": "zz"}, "identity mismatch"),
    ],
)
def test_run_detail_must_match_the_listing_identity(
    detail: dict[str, Any], message: str
) -> None:
    network = Network()
    network.add_run(890, record=_record("480"), detail=detail)

    with pytest.raises(InvalidHistory, match=message):
        _select(network)


def test_invalid_listing_run_id_fails_closed() -> None:
    network = Network()
    network.add_run(890, record=_record("480"))
    network.runs[0]["id"] = "890"

    with pytest.raises(InvalidHistory, match="run id is invalid"):
        _select(network)
    network.runs[0]["id"] = 0
    with pytest.raises(InvalidHistory, match="run id is invalid"):
        _select(network)


@pytest.mark.parametrize(
    "artifact",
    [
        {"expired": True},
        {"digest": "md5:1"},
        {"digest": 5},
        {"id": 0},
        {"id": "1"},
        {"size_in_bytes": 0},
        {"size_in_bytes": "9"},
        {"workflow_run": {"id": 1, "head_sha": HEAD}},
        {"workflow_run": {"id": 890, "head_sha": "e" * 40}},
        {"workflow_run": None},
    ],
)
def test_record_artifacts_need_exact_provenance(artifact: dict[str, Any]) -> None:
    network = Network()
    network.add_run(890, record=_record("480"), artifact=artifact)

    with pytest.raises(InvalidHistory, match="provenance is invalid"):
        _select(network)


def test_duplicate_or_malformed_artifact_inventory_fails_closed() -> None:
    network = Network()
    network.add_run(890, record=_record("480"))
    network.artifacts[890].append(dict(network.artifacts[890][0]))
    with pytest.raises(InvalidHistory, match="duplicate record artifact"):
        _select(network)

    network.artifacts[890] = ["entry"]
    with pytest.raises(InvalidHistory, match="inventory entry is malformed"):
        _select(network)
    network.artifacts[890] = [{"name": 5}]
    with pytest.raises(InvalidHistory, match="inventory entry is malformed"):
        _select(network)


def test_the_artifact_catalog_is_read_across_pages() -> None:
    network = Network()
    network.add_run(890, record=_record("480"))
    real = network.artifacts[890][0]
    network.artifacts[890] = [
        {"id": index, "name": f"other-{index}", "expired": False}
        for index in range(1, 4)
    ] + [real]
    network.page_size = 2

    selection = _select(network)

    assert selection.record is not None
    assert sum("/artifacts?per_page=100&page=" in call for call in network.calls) == 2


@pytest.mark.parametrize(
    ("catalog", "message"),
    [
        (lambda page: {"total_count": 3, "artifacts": []}, "partial"),
        (lambda page: {"total_count": 1, "artifacts": [{}, {}]}, "partial"),
        (lambda page: {"total_count": 99, "artifacts": [{}]}, "page bound"),
        (lambda page: {"total_count": "1", "artifacts": []}, "malformed"),
        (lambda page: {"total_count": -1, "artifacts": []}, "malformed"),
        (lambda page: {"total_count": 1, "artifacts": "x"}, "malformed"),
        (lambda page: {"total_count": 1, "artifacts": [{}] * 101}, "malformed"),
        (lambda page: {"total_count": 2 + page, "artifacts": [{}]}, "malformed"),
    ],
)
def test_a_malformed_or_partial_artifact_catalog_fails_closed(
    catalog: Callable[[int], dict[str, Any]], message: str
) -> None:
    network = Network()
    network.add_run(890, record=_record("480"))
    network.catalog = catalog

    with pytest.raises(InvalidHistory, match=message):
        _select(network)


def test_download_integrity_failures_abort_instead_of_skipping() -> None:
    network = Network()
    network.add_run(890, record=_record("480"))
    network.redirect_status = 200
    with pytest.raises(InvalidHistory, match="one redirect"):
        _select(network)

    network = Network()
    network.add_run(890, record=_record("480"))
    network.archives[8901] = _archive(_record("480")) + b"tampered"
    with pytest.raises(InvalidHistory, match="digest mismatch"):
        _select(network)

    network = Network()
    network.add_run(890, archive=_archive(_record("480"), member="other.json"))
    with pytest.raises(InvalidHistory, match="unexpected members"):
        _select(network)


def test_the_transport_is_bounded_and_failures_abort() -> None:
    network = Network()
    network.add_run(890, record=_record("480"))
    network.fail_with = ConnectionError("down")
    with pytest.raises(InvalidHistory, match="request failed"):
        _select(network)
    network.fail_with = ArtifactDownloadError("tls")
    with pytest.raises(InvalidHistory, match="request failed"):
        _select(network)
    network.fail_with = None

    network.body_override = "text"
    with pytest.raises(InvalidHistory, match="violates its bounds"):
        _select(network)
    network.body_override = b"x" * (3 * 1024 * 1024)
    with pytest.raises(InvalidHistory, match="violates its bounds"):
        _select(network)


def test_the_call_and_time_budgets_are_enforced(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    network = Network()
    network.add_run(890, record=_record("480"))
    monkeypatch.setattr(selector, "MAX_CALLS", 2)
    with pytest.raises(InvalidHistory, match="budget exhausted"):
        _select(network)
    monkeypatch.setattr(selector, "MAX_CALLS", 100)
    monkeypatch.setattr(selector, "MAX_SECONDS", -1.0)
    with pytest.raises(InvalidHistory, match="budget exhausted"):
        _select(network)


def test_at_most_the_newest_runs_are_scanned(monkeypatch: pytest.MonkeyPatch) -> None:
    network = Network()
    for run_id in (890, 880, 870):
        network.add_run(run_id)
    monkeypatch.setattr(selector, "MAX_RUNS_SCANNED", 2)

    selection = _select(network)

    assert selection.record is None
    assert len(selection.skipped) == 2


CLI_ARGUMENTS = [
    "--repository",
    REPO,
    "--current-run-id",
    "900",
    "--nightly-run-id",
    "500",
    "--workflow-path",
    WORKFLOW,
    "--event",
    "workflow_run",
    "--branch",
    "main",
    "--tool",
    "stryker",
    "--artifact-prefix",
    PREFIX,
]


def _recent_network(*runs: tuple[int, object]) -> Network:
    network = Network()
    for run_id, record in runs:
        network.add_run(run_id, record=record)
        network.runs[-1]["created_at"] = datetime.now(UTC).isoformat()
    return network


def test_cli_writes_the_baseline_and_reports_to_github_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    network = _recent_network(
        (890, _record("480", complete=False)), (880, _record("470"))
    )
    output = tmp_path / "out" / "baseline.json"
    github_output = tmp_path / "github-output"
    arguments = [*CLI_ARGUMENTS, "--github-output", str(github_output)]

    code = selector.main(
        [*arguments, "--output", str(output)], token="t", request=network
    )

    assert code == 0
    assert mr.load_record(output)["run"]["workflow_run_id"] == "470"
    assert github_output.read_text("utf-8") == "has_baseline=true\n"
    captured = capsys.readouterr()
    assert "earlier passing complete record selected" in captured.out
    assert "skipped run 480: incomplete" in captured.err

    assert selector.main(arguments, token="t", request=Network()) == 0
    assert github_output.read_text("utf-8").endswith("has_baseline=false\n")


def test_cli_fails_closed_on_errors_and_reads_the_token_from_the_environment(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.delenv("GH_TOKEN", raising=False)
    assert selector.main(CLI_ARGUMENTS, request=Network()) == 1
    assert "arguments are invalid" in capsys.readouterr().err

    monkeypatch.setenv("GH_TOKEN", "from-env")
    assert selector.main(CLI_ARGUMENTS, request=Network()) == 0

    broken = Network()
    broken.listing_status = 502
    assert selector.main(CLI_ARGUMENTS, token="t", request=broken) == 1

    def refuse(request: Request, limit: int) -> HttpResponse:
        raise ArtifactDownloadError("offline")

    assert selector.main(CLI_ARGUMENTS, token="t", request=refuse) == 1

    blocker = tmp_path / "file"
    blocker.write_text("x", "utf-8")
    network = _recent_network((890, _record("480")))
    code = selector.main(
        [*CLI_ARGUMENTS, "--output", str(blocker / "child.json")],
        token="t",
        request=network,
    )
    assert code == 1


def test_module_runs_as_a_script(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    root = Path(__file__).resolve().parents[1]
    monkeypatch.setattr(sys, "argv", ["select_mutation_baseline_cli.py", "--help"])

    with pytest.raises(SystemExit) as exit_info:
        runpy.run_path(
            str(root / "scripts/quality/select_mutation_baseline_cli.py"),
            run_name="__main__",
        )

    assert exit_info.value.code == 0
    assert "usage:" in capsys.readouterr().out


def _history_arguments(**overrides: Any) -> selector.BaselineArguments:
    return _arguments(nightly_run_id="1", **overrides)


def _collect(
    network: Network, limit: int = 3, **overrides: Any
) -> selector.BaselineSelection:
    return selector.collect_history(
        _history_arguments(**overrides),
        token="token",
        request=network,
        limit=limit,
        now=NOW,
    )


def test_history_collects_complete_and_incomplete_records_for_the_dashboard() -> None:
    network = Network()
    network.add_run(890, record=_record("480", complete=False))
    network.add_run(880, record=_record("470", tool="mutmut"))
    network.add_run(870)
    network.add_run(860, record=_record("460"))
    network.add_run(850, record=_record("450"))
    network.add_run(840, record=_record("440"))

    selection = _collect(network, limit=3)

    assert selection.record is None
    assert selection.diagnostic == "3 earlier record(s) collected"
    assert [item["run"]["workflow_run_id"] for item in selection.history_records] == [
        "480",
        "460",
        "450",
    ]
    assert selection.skipped == [
        "run 470: other tool",
        "workflow run 870: no mutation record artifact",
    ]
    assert not any("/runs/840" in call for call in network.calls)


@pytest.mark.parametrize("limit", [0, -1, selector.MAX_RUNS_SCANNED + 1, True, "3"])
def test_history_limit_is_bounded(limit: Any) -> None:
    network = Network()

    with pytest.raises(InvalidHistory, match="history limit is invalid"):
        _collect(network, limit=limit)
    assert network.calls == []


def test_cli_collects_history_files_for_the_dashboard(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    network = _recent_network(
        (890, _record("480", complete=False)), (880, _record("470"))
    )
    target = tmp_path / "history"

    code = selector.main(
        [
            *CLI_ARGUMENTS,
            "--history-dir",
            str(target),
            "--history-limit",
            "5",
        ],
        token="t",
        request=network,
    )

    assert code == 0
    assert sorted(path.name for path in target.iterdir()) == [
        "470-1.json",
        "480-1.json",
    ]
    assert mr.load_record(target / "470-1.json")["complete"] is True
    assert mr.load_record(target / "480-1.json")["complete"] is False
    assert "2 earlier record(s) collected" in capsys.readouterr().out
