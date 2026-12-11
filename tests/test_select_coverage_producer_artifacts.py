from __future__ import annotations

import json
import os
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

import scripts.quality.select_coverage_producer_artifacts as selector
import scripts.quality.select_same_run_artifact_cli as same_run

REPOSITORY = "example/university-ecosystem"
RUN_ID = "123456789"
CONSUMER_ATTEMPT = "3"
COMMIT_SHA = "a" * 40
RUN_HEAD_SHA = "b" * 40
EVENT = "pull_request"
WORKFLOW_PATH = ".github/workflows/ci.yml"


class _Network:
    def __init__(self, responses: list[same_run.HttpResponse]) -> None:
        self.responses = iter(responses)
        self.requests: list[same_run.Request] = []

    def __call__(
        self, request: same_run.Request, maximum_bytes: int
    ) -> same_run.HttpResponse:
        del maximum_bytes
        self.requests.append(request)
        return next(self.responses)


def _response(payload: object) -> same_run.HttpResponse:
    return same_run.HttpResponse(
        status=200,
        headers={},
        body=json.dumps(payload).encode("utf-8"),
    )


def _arguments() -> selector.CoverageProducerArguments:
    return selector.CoverageProducerArguments(
        repository=REPOSITORY,
        run_id=RUN_ID,
        consumer_run_attempt=CONSUMER_ATTEMPT,
        commit_sha=COMMIT_SHA,
        run_head_sha=RUN_HEAD_SHA,
        event=EVENT,
        workflow_path=WORKFLOW_PATH,
    )


def _run_metadata() -> dict[str, object]:
    return {
        "id": int(RUN_ID),
        "head_sha": RUN_HEAD_SHA,
        "event": EVENT,
        "path": WORKFLOW_PATH,
        "run_attempt": int(CONSUMER_ATTEMPT),
        "repository": {"full_name": REPOSITORY},
    }


def _artifact(
    spec: selector.CoverageProducerSpec, attempt: int, artifact_id: int
) -> dict[str, object]:
    return {
        "id": artifact_id,
        "name": f"{spec.prefix}{attempt}",
        "size_in_bytes": 1,
        "expired": False,
        "digest": "sha256:" + "c" * 64,
        "workflow_run": {"id": int(RUN_ID), "head_sha": RUN_HEAD_SHA},
    }


def _network(artifacts: list[dict[str, object]]) -> _Network:
    return _Network(
        [
            _response(_run_metadata()),
            _response({"total_count": len(artifacts), "artifacts": artifacts}),
        ]
    )


def test_selects_latest_valid_candidate_for_every_producer_from_one_snapshot() -> None:
    artifacts: list[dict[str, object]] = []
    next_id = 10
    for spec in selector.COVERAGE_PRODUCER_SPECS:
        artifacts.append(_artifact(spec, 1, next_id))
        next_id += 1
        if spec.key in {"backend_shard_0", "go_gateway"}:
            artifacts.append(_artifact(spec, 2, next_id))
            next_id += 1

    network = _network(artifacts)
    selected = selector.select_coverage_producers(
        _arguments(), token="test-token", request=network
    )

    assert selected["backend_shard_0"]["producer_attempt"] == 2
    assert selected["go_gateway"]["producer_attempt"] == 2
    assert selected["backend_shard_1"]["producer_attempt"] == 1
    assert selected["python_migration"]["producer_job"] == "db-migration-gate"
    assert selected["rust_coverage"]["producer_attempt"] == 1
    assert selected["rust_codecov"]["producer_attempt"] == 1
    assert len(network.requests) == 2


def test_duplicate_attempt_is_rejected_fail_closed() -> None:
    spec = selector.COVERAGE_PRODUCER_SPECS[0]
    artifacts = [_artifact(spec, 1, 10), _artifact(spec, 1, 11)]
    for index, other in enumerate(selector.COVERAGE_PRODUCER_SPECS[1:], start=20):
        artifacts.append(_artifact(other, 1, index))

    with pytest.raises(selector.CoverageProducerSelectionError, match="duplicated"):
        selector.select_coverage_producers(
            _arguments(), token="test-token", request=_network(artifacts)
        )


def test_missing_producer_is_rejected_fail_closed() -> None:
    artifacts = [
        _artifact(spec, 1, index + 10)
        for index, spec in enumerate(selector.COVERAGE_PRODUCER_SPECS[:-1])
    ]

    with pytest.raises(selector.CoverageProducerSelectionError, match="missing"):
        selector.select_coverage_producers(
            _arguments(), token="test-token", request=_network(artifacts)
        )


def test_duplicate_identity_across_producer_slots_is_rejected() -> None:
    artifacts = [
        _artifact(
            spec,
            1,
            10 if spec.key in {"backend_shard_0", "backend_shard_1"} else index + 20,
        )
        for index, spec in enumerate(selector.COVERAGE_PRODUCER_SPECS)
    ]

    with pytest.raises(selector.CoverageProducerSelectionError, match="duplicated"):
        selector.select_coverage_producers(
            _arguments(), token="test-token", request=_network(artifacts)
        )


def test_invalid_token_is_rejected_before_network() -> None:
    network = _Network([])

    with pytest.raises(selector.CoverageProducerSelectionError, match="GH_TOKEN"):
        selector.select_coverage_producers(
            _arguments(), token="bad token", request=network
        )
    assert network.requests == []


def test_rust_diagnostic_must_share_coverage_attempt() -> None:
    artifacts = [
        _artifact(spec, 2 if spec.key == "rust_coverage" else 1, index + 10)
        for index, spec in enumerate(selector.COVERAGE_PRODUCER_SPECS)
    ]

    with pytest.raises(selector.CoverageProducerSelectionError, match="Rust"):
        selector.select_coverage_producers(
            _arguments(), token="test-token", request=_network(artifacts)
        )


def test_output_is_atomic_and_preserves_existing_records(tmp_path: Path) -> None:
    output = tmp_path / "github-output"
    output.write_text("prior=true\n", encoding="utf-8")
    selector._write_github_output(output, {"example": {"artifact_id": 1}})

    assert output.read_text(encoding="utf-8") == (
        'prior=true\nselections={"example":{"artifact_id":1}}\n'
    )


def test_output_rejects_nonexistent_target(tmp_path: Path) -> None:
    with pytest.raises(selector.CoverageProducerSelectionError, match="existing"):
        selector._write_github_output(tmp_path / "missing", {})


# PRIVATE: append to tests/test_select_coverage_producer_artifacts.py.
def test_node_action_producer_is_same_run_existing_gate_job() -> None:
    specs = {spec.key: spec for spec in selector.COVERAGE_PRODUCER_SPECS}
    spec = specs["node_actions"]
    assert spec.prefix == "node-actions-coverage-attempt-"
    assert spec.producer_job == "coverage-policy-gate"
    artifacts = [
        _artifact(value, int(CONSUMER_ATTEMPT), index)
        for index, value in enumerate(selector.COVERAGE_PRODUCER_SPECS, start=1)
    ]
    selected = selector.select_coverage_producers(
        _arguments(), token="test-token", request=_network(artifacts)
    )
    assert selected["node_actions"]["producer_attempt"] == int(CONSUMER_ATTEMPT)


def test_node_action_evidence_from_another_run_is_rejected() -> None:
    artifacts = [
        _artifact(value, int(CONSUMER_ATTEMPT), index)
        for index, value in enumerate(selector.COVERAGE_PRODUCER_SPECS, start=1)
    ]
    for artifact in artifacts:
        if artifact["name"].startswith("node-actions-coverage-attempt-"):
            artifact["workflow_run"]["id"] = int(RUN_ID) + 1
    with pytest.raises(selector.CoverageProducerSelectionError):
        selector.select_coverage_producers(
            _arguments(), token="test-token", request=_network(artifacts)
        )


def _complete_artifacts(
    attempt: int = 1, start_id: int = 10
) -> list[dict[str, object]]:
    return [
        _artifact(spec, attempt, start_id + index)
        for index, spec in enumerate(selector.COVERAGE_PRODUCER_SPECS)
    ]


def test_retries_missing_producer_until_visible_with_bounded_delay() -> None:
    complete = _complete_artifacts(int(CONSUMER_ATTEMPT), start_id=100)
    without_node_actions = [
        item
        for item in complete
        if not str(item["name"]).startswith("node-actions-coverage-attempt-")
    ]
    network = _Network(
        [
            _response(_run_metadata()),
            _response(
                {
                    "total_count": len(without_node_actions),
                    "artifacts": without_node_actions,
                }
            ),
            _response(_run_metadata()),
            _response({"total_count": len(complete), "artifacts": complete}),
        ]
    )
    sleeps: list[float] = []

    selected = selector.select_coverage_producers(
        _arguments(),
        token="test-token",
        request=network,
        max_attempts=3,
        retry_delay_seconds=1.5,
        sleep=sleeps.append,
    )

    assert selected["node_actions"]["producer_attempt"] == int(CONSUMER_ATTEMPT)
    assert sleeps == [1.5]
    assert len(network.requests) == 4


def test_retries_with_zero_delay_do_not_call_sleep() -> None:
    complete = _complete_artifacts(int(CONSUMER_ATTEMPT), start_id=200)
    without_node_actions = [
        item
        for item in complete
        if not str(item["name"]).startswith("node-actions-coverage-attempt-")
    ]
    network = _Network(
        [
            _response(_run_metadata()),
            _response(
                {
                    "total_count": len(without_node_actions),
                    "artifacts": without_node_actions,
                }
            ),
            _response(_run_metadata()),
            _response({"total_count": len(complete), "artifacts": complete}),
        ]
    )
    sleeps: list[float] = []

    selected = selector.select_coverage_producers(
        _arguments(),
        token="test-token",
        request=network,
        max_attempts=2,
        retry_delay_seconds=0.0,
        sleep=sleeps.append,
    )

    assert selected["node_actions"]["producer_attempt"] == int(CONSUMER_ATTEMPT)
    assert sleeps == []


def test_retry_exhaustion_on_missing_producer_still_fails_closed() -> None:
    incomplete = [
        _artifact(spec, 1, index + 10)
        for index, spec in enumerate(selector.COVERAGE_PRODUCER_SPECS)
        if spec.key != "node_actions"
    ]
    network = _Network(
        [
            _response(_run_metadata()),
            _response({"total_count": len(incomplete), "artifacts": incomplete}),
            _response(_run_metadata()),
            _response({"total_count": len(incomplete), "artifacts": incomplete}),
            _response(_run_metadata()),
            _response({"total_count": len(incomplete), "artifacts": incomplete}),
        ]
    )
    sleeps: list[float] = []

    with pytest.raises(selector.CoverageProducerSelectionError, match="node_actions"):
        selector.select_coverage_producers(
            _arguments(),
            token="test-token",
            request=network,
            max_attempts=3,
            retry_delay_seconds=2.0,
            sleep=sleeps.append,
        )

    assert sleeps == [2.0, 2.0]
    assert len(network.requests) == 6


@pytest.mark.parametrize(
    "failure_kind",
    ["duplicate_attempt", "duplicate_slot", "foreign_run", "rust_mismatch"],
)
def test_non_missing_errors_are_never_retried(failure_kind: str) -> None:
    artifacts = _complete_artifacts(1, start_id=10)
    if failure_kind == "duplicate_attempt":
        artifacts.append(_artifact(selector.COVERAGE_PRODUCER_SPECS[0], 1, 999))
    elif failure_kind == "duplicate_slot":
        artifacts[1]["id"] = artifacts[0]["id"]
    elif failure_kind == "foreign_run":
        artifacts[0]["workflow_run"]["id"] = int(RUN_ID) + 1
    else:
        for item in artifacts:
            if str(item["name"]).startswith("rust-coverage-attempt-"):
                item["name"] = "rust-coverage-attempt-2"
    network = _network(artifacts)
    sleeps: list[float] = []

    with pytest.raises(selector.CoverageProducerSelectionError):
        selector.select_coverage_producers(
            _arguments(),
            token="test-token",
            request=network,
            max_attempts=5,
            retry_delay_seconds=3.0,
            sleep=sleeps.append,
        )

    assert sleeps == []
    assert len(network.requests) == 2


def test_retries_share_one_bounded_request_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(same_run, "_MAX_REQUESTS_PER_SELECTION", 3)
    incomplete = [
        _artifact(spec, 1, index + 10)
        for index, spec in enumerate(selector.COVERAGE_PRODUCER_SPECS)
        if spec.key != "node_actions"
    ]
    network = _Network(
        [
            _response(_run_metadata()),
            _response({"total_count": len(incomplete), "artifacts": incomplete}),
            _response(_run_metadata()),
            _response({"total_count": len(incomplete), "artifacts": incomplete}),
        ]
    )

    with pytest.raises(selector.CoverageProducerSelectionError, match="budget"):
        selector.select_coverage_producers(
            _arguments(),
            token="test-token",
            request=network,
            max_attempts=3,
            retry_delay_seconds=0.0,
        )
    assert len(network.requests) == 3


@pytest.mark.parametrize("bad_attempts", [0, -1, True, "2"])
def test_invalid_max_attempts_fails_closed_before_network(
    bad_attempts: object,
) -> None:
    network = _Network([])
    with pytest.raises(selector.CoverageProducerSelectionError, match="max_attempts"):
        selector.select_coverage_producers(
            _arguments(),
            token="test-token",
            request=network,
            max_attempts=cast(Any, bad_attempts),
        )
    assert network.requests == []


@pytest.mark.parametrize(
    "bad_delay", [-0.1, True, float("nan"), float("inf"), float("-inf"), "1"]
)
def test_invalid_retry_delay_fails_closed_before_network(bad_delay: object) -> None:
    network = _Network([])
    with pytest.raises(
        selector.CoverageProducerSelectionError, match="retry_delay_seconds"
    ):
        selector.select_coverage_producers(
            _arguments(),
            token="test-token",
            request=network,
            retry_delay_seconds=cast(Any, bad_delay),
        )
    assert network.requests == []


def test_main_passes_bounded_retry_settings_and_writes_output(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output = tmp_path / "github-output"
    output.write_text("", encoding="utf-8")
    monkeypatch.setenv("GITHUB_OUTPUT", str(output))
    monkeypatch.setenv("GH_TOKEN", "test-token")
    captured: dict[str, object] = {}

    def fake_select(
        arguments: selector.CoverageProducerArguments,
        *,
        token: str,
        request: same_run.RequestTransport,
        max_attempts: int = 1,
        retry_delay_seconds: float = 0.0,
    ) -> dict[str, dict[str, object]]:
        captured["arguments"] = arguments
        captured["token"] = token
        captured["request"] = request
        captured["max_attempts"] = max_attempts
        captured["retry_delay_seconds"] = retry_delay_seconds
        return {"node_actions": {"artifact_id": 42}}

    monkeypatch.setattr(selector, "select_coverage_producers", fake_select)
    code = selector.main(
        [
            "--repository",
            REPOSITORY,
            "--run-id",
            RUN_ID,
            "--consumer-run-attempt",
            CONSUMER_ATTEMPT,
            "--commit-sha",
            COMMIT_SHA,
            "--run-head-sha",
            RUN_HEAD_SHA,
            "--event",
            EVENT,
            "--workflow-path",
            WORKFLOW_PATH,
        ]
    )

    assert code == 0
    assert selector._CLI_MAX_ATTEMPTS == 5
    assert selector._CLI_RETRY_DELAY_SECONDS == 3.0
    assert captured["max_attempts"] == 5
    assert captured["retry_delay_seconds"] == 3.0
    assert captured["token"] == "test-token"
    assert captured["request"] is same_run._default_request
    assert output.read_text(encoding="utf-8") == (
        'selections={"node_actions":{"artifact_id":42}}\n'
    )


def test_main_and_script_entrypoint_report_errors_fail_closed(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("GITHUB_OUTPUT", raising=False)
    monkeypatch.delenv("GH_TOKEN", raising=False)
    argv = [
        "--repository",
        REPOSITORY,
        "--run-id",
        RUN_ID,
        "--consumer-run-attempt",
        CONSUMER_ATTEMPT,
        "--commit-sha",
        COMMIT_SHA,
        "--event",
        EVENT,
        "--workflow-path",
        WORKFLOW_PATH,
    ]

    assert selector.main(argv) == 1
    assert "error:" in capsys.readouterr().err

    script = Path(selector.__file__).resolve()
    monkeypatch.setattr(sys, "argv", [str(script), *argv])
    with pytest.raises(SystemExit) as raised:
        runpy.run_path(str(script), run_name="__main__")
    assert raised.value.code == 1


def test_argument_and_spec_validation_reject_unsafe_inputs() -> None:
    bad_args = selector.CoverageProducerArguments(
        repository="not-a-repo",
        run_id=RUN_ID,
        consumer_run_attempt=CONSUMER_ATTEMPT,
        commit_sha=COMMIT_SHA,
        run_head_sha=RUN_HEAD_SHA,
        event=EVENT,
        workflow_path=WORKFLOW_PATH,
    )
    with pytest.raises(selector.CoverageProducerSelectionError, match="repository"):
        selector.select_coverage_producers(
            bad_args, token="test-token", request=_Network([])
        )

    for spec, expected in (
        (selector.CoverageProducerSpec("BAD", "ok-", "job"), "key"),
        (selector.CoverageProducerSpec("ok", "no-dash", "job"), "prefix"),
        (selector.CoverageProducerSpec("ok", "ok-", "bad\njob"), "producer job"),
    ):
        with pytest.raises(selector.CoverageProducerSelectionError, match=expected):
            selector._validate_spec(spec)


def test_malformed_selected_identity_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    artifacts = _complete_artifacts(1, start_id=10)
    monkeypatch.setattr(
        selector,
        "_select_one",
        lambda spec, _artifacts, _arguments: {
            "artifact_id": "bad",
            "artifact_name": "name",
            "producer_attempt": 1,
            "artifact_digest": "sha256:" + "c" * 64,
            "producer_job": spec.producer_job,
        },
    )

    with pytest.raises(selector.CoverageProducerSelectionError, match="malformed"):
        selector.select_coverage_producers(
            _arguments(), token="test-token", request=_network(artifacts)
        )


def test_write_github_output_defensive_branches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output = tmp_path / "github-output"
    output.write_text("no-trailing-newline", encoding="utf-8")
    with pytest.raises(
        selector.CoverageProducerSelectionError, match="incomplete prior"
    ):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})

    output.write_text("ok=1\n", encoding="utf-8")
    monkeypatch.setattr(selector, "_MAX_OUTPUT_BYTES", 2)
    with pytest.raises(selector.CoverageProducerSelectionError, match="maximum size"):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})

    monkeypatch.setattr(selector, "_MAX_OUTPUT_BYTES", 10)
    with pytest.raises(selector.CoverageProducerSelectionError, match="maximum size"):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})
    monkeypatch.setattr(selector, "_MAX_OUTPUT_BYTES", 1024 * 1024)

    real_dumps = selector.json.dumps
    monkeypatch.setattr(selector.json, "dumps", lambda *_args, **_kwargs: "bad\njson")
    with pytest.raises(selector.CoverageProducerSelectionError, match="newline"):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})
    monkeypatch.setattr(selector.json, "dumps", real_dumps)

    # File identity changes while reading
    monkeypatch.setattr(same_run, "_same_file_identity", lambda _a, _b: False)
    with pytest.raises(
        selector.CoverageProducerSelectionError, match="changed while it was read"
    ):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})

    # File identity changes before replacement
    calls = iter([True, False])
    monkeypatch.setattr(same_run, "_same_file_identity", lambda _a, _b: next(calls))
    with pytest.raises(
        selector.CoverageProducerSelectionError, match="changed before replacement"
    ):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})
    monkeypatch.setattr(same_run, "_same_file_identity", lambda _a, _b: True)

    # Parent path changes before replacement
    other_parent = tmp_path / "other"
    other_parent.mkdir()
    parents = iter([tmp_path, other_parent])
    monkeypatch.setattr(same_run, "_safe_output_parent", lambda _p: next(parents))
    with pytest.raises(
        selector.CoverageProducerSelectionError,
        match="parent changed before replacement",
    ):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})
    monkeypatch.setattr(same_run, "_safe_output_parent", lambda _p: tmp_path)

    # Parent lstat dev/ino changes before replacement
    real_lstat = Path.lstat
    stat_before = real_lstat(tmp_path)
    fake_changed = SimpleNamespace(
        st_dev=stat_before.st_dev,
        st_ino=stat_before.st_ino + 1,
        st_mode=stat_before.st_mode,
    )
    parent_stats = iter([stat_before, fake_changed])

    def lstat_before_mismatch(self: Path) -> object:
        if self == tmp_path:
            return next(parent_stats)
        return real_lstat(self)

    monkeypatch.setattr(Path, "lstat", lstat_before_mismatch)
    with pytest.raises(
        selector.CoverageProducerSelectionError,
        match="parent changed before replacement",
    ):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})

    # Parent st_ino changes after replacement
    parent_stats_after = iter([stat_before, stat_before, fake_changed])

    def lstat_after_mismatch(self: Path) -> object:
        if self == tmp_path:
            return next(parent_stats_after)
        return real_lstat(self)

    monkeypatch.setattr(Path, "lstat", lstat_after_mismatch)
    with pytest.raises(selector.CoverageProducerSelectionError, match="parent changed"):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})
    monkeypatch.setattr(Path, "lstat", real_lstat)

    # OSError during atomic replace and FileNotFoundError during temp cleanup
    def failing_replace(src: str | os.PathLike[str], _dst: object) -> None:
        Path(src).unlink()
        raise OSError("disk error")

    monkeypatch.setattr(os, "replace", failing_replace)
    with pytest.raises(selector.CoverageProducerSelectionError, match="atomically"):
        selector._write_github_output(output, {"k": {"artifact_id": 1}})
