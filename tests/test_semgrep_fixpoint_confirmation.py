"""A Semgrep fixpoint or per-rule timeout is confirmed by a complete re-analysis."""

from __future__ import annotations

import importlib.util
import json
import re
import shutil
import subprocess
import sys
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from scripts.quality import semgrep_dispositions_gate as dispositions

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
RUNNER_PATH = REPOSITORY_ROOT / "scripts" / "quality" / "run_semgrep_gate.py"
SPEC = importlib.util.spec_from_file_location("fixpoint_runner", RUNNER_PATH)
assert SPEC is not None and SPEC.loader is not None
gate = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = gate
SPEC.loader.exec_module(gate)

IMAGE = "semgrep/semgrep:1.179.0@sha256:" + "d" * 64
SLOW = "scripts/slow.py"
OTHER = "scripts/other.py"


def _timeout(path: str = SLOW) -> dict[str, Any]:
    return {
        "message": "Fixpoint timeout while performing taint analysis at x [rules: 1, first: y]",
        "location": {"path": path},
    }


def _finding(line: int, path: str = SLOW) -> dict[str, Any]:
    return {
        "check_id": "out.rule",
        "path": path,
        "start": {"line": line, "col": 1},
        "end": {"line": line, "col": 2},
    }


def _rule_timeout(path: str = SLOW, rule: str = "out.rule") -> dict[str, Any]:
    return {
        "code": 2,
        "level": "warn",
        "type": "Timeout",
        "rule_id": rule,
        "path": path,
    }


def _report(
    *,
    scanned: tuple[str, ...] = (SLOW, OTHER),
    timeouts: list[Any] | None = None,
    results: list[Any] | None = None,
    errors: list[Any] | None = None,
) -> dict[str, Any]:
    return {
        "results": results or [],
        "errors": errors or [],
        "skipped_rules": [],
        "paths": {"scanned": list(scanned), "skipped": []},
        "time": {"fixpoint_timeouts": timeouts or []},
    }


def _sarif(*lines: int) -> dict[str, Any]:
    return {
        "version": "2.1.0",
        "runs": [
            {
                "tool": {
                    "driver": {
                        "name": "Semgrep OSS",
                        "semanticVersion": "1.179.0",
                        "rules": [{"id": "out.rule"}],
                    }
                },
                "results": [
                    {
                        "ruleId": "out.rule",
                        "locations": [
                            {
                                "physicalLocation": {
                                    "artifactLocation": {"uri": SLOW},
                                    "region": {"startLine": line},
                                }
                            }
                        ],
                    }
                    for line in lines
                ],
            }
        ],
    }


@pytest.fixture
def context(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    monkeypatch.setattr(gate, "_persist_reports", lambda *_args: None)
    monkeypatch.setattr(gate, "_verify_source_snapshot", lambda *_args: None)
    monkeypatch.setattr(gate, "_verify_index_unchanged", lambda **_kwargs: None)
    monkeypatch.setattr(gate, "_tree_file_hashes", lambda *_a, **_k: {"f": "hash"})
    output = tmp_path / "out"
    output.mkdir()
    return SimpleNamespace(
        image=IMAGE,
        repository_root=tmp_path,
        run_command=None,
        scan_output_directory=output,
        scan_root=tmp_path,
        snapshot_manifest=[],
        index_entries=[],
        manifest_directory=output,
        manifest_sha256="",
        overlay_root=tmp_path,
        overlay_target_hashes={"f": "hash"},
        report_directory=None,
        results_path=output / "semgrep.json",
        sarif_path=output / "semgrep.sarif",
    )


def _install_scan(
    monkeypatch: pytest.MonkeyPatch, report: dict[str, Any], sarif: dict[str, Any]
) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = []

    def fake_scan(**kwargs: Any) -> int:
        calls.append(kwargs)
        output = kwargs["output_directory"]
        prefix = kwargs["report_prefix"]
        (output / f"{prefix}.json").write_text(json.dumps(report), encoding="utf-8")
        (output / f"{prefix}.sarif").write_text(json.dumps(sarif), encoding="utf-8")
        return 1 if report["results"] else 0

    monkeypatch.setattr(gate, "_docker_scan", fake_scan)
    return calls


def _write_primary(context: SimpleNamespace, report: dict[str, Any]) -> None:
    context.results_path.write_text(json.dumps(report), encoding="utf-8")
    context.sarif_path.write_text(json.dumps(_sarif(1)), encoding="utf-8")


def test_no_timeout_runs_no_second_scan(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_primary(context, _report())
    calls = _install_scan(monkeypatch, _report(), _sarif())

    preserved = gate._run_fixpoint_confirmation(
        context, primary_reports_preserved=False
    )

    assert preserved is False
    assert calls == []


def test_confirmation_rescans_only_timed_out_files_and_keeps_all_findings(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    timeouts = [_timeout(), _timeout()]
    _write_primary(context, _report(timeouts=timeouts, results=[_finding(1)]))
    calls = _install_scan(
        monkeypatch,
        _report(scanned=(SLOW,), results=[_finding(1), _finding(9)]),
        _sarif(1, 9),
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 1
    assert calls[0]["target_paths"] == (SLOW,)
    assert calls[0]["jobs"] == 1
    assert calls[0]["explicit_file_targets"] is True
    merged = json.loads(context.results_path.read_text(encoding="utf-8"))
    assert [item["start"]["line"] for item in merged["results"]] == [1, 9]
    assert merged["time"]["fixpoint_timeouts"] == []
    evidence = merged["supplemental_scan_evidence"][-1]
    assert evidence["mode"] == "timeout-confirmation"
    assert evidence["targets"] == [SLOW]
    assert evidence["confirmed_fixpoint_timeouts"] == timeouts
    assert merged["paths"]["scanned"] == [SLOW, OTHER]
    sarif = json.loads(context.sarif_path.read_text(encoding="utf-8"))
    regions = [
        item["locations"][0]["physicalLocation"]["region"]["startLine"]
        for item in sarif["runs"][0]["results"]
    ]
    assert regions == [1, 9]
    assert (context.scan_output_directory / "semgrep-primary.json").is_file()


@pytest.mark.parametrize(
    ("confirmation", "message"),
    [
        (
            _report(scanned=(SLOW,), timeouts=[_timeout()]),
            "fixpoint recheck supplemental scan has missing or timed-out analysis",
        ),
        (
            {**_report(scanned=(SLOW,)), "errors": [{"message": "partial"}]},
            "fixpoint confirmation supplemental scan reported diagnostics",
        ),
        (
            _report(scanned=(OTHER,)),
            "fixpoint confirmation supplemental scan did not scan the exact target set",
        ),
    ],
)
def test_incomplete_confirmation_stays_fatal_and_leaves_the_report_alone(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    confirmation: dict[str, Any],
    message: str,
) -> None:
    primary = _report(timeouts=[_timeout()])
    _write_primary(context, primary)
    _install_scan(monkeypatch, confirmation, _sarif())

    with pytest.raises(gate.SemgrepGateError, match=message):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert json.loads(context.results_path.read_text(encoding="utf-8")) == primary


@pytest.mark.parametrize(
    ("entry", "message"),
    [
        ({"message": "no location"}, "names no target"),
        (_timeout("scripts/never_scanned.py"), "names an unscanned target"),
    ],
)
def test_unattributable_timeout_cannot_be_confirmed(
    entry: dict[str, Any], message: str
) -> None:
    with pytest.raises(gate.SemgrepGateError, match=message):
        gate._fixpoint_timeout_targets(_report(timeouts=[entry]))


def test_timeouts_across_too_many_files_are_not_confirmed() -> None:
    paths = tuple(
        f"scripts/f{index}.py"
        for index in range(gate.FIXPOINT_CONFIRMATION_MAX_TARGETS + 1)
    )
    report = _report(scanned=paths, timeouts=[_timeout(path) for path in paths])

    with pytest.raises(gate.SemgrepGateError, match="exceed the confirmation bound"):
        gate._fixpoint_timeout_targets(report)


CONFIRMATION = "semgrep-fixpoint-confirmation"
RECORD_PATTERN = (
    r"semgrep-fixpoint-recheck needed=\d+ rechecked=\d+ bound=\d+ "
    r"result=(?:confirmed|failed)\n"
)


def _recheck_prefix(index: int) -> str:
    return f"{gate.FIXPOINT_RECHECK_PREFIX}-{index:02d}"


def _paths(count: int) -> tuple[str, ...]:
    return tuple(f"scripts/f{index}.py" for index in range(count))


def _install_scripted_scans(
    monkeypatch: pytest.MonkeyPatch,
    scripted: dict[str, tuple[dict[str, Any], dict[str, Any]]],
    *,
    statuses: dict[str, int] | None = None,
    errors: dict[str, gate.SemgrepGateError] | None = None,
    without_evidence: frozenset[str] = frozenset(),
) -> list[dict[str, Any]]:
    """Answer each scan by its report prefix and record the calls in order."""
    calls: list[dict[str, Any]] = []

    def fake_scan(**kwargs: Any) -> int:
        calls.append(kwargs)
        prefix = kwargs["report_prefix"]
        if prefix in (errors or {}):
            raise (errors or {})[prefix]
        report, sarif = scripted[prefix]
        output = kwargs["output_directory"]
        if prefix not in without_evidence:
            (output / f"{prefix}.json").write_text(json.dumps(report), "utf-8")
            (output / f"{prefix}.sarif").write_text(json.dumps(sarif), "utf-8")
        return (statuses or {}).get(prefix, 1 if report["results"] else 0)

    monkeypatch.setattr(gate, "_docker_scan", fake_scan)
    return calls


def _merged(context: SimpleNamespace) -> dict[str, Any]:
    return json.loads(context.results_path.read_text(encoding="utf-8"))


def test_file_still_timed_out_is_rechecked_alone_and_confirmed(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    primary = _report(timeouts=[_timeout(SLOW), _timeout(OTHER)], results=[_finding(1)])
    _write_primary(context, primary)
    calls = _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (_report(timeouts=[_timeout(SLOW)]), _sarif()),
            _recheck_prefix(1): (_report(scanned=(SLOW,)), _sarif()),
        },
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["report_prefix"] for call in calls] == [
        CONFIRMATION,
        _recheck_prefix(1),
    ]
    assert calls[0]["target_paths"] == (OTHER, SLOW)
    recheck = calls[1]
    assert recheck["target_paths"] == (SLOW,)
    assert recheck["scan_id"] == _recheck_prefix(1)
    assert recheck["jobs"] == 1
    assert recheck["explicit_file_targets"] is True
    assert recheck["image"] == IMAGE
    assert recheck["scan_root"] == context.overlay_root
    assert recheck["timeout_seconds"] == gate.FIXPOINT_CONFIRMATION_TIMEOUT_SECONDS
    merged = _merged(context)
    assert merged["time"]["fixpoint_timeouts"] == []
    assert [item["start"]["line"] for item in merged["results"]] == [1]
    evidence = merged["supplemental_scan_evidence"][-1]
    assert evidence["mode"] == "timeout-confirmation"
    assert evidence["targets"] == [OTHER, SLOW]
    assert evidence["rechecked_targets"] == [SLOW]
    assert evidence["recheck_time"] == [{"fixpoint_timeouts": []}]
    bound = gate.FIXPOINT_RECHECK_MAX_TARGETS
    assert capsys.readouterr().out == (
        f"semgrep-fixpoint-recheck needed=1 rechecked=1 bound={bound} "
        "result=confirmed\n"
    )


def test_clean_confirmation_runs_no_recheck_and_still_records_zero(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _write_primary(context, _report(timeouts=[_timeout()]))
    calls = _install_scripted_scans(
        monkeypatch, {CONFIRMATION: (_report(scanned=(SLOW,)), _sarif())}
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["report_prefix"] for call in calls] == [CONFIRMATION]
    assert "rechecked_targets" not in _merged(context)["supplemental_scan_evidence"][-1]
    assert capsys.readouterr().out.endswith(
        f"needed=0 rechecked=0 bound={gate.FIXPOINT_RECHECK_MAX_TARGETS} "
        "result=confirmed\n"
    )


def test_no_timeout_in_the_primary_scan_prints_no_record(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _write_primary(context, _report())
    calls = _install_scripted_scans(monkeypatch, {})

    gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert calls == []
    assert capsys.readouterr().out == ""


def test_preserved_primary_reports_are_not_copied_again(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_primary(context, _report(timeouts=[_timeout()]))
    _install_scripted_scans(
        monkeypatch, {CONFIRMATION: (_report(scanned=(SLOW,)), _sarif())}
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=True)

    assert not (context.scan_output_directory / "semgrep-primary.json").exists()


def test_recheck_findings_are_kept_as_findings_in_json_and_sarif(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_primary(context, _report(timeouts=[_timeout()], results=[_finding(1)]))
    _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (
                _report(scanned=(SLOW,), timeouts=[_timeout()], results=[_finding(1)]),
                _sarif(1),
            ),
            _recheck_prefix(1): (
                _report(scanned=(SLOW,), results=[_finding(1), _finding(9)]),
                _sarif(1, 9),
            ),
        },
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [item["start"]["line"] for item in _merged(context)["results"]] == [1, 9]
    sarif = json.loads(context.sarif_path.read_text(encoding="utf-8"))
    regions = [
        item["locations"][0]["physicalLocation"]["region"]["startLine"]
        for item in sarif["runs"][0]["results"]
    ]
    assert regions == [1, 9]


@pytest.mark.parametrize(
    ("recheck", "message"),
    [
        (
            _report(scanned=(SLOW,), timeouts=[_timeout()]),
            "fixpoint recheck supplemental scan has missing or timed-out analysis",
        ),
        (
            {**_report(scanned=(SLOW,)), "time": {}},
            "fixpoint recheck supplemental scan has missing or timed-out analysis",
        ),
        (
            {**_report(scanned=(SLOW,)), "errors": [{"message": "partial"}]},
            "fixpoint recheck supplemental scan reported diagnostics",
        ),
        (
            {**_report(scanned=(SLOW,)), "skipped_rules": [{"rule": "r"}]},
            "fixpoint recheck supplemental scan skipped rules",
        ),
        (
            _report(scanned=(OTHER,)),
            "fixpoint recheck supplemental scan did not scan the exact target set",
        ),
        (
            _report(scanned=(SLOW,), results=[_finding(1, OTHER)]),
            "fixpoint recheck supplemental finding is outside its target set",
        ),
    ],
)
def test_incomplete_recheck_stays_fatal_and_leaves_the_report_alone(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    recheck: dict[str, Any],
    message: str,
) -> None:
    primary = _report(timeouts=[_timeout()])
    _write_primary(context, primary)
    calls = _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (_report(scanned=(SLOW,), timeouts=[_timeout()]), _sarif()),
            _recheck_prefix(1): (recheck, _sarif()),
        },
    )

    with pytest.raises(gate.SemgrepGateError, match=message):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 2
    assert _merged(context) == primary
    assert capsys.readouterr().out.endswith(
        "needed=1 rechecked=1 bound=4 result=failed\n"
    )


@pytest.mark.parametrize(
    ("kind", "message"),
    [
        ("status", "fixpoint recheck scan returned an invalid status"),
        ("error", "Semgrep container could not run: timed out"),
        ("evidence", "fixpoint recheck evidence is missing or invalid"),
    ],
)
def test_recheck_scan_failures_stay_fatal(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    kind: str,
    message: str,
) -> None:
    primary = _report(timeouts=[_timeout()])
    _write_primary(context, primary)
    prefix = _recheck_prefix(1)
    calls = _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (_report(scanned=(SLOW,), timeouts=[_timeout()]), _sarif()),
            prefix: (_report(scanned=(SLOW,)), _sarif()),
        },
        statuses={prefix: 2} if kind == "status" else None,
        errors=({prefix: gate.SemgrepGateError(message)} if kind == "error" else None),
        without_evidence=frozenset({prefix}) if kind == "evidence" else frozenset(),
    )

    with pytest.raises(gate.SemgrepGateError, match=message):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 2
    assert _merged(context) == primary
    assert capsys.readouterr().out.endswith("result=failed\n")


def test_overlay_change_during_a_recheck_stays_fatal(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_primary(context, _report(timeouts=[_timeout()]))
    _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (_report(scanned=(SLOW,), timeouts=[_timeout()]), _sarif()),
            _recheck_prefix(1): (_report(scanned=(SLOW,)), _sarif()),
        },
    )
    hashes = iter([{"f": "hash"}, {"f": "changed"}])
    monkeypatch.setattr(gate, "_tree_file_hashes", lambda *_a, **_k: next(hashes))

    with pytest.raises(
        gate.SemgrepGateError,
        match="rendered scan overlay changed during fixpoint recheck",
    ):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)


def test_source_and_index_are_verified_after_every_scan(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_primary(context, _report(timeouts=[_timeout(SLOW), _timeout(OTHER)]))
    both = [_timeout(SLOW), _timeout(OTHER)]
    _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (_report(timeouts=both), _sarif()),
            _recheck_prefix(1): (_report(scanned=(OTHER,)), _sarif()),
            _recheck_prefix(2): (_report(scanned=(SLOW,)), _sarif()),
        },
    )
    snapshots: list[str] = []
    indexes: list[str] = []
    monkeypatch.setattr(
        gate, "_verify_source_snapshot", lambda *_args: snapshots.append("scan")
    )
    monkeypatch.setattr(
        gate, "_verify_index_unchanged", lambda **_kwargs: indexes.append("scan")
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(snapshots) == len(indexes) == 3


def test_rechecks_stop_at_the_first_failing_file(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    files = _paths(3)
    timeouts = [_timeout(path) for path in files]
    primary = _report(scanned=files, timeouts=timeouts)
    _write_primary(context, primary)
    calls = _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (_report(scanned=files, timeouts=timeouts), _sarif()),
            _recheck_prefix(1): (_report(scanned=(files[0],)), _sarif()),
            _recheck_prefix(2): (
                _report(scanned=(files[1],), timeouts=[_timeout(files[1])]),
                _sarif(),
            ),
            _recheck_prefix(3): (_report(scanned=(files[2],)), _sarif()),
        },
    )

    with pytest.raises(gate.SemgrepGateError, match="missing or timed-out analysis"):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["report_prefix"] for call in calls] == [
        CONFIRMATION,
        _recheck_prefix(1),
        _recheck_prefix(2),
    ]
    assert _merged(context) == primary
    assert capsys.readouterr().out.endswith(
        f"needed=3 rechecked=2 bound={gate.FIXPOINT_RECHECK_MAX_TARGETS} result=failed\n"
    )


def test_every_file_up_to_the_bound_is_rechecked_in_sorted_order(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    files = _paths(gate.FIXPOINT_RECHECK_MAX_TARGETS)
    timeouts = [_timeout(path) for path in reversed(files)]
    _write_primary(context, _report(scanned=files, timeouts=timeouts))
    scripted = {CONFIRMATION: (_report(scanned=files, timeouts=timeouts), _sarif())}
    for index, path in enumerate(files, start=1):
        scripted[_recheck_prefix(index)] = (_report(scanned=(path,)), _sarif())
    calls = _install_scripted_scans(monkeypatch, scripted)

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["target_paths"] for call in calls[1:]] == [(path,) for path in files]
    evidence = _merged(context)["supplemental_scan_evidence"][-1]
    assert evidence["rechecked_targets"] == list(files)


def test_more_files_than_the_bound_fail_without_any_recheck(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    count = gate.FIXPOINT_RECHECK_MAX_TARGETS + 1
    files = _paths(count)
    timeouts = [_timeout(path) for path in files]
    primary = _report(scanned=files, timeouts=timeouts)
    _write_primary(context, primary)
    calls = _install_scripted_scans(
        monkeypatch,
        {CONFIRMATION: (_report(scanned=files, timeouts=timeouts), _sarif())},
    )

    with pytest.raises(
        gate.SemgrepGateError, match="exceed the per-file recheck bound"
    ):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["report_prefix"] for call in calls] == [CONFIRMATION]
    assert _merged(context) == primary
    assert capsys.readouterr().out == (
        f"semgrep-fixpoint-recheck needed={count} rechecked=0 "
        f"bound={gate.FIXPOINT_RECHECK_MAX_TARGETS} result=failed\n"
    )


def test_missing_timeout_evidence_rechecks_every_target_within_the_bound(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_primary(context, _report(timeouts=[_timeout(SLOW), _timeout(OTHER)]))
    no_evidence = {**_report(), "time": {}}
    calls = _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (no_evidence, _sarif()),
            _recheck_prefix(1): (_report(scanned=(OTHER,)), _sarif()),
            _recheck_prefix(2): (_report(scanned=(SLOW,)), _sarif()),
        },
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["target_paths"] for call in calls[1:]] == [(OTHER,), (SLOW,)]


def test_missing_timeout_evidence_across_too_many_targets_fails(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    files = _paths(gate.FIXPOINT_RECHECK_MAX_TARGETS + 1)
    _write_primary(
        context, _report(scanned=files, timeouts=[_timeout(path) for path in files])
    )
    calls = _install_scripted_scans(
        monkeypatch,
        {CONFIRMATION: ({**_report(scanned=files), "time": {}}, _sarif())},
    )

    with pytest.raises(gate.SemgrepGateError, match="per-file recheck bound"):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 1


@pytest.mark.parametrize(
    ("entry", "message"),
    [
        ({"message": "no location"}, "fixpoint confirmation timeout names no target"),
        (
            _timeout("scripts/never_scanned.py"),
            "names a file outside its target set",
        ),
    ],
)
def test_unattributable_confirmation_timeout_is_not_rechecked(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    entry: dict[str, Any],
    message: str,
) -> None:
    _write_primary(context, _report(timeouts=[_timeout()]))
    calls = _install_scripted_scans(
        monkeypatch,
        {CONFIRMATION: (_report(scanned=(SLOW,), timeouts=[entry]), _sarif())},
    )

    with pytest.raises(gate.SemgrepGateError, match=message):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 1


def test_diagnostics_beside_a_timeout_are_not_rechecked(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _write_primary(context, _report(timeouts=[_timeout()]))
    confirmation = {
        **_report(scanned=(SLOW,), timeouts=[_timeout()]),
        "errors": [{"message": "partial"}],
    }
    calls = _install_scripted_scans(
        monkeypatch, {CONFIRMATION: (confirmation, _sarif())}
    )

    with pytest.raises(
        gate.SemgrepGateError,
        match="fixpoint confirmation supplemental scan reported diagnostics",
    ):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 1
    assert capsys.readouterr().out == ""


def test_malformed_recheck_results_cannot_be_merged() -> None:
    with pytest.raises(gate.SemgrepGateError, match="inputs are malformed"):
        gate._merge_fixpoint_confirmation(
            _report(timeouts=[_timeout()]),
            _report(),
            (SLOW,),
            [(SLOW, {**_report(), "results": None})],
        )


def test_recheck_reports_are_cleaned_and_preserved_like_the_confirmation(
    tmp_path: Path,
) -> None:
    names = [
        f"{prefix}.{extension}"
        for prefix in (
            CONFIRMATION,
            *(
                _recheck_prefix(index)
                for index in range(1, gate.FIXPOINT_RECHECK_MAX_TARGETS + 1)
            ),
        )
        for extension in ("json", "sarif")
    ]
    assert names == list(gate._FIXPOINT_REPORT_NAMES)
    source = tmp_path / "source"
    source.mkdir()
    for name in names:
        (source / name).write_text("{}", encoding="utf-8")
    kept = tmp_path / "kept"
    kept.mkdir()

    gate._persist_reports(source, kept)

    assert sorted(path.name for path in kept.iterdir()) == sorted(names)

    repository = tmp_path / "repository"
    repository.mkdir()
    gate._prepare_output_directory(source, repository, repository / ".audit")

    assert list(source.iterdir()) == []


def test_record_line_is_closed_and_names_no_file(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    named_file = "scripts/distinctive-file-name.py"
    _write_primary(
        context,
        _report(scanned=(named_file,), timeouts=[_timeout(named_file)]),
    )
    _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (
                _report(scanned=(named_file,), timeouts=[_timeout(named_file)]),
                _sarif(),
            ),
            _recheck_prefix(1): (_report(scanned=(named_file,)), _sarif()),
        },
    )

    gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    output = capsys.readouterr().out
    assert re.fullmatch(RECORD_PATTERN, output)
    assert "distinctive" not in output


def test_docker_confirmation_scan_uses_one_job_and_exact_files(tmp_path: Path) -> None:
    root = tmp_path / "root"
    target = root / SLOW
    target.parent.mkdir(parents=True)
    target.write_text("x = 1\n", encoding="utf-8")
    output = tmp_path / "out"
    output.mkdir()
    commands: list[list[str]] = []
    container_names: list[str] = []

    def runner(command: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        commands.append(command)
        if command[:2] == ["docker", "run"]:
            cid = Path(command[command.index("--cidfile") + 1])
            cid.write_text("b" * 64, encoding="utf-8")
            container_names.append(command[command.index("--name") + 1])
            return subprocess.CompletedProcess(command, 0, "", "")
        if command[:2] == ["docker", "inspect"]:
            name = "/" + container_names[-1]
            return subprocess.CompletedProcess(command, 0, f"{'b' * 64} {name}\n", "")
        return subprocess.CompletedProcess(command, 0, "", "")

    status = gate._docker_scan(
        scan_root=root,
        output_directory=output,
        image=IMAGE,
        command_runner=runner,
        scan_id="semgrep-fixpoint-confirmation",
        report_prefix="semgrep-fixpoint-confirmation",
        target_paths=(SLOW,),
        explicit_file_targets=True,
        jobs=1,
    )

    assert status == 0
    scan = next(command for command in commands if command[:2] == ["docker", "run"])
    assert scan[scan.index("--timeout") + 1] == "10"
    assert "--timeout-threshold" not in scan
    assert scan[scan.index("--jobs") + 1] == "1"
    assert scan[-1] == SLOW
    assert "--scan-unknown-extensions" not in scan
    assert "--disable-nosem" in scan


@pytest.mark.parametrize(
    "targets", [(".",), ("../outside.py",), ("scripts/missing.py",)]
)
def test_docker_confirmation_scan_rejects_non_file_targets(
    tmp_path: Path, targets: tuple[str, ...]
) -> None:
    def runner(command: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        pytest.fail(f"no process may start for rejected targets: {command[0]}")

    with pytest.raises(gate.SemgrepGateError, match="explicit-target scan"):
        gate._docker_scan(
            scan_root=tmp_path,
            output_directory=tmp_path,
            image=IMAGE,
            command_runner=runner,
            target_paths=targets,
            explicit_file_targets=True,
        )


def test_run_gate_confirms_after_all_supplements_before_dispositions() -> None:
    source = RUNNER_PATH.read_text(encoding="utf-8")
    body = source[source.index("def run_gate(") :]
    order = [
        body.index("_run_inline_javascript_supplement("),
        body.index("_run_fixpoint_confirmation("),
        body.index("_evaluate_merged_dispositions("),
    ]
    assert order == sorted(order)


def test_rules_git_commands_cannot_touch_the_repository_exported_to_hooks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A hook in a linked worktree inherits GIT_DIR; `git init` must ignore it."""
    decoy = tmp_path / "decoy"
    subprocess.run(  # noqa: S603  # Fixed git command on a temporary repository.
        ["git", "init", "--quiet", str(decoy)],  # noqa: S607  # git comes from PATH.
        check=True,
    )
    decoy_config = decoy / ".git" / "config"
    before = decoy_config.read_bytes()
    monkeypatch.setenv("GIT_DIR", str(decoy / ".git"))
    monkeypatch.setenv("GIT_INDEX_FILE", str(decoy / ".git" / "index"))
    rules = tmp_path / "rules"
    rules.mkdir()

    gate._run_git(["git", "init", "--quiet"], cwd=rules, command_runner=subprocess.run)
    gate._run_git(
        ["git", "remote", "add", "origin", gate.RULES_URL],
        cwd=rules,
        command_runner=subprocess.run,
    )

    assert decoy_config.read_bytes() == before
    assert gate.RULES_URL in (rules / ".git" / "config").read_text(encoding="utf-8")


# Per-rule timeouts -----------------------------------------------------------------
#
# Semgrep's own `--timeout` limit (10 s per rule and file) is reported as a
# `Timeout` diagnostic. Like a fixpoint timeout it can follow from CPU contention,
# so its file is rechecked alone under the same limits, and every other outcome
# keeps failing the gate.


def _repository(tmp_path: Path, files: tuple[str, ...]) -> Path:
    repository = tmp_path / "repository"
    for name in files:
        target = repository / name
        target.parent.mkdir(parents=True, exist_ok=True)
        lines = (f"value_{number} = {number}" for number in range(1, 21))
        target.write_text("\n".join(lines) + "\n", encoding="utf-8")
    shutil.copyfile(REPOSITORY_ROOT / ".semgrepignore", repository / ".semgrepignore")
    return repository


def _gate_problems(
    context: SimpleNamespace, tmp_path: Path, files: tuple[str, ...] = (SLOW, OTHER)
) -> list[str]:
    """Return why the dispositions gate rejects the report, empty if it passes."""
    ledger = tmp_path / "dispositions.json"
    ledger.write_text(json.dumps({"dispositions": []}), encoding="utf-8")
    try:
        return dispositions.evaluate(
            context.results_path,
            ledger,
            _repository(tmp_path, files),
            date(2026, 12, 19),
            check_id_prefix="out.",
        )
    except dispositions.GateError as exc:
        return [str(exc)]


def test_rule_timeout_alone_is_not_accepted_without_the_recheck(
    context: SimpleNamespace, tmp_path: Path
) -> None:
    _write_primary(context, _report(errors=[_rule_timeout()]))

    assert _gate_problems(context, tmp_path) == [
        "Semgrep reported 1 diagnostic(s); results are not authoritative"
    ]


def test_rule_timeout_then_clean_recheck_passes_the_gate(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    entry = _rule_timeout()
    _write_primary(context, _report(errors=[entry], results=[]))
    calls = _install_scripted_scans(
        monkeypatch, {_recheck_prefix(1): (_report(scanned=(SLOW,)), _sarif())}
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["report_prefix"] for call in calls] == [_recheck_prefix(1)]
    recheck = calls[0]
    assert recheck["target_paths"] == (SLOW,)
    assert recheck["jobs"] == 1
    assert recheck["explicit_file_targets"] is True
    assert recheck["image"] == IMAGE
    assert recheck["scan_root"] == context.overlay_root
    assert recheck["timeout_seconds"] == gate.FIXPOINT_CONFIRMATION_TIMEOUT_SECONDS
    assert gate.RULE_TIMEOUT_SECONDS == 10
    merged = _merged(context)
    assert merged["errors"] == []
    assert merged["time"] == {"fixpoint_timeouts": []}
    evidence = merged["supplemental_scan_evidence"][-1]
    assert evidence["mode"] == "timeout-confirmation"
    assert evidence["targets"] == []
    assert evidence["confirmed_fixpoint_timeouts"] == []
    assert evidence["confirmed_rule_timeouts"] == [entry]
    assert evidence["time"] is None
    assert evidence["rechecked_targets"] == [SLOW]
    assert (context.scan_output_directory / "semgrep-primary.json").is_file()
    assert capsys.readouterr().out == (
        f"semgrep-fixpoint-recheck needed=1 rechecked=1 "
        f"bound={gate.FIXPOINT_RECHECK_MAX_TARGETS} result=confirmed\n"
    )
    assert _gate_problems(context, tmp_path) == []


def test_rule_timeout_then_repeated_timeout_fails_the_gate(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    primary = _report(errors=[_rule_timeout()])
    _write_primary(context, primary)
    calls = _install_scripted_scans(
        monkeypatch,
        {
            _recheck_prefix(1): (
                _report(scanned=(SLOW,), errors=[_rule_timeout()]),
                _sarif(),
            )
        },
    )

    with pytest.raises(gate.SemgrepGateError, match="repeated a rule timeout"):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 1
    assert _merged(context) == primary
    assert capsys.readouterr().out == (
        f"semgrep-fixpoint-recheck needed=1 rechecked=1 "
        f"bound={gate.FIXPOINT_RECHECK_MAX_TARGETS} result=failed\n"
    )
    assert _gate_problems(context, tmp_path) == [
        "Semgrep reported 1 diagnostic(s); results are not authoritative"
    ]


@pytest.mark.parametrize(
    ("recheck", "message"),
    [
        (
            _report(scanned=(SLOW,), timeouts=[_timeout()]),
            "fixpoint recheck supplemental scan has missing or timed-out analysis",
        ),
        (
            _report(scanned=(SLOW,), errors=[{"type": "Out of memory", "path": SLOW}]),
            "fixpoint recheck supplemental scan reported diagnostics",
        ),
        (
            _report(scanned=(OTHER,)),
            "fixpoint recheck supplemental scan did not scan the exact target set",
        ),
    ],
)
def test_rule_timeout_recheck_with_any_other_incompleteness_fails_the_gate(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    recheck: dict[str, Any],
    message: str,
) -> None:
    primary = _report(errors=[_rule_timeout()])
    _write_primary(context, primary)
    _install_scripted_scans(monkeypatch, {_recheck_prefix(1): (recheck, _sarif())})

    with pytest.raises(gate.SemgrepGateError, match=message):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert _merged(context) == primary


def test_rule_timeout_then_finding_on_recheck_fails_the_gate(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _write_primary(context, _report(errors=[_rule_timeout()]))
    _install_scripted_scans(
        monkeypatch,
        {
            _recheck_prefix(1): (
                _report(scanned=(SLOW,), results=[_finding(9)]),
                _sarif(9),
            )
        },
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    merged = _merged(context)
    assert merged["errors"] == []
    assert [item["start"]["line"] for item in merged["results"]] == [9]
    sarif = json.loads(context.sarif_path.read_text(encoding="utf-8"))
    regions = [
        item["locations"][0]["physicalLocation"]["region"]["startLine"]
        for item in sarif["runs"][0]["results"]
    ]
    assert regions == [1, 9]
    problems = _gate_problems(context, tmp_path)
    assert len(problems) == 1
    assert problems[0].startswith("unreviewed Semgrep finding: rule scripts/slow.py")


def test_rule_timeout_recheck_runs_for_each_file_in_sorted_order(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    files = _paths(3)
    entries = [_rule_timeout(path) for path in reversed(files)]
    entries.append(_rule_timeout(files[0], rule="out.other"))
    _write_primary(context, _report(scanned=files, errors=entries))
    scripted = {
        _recheck_prefix(index): (_report(scanned=(path,)), _sarif())
        for index, path in enumerate(files, start=1)
    }
    calls = _install_scripted_scans(monkeypatch, scripted)

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["target_paths"] for call in calls] == [(path,) for path in files]
    merged = _merged(context)
    assert merged["errors"] == []
    evidence = merged["supplemental_scan_evidence"][-1]
    assert evidence["rechecked_targets"] == list(files)
    assert evidence["confirmed_rule_timeouts"] == entries
    assert _gate_problems(context, tmp_path, files) == []


def test_rule_timeouts_beyond_the_recheck_bound_fail_without_any_scan(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    count = gate.FIXPOINT_RECHECK_MAX_TARGETS + 1
    files = _paths(count)
    primary = _report(scanned=files, errors=[_rule_timeout(path) for path in files])
    _write_primary(context, primary)
    calls = _install_scripted_scans(monkeypatch, {})

    with pytest.raises(
        gate.SemgrepGateError, match="exceed the per-file recheck bound"
    ):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert calls == []
    assert _merged(context) == primary
    assert capsys.readouterr().out == (
        f"semgrep-fixpoint-recheck needed={count} rechecked=0 "
        f"bound={gate.FIXPOINT_RECHECK_MAX_TARGETS} result=failed\n"
    )


@pytest.mark.parametrize(
    ("entry", "message"),
    [
        ({**_rule_timeout(), "rule_id": None}, "Semgrep rule timeout names no rule"),
        ({**_rule_timeout(), "rule_id": ""}, "Semgrep rule timeout names no rule"),
        (
            {key: value for key, value in _rule_timeout().items() if key != "path"},
            "Semgrep rule timeout names no target",
        ),
        (
            _rule_timeout("scripts/never_scanned.py"),
            "Semgrep rule timeout names an unscanned target",
        ),
    ],
)
def test_unattributable_rule_timeout_is_not_rechecked(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    entry: dict[str, Any],
    message: str,
) -> None:
    primary = _report(errors=[entry])
    _write_primary(context, primary)
    calls = _install_scripted_scans(monkeypatch, {})

    with pytest.raises(gate.SemgrepGateError, match=message):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert calls == []
    assert _merged(context) == primary
    assert capsys.readouterr().out == ""
    assert not (context.scan_output_directory / "semgrep-primary.json").exists()


@pytest.mark.parametrize(
    "error_type",
    [
        "Fixpoint timeout",
        "FixpointTimeout",
        "Timeout during interfile analysis",
        "Out of memory",
        "Stack overflow",
        "Syntax error",
        ["PatternParseError", ["pattern"]],
    ],
)
def test_other_diagnostics_are_not_treated_as_rule_timeouts(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    error_type: Any,
) -> None:
    entry = {**_rule_timeout(), "type": error_type}
    primary = _report(errors=[entry])
    _write_primary(context, primary)
    calls = _install_scripted_scans(monkeypatch, {})

    assert not gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert calls == []
    assert _merged(context) == primary
    assert _gate_problems(context, tmp_path) == [
        "Semgrep reported 1 diagnostic(s); results are not authoritative"
    ]


def test_diagnostics_beside_a_rule_timeout_stay_in_the_report(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    other = {"code": 2, "level": "warn", "type": "Out of memory", "path": OTHER}
    _write_primary(context, _report(errors=[other, _rule_timeout()]))
    _install_scripted_scans(
        monkeypatch, {_recheck_prefix(1): (_report(scanned=(SLOW,)), _sarif())}
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert _merged(context)["errors"] == [other]
    assert _gate_problems(context, tmp_path) == [
        "Semgrep reported 1 diagnostic(s); results are not authoritative"
    ]


def test_rule_timeout_recheck_never_invents_fixpoint_evidence(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    primary = {**_report(errors=[_rule_timeout()]), "time": {}}
    _write_primary(context, primary)
    _install_scripted_scans(
        monkeypatch, {_recheck_prefix(1): (_report(scanned=(SLOW,)), _sarif())}
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    merged = _merged(context)
    assert merged["errors"] == []
    assert merged["time"] == {}
    assert _gate_problems(context, tmp_path) == [
        "Semgrep JSON must contain a fixpoint timeout list"
    ]


def test_malformed_timing_cannot_be_merged_after_a_rule_timeout(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    primary = {**_report(errors=[_rule_timeout()]), "time": []}
    _write_primary(context, primary)
    calls = _install_scripted_scans(
        monkeypatch, {_recheck_prefix(1): (_report(scanned=(SLOW,)), _sarif())}
    )

    with pytest.raises(gate.SemgrepGateError, match="inputs are malformed"):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 1
    assert _merged(context) == primary


def test_non_list_errors_are_left_to_the_dispositions_gate(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    primary = {**_report(), "errors": "none"}
    _write_primary(context, primary)
    calls = _install_scripted_scans(monkeypatch, {})

    assert not gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert calls == []
    assert _merged(context) == primary
    assert _gate_problems(context, tmp_path) == [
        "Semgrep JSON must contain list results and errors"
    ]


def test_mixed_fixpoint_and_rule_timeouts_are_confirmed_together(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    first, second, third, fourth = _paths(4)
    files = (first, second, third, fourth)
    # `first` has both timeouts and `second` only a fixpoint timeout: the
    # confirmation scan covers them. `third` has only a rule timeout and `fourth`
    # is clean. `second` times out again in the confirmation scan.
    rule_entries = [_rule_timeout(first), _rule_timeout(third)]
    fixpoint_entries = [_timeout(first), _timeout(second)]
    _write_primary(
        context,
        _report(
            scanned=files,
            timeouts=fixpoint_entries,
            errors=rule_entries,
            results=[_finding(1, first)],
        ),
    )
    calls = _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (
                _report(scanned=(first, second), timeouts=[_timeout(second)]),
                _sarif(),
            ),
            _recheck_prefix(1): (_report(scanned=(second,)), _sarif()),
            _recheck_prefix(2): (
                _report(scanned=(third,), results=[_finding(4, third)]),
                _sarif(),
            ),
        },
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["report_prefix"] for call in calls] == [
        CONFIRMATION,
        _recheck_prefix(1),
        _recheck_prefix(2),
    ]
    assert [call["target_paths"] for call in calls] == [
        (first, second),
        (second,),
        (third,),
    ]
    merged = _merged(context)
    assert merged["errors"] == []
    assert merged["time"]["fixpoint_timeouts"] == []
    assert [item["path"] for item in merged["results"]] == [first, third]
    evidence = merged["supplemental_scan_evidence"][-1]
    assert evidence["mode"] == "timeout-confirmation"
    assert evidence["targets"] == [first, second]
    assert evidence["confirmed_fixpoint_timeouts"] == fixpoint_entries
    assert evidence["confirmed_rule_timeouts"] == rule_entries
    assert evidence["rechecked_targets"] == [second, third]
    assert capsys.readouterr().out == (
        f"semgrep-fixpoint-recheck needed=2 rechecked=2 "
        f"bound={gate.FIXPOINT_RECHECK_MAX_TARGETS} result=confirmed\n"
    )
    # Only the two findings, one per scan kind, stop the gate; no diagnostic is left.
    problems = _gate_problems(context, tmp_path, files)
    assert len(problems) == 2
    assert all(item.startswith("unreviewed Semgrep finding") for item in problems)


def test_mixed_timeouts_with_a_repeated_rule_timeout_fail_the_gate(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    first, second = _paths(2)
    files = (first, second)
    primary = _report(
        scanned=files,
        timeouts=[_timeout(first)],
        errors=[_rule_timeout(second)],
    )
    _write_primary(context, primary)
    calls = _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (_report(scanned=(first,)), _sarif()),
            _recheck_prefix(1): (
                _report(scanned=(second,), errors=[_rule_timeout(second)]),
                _sarif(),
            ),
        },
    )

    with pytest.raises(gate.SemgrepGateError, match="repeated a rule timeout"):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["report_prefix"] for call in calls] == [
        CONFIRMATION,
        _recheck_prefix(1),
    ]
    assert _merged(context) == primary
    assert capsys.readouterr().out.endswith(
        f"needed=1 rechecked=1 bound={gate.FIXPOINT_RECHECK_MAX_TARGETS} "
        "result=failed\n"
    )
    assert _gate_problems(context, tmp_path, files)


def test_mixed_timeouts_share_one_recheck_bound(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    files = _paths(gate.FIXPOINT_RECHECK_MAX_TARGETS + 1)
    fixpoint_files, rule_files = files[:-2], files[-2:]
    primary = _report(
        scanned=files,
        timeouts=[_timeout(path) for path in fixpoint_files],
        errors=[_rule_timeout(path) for path in rule_files],
    )
    _write_primary(context, primary)
    calls = _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (
                _report(
                    scanned=fixpoint_files,
                    timeouts=[_timeout(path) for path in fixpoint_files],
                ),
                _sarif(),
            )
        },
    )

    with pytest.raises(
        gate.SemgrepGateError, match="exceed the per-file recheck bound"
    ):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["report_prefix"] for call in calls] == [CONFIRMATION]
    assert _merged(context) == primary
    assert capsys.readouterr().out == (
        f"semgrep-fixpoint-recheck needed={len(files)} rechecked=0 "
        f"bound={gate.FIXPOINT_RECHECK_MAX_TARGETS} result=failed\n"
    )


def test_rule_timeout_in_the_confirmation_scan_is_rechecked_alone(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _write_primary(context, _report(timeouts=[_timeout(SLOW), _timeout(OTHER)]))
    calls = _install_scripted_scans(
        monkeypatch,
        {
            CONFIRMATION: (
                _report(errors=[_rule_timeout(OTHER)]),
                _sarif(),
            ),
            _recheck_prefix(1): (_report(scanned=(OTHER,)), _sarif()),
        },
    )

    assert gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert [call["target_paths"] for call in calls] == [(OTHER, SLOW), (OTHER,)]
    merged = _merged(context)
    assert merged["errors"] == []
    assert merged["time"]["fixpoint_timeouts"] == []
    evidence = merged["supplemental_scan_evidence"][-1]
    assert evidence["confirmed_rule_timeouts"] == []
    assert evidence["rechecked_targets"] == [OTHER]
    assert _gate_problems(context, tmp_path) == []


@pytest.mark.parametrize(
    ("entry", "message"),
    [
        (
            _rule_timeout("scripts/never_scanned.py"),
            "names a file outside its target set",
        ),
        (
            {**_rule_timeout(), "rule_id": None},
            "Semgrep rule timeout names no rule",
        ),
    ],
)
def test_unattributable_rule_timeout_in_the_confirmation_scan_is_not_rechecked(
    context: SimpleNamespace,
    monkeypatch: pytest.MonkeyPatch,
    entry: dict[str, Any],
    message: str,
) -> None:
    primary = _report(timeouts=[_timeout()])
    _write_primary(context, primary)
    calls = _install_scripted_scans(
        monkeypatch,
        {CONFIRMATION: (_report(scanned=(SLOW,), errors=[entry]), _sarif())},
    )

    with pytest.raises(gate.SemgrepGateError, match=message):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 1
    assert _merged(context) == primary


def test_other_diagnostics_beside_a_confirmation_rule_timeout_stay_fatal(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_primary(context, _report(timeouts=[_timeout()]))
    confirmation = _report(
        scanned=(SLOW,),
        errors=[_rule_timeout(), {"type": "Out of memory", "path": SLOW}],
    )
    calls = _install_scripted_scans(
        monkeypatch, {CONFIRMATION: (confirmation, _sarif())}
    )

    with pytest.raises(
        gate.SemgrepGateError,
        match="fixpoint confirmation supplemental scan reported diagnostics",
    ):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 1


def test_run_gate_runs_the_rule_timeout_recheck_in_the_same_stage() -> None:
    source = RUNNER_PATH.read_text(encoding="utf-8")
    body = source[source.index("def run_gate(") :]
    assert body.count("_run_fixpoint_confirmation(") == 1
    assert "_run_rule_timeout" not in source


@pytest.mark.parametrize(
    "primary",
    [
        _report(timeouts=[_timeout()]),
        _report(errors=[_rule_timeout()]),
    ],
)
def test_timeouts_without_scanned_target_evidence_cannot_be_confirmed(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, primary: dict[str, Any]
) -> None:
    malformed = {**primary, "paths": {"scanned": "everything", "skipped": []}}
    _write_primary(context, malformed)
    calls = _install_scripted_scans(monkeypatch, {})

    with pytest.raises(gate.SemgrepGateError, match="malformed scanned target"):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert calls == []
    assert _merged(context) == malformed


def test_non_list_errors_in_the_confirmation_scan_stay_fatal(
    context: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_primary(context, _report(timeouts=[_timeout()]))
    confirmation = {**_report(scanned=(SLOW,)), "errors": "none"}
    calls = _install_scripted_scans(
        monkeypatch, {CONFIRMATION: (confirmation, _sarif())}
    )

    with pytest.raises(
        gate.SemgrepGateError,
        match="fixpoint confirmation supplemental scan reported diagnostics",
    ):
        gate._run_fixpoint_confirmation(context, primary_reports_preserved=False)

    assert len(calls) == 1
