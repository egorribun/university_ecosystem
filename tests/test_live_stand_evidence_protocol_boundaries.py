"""Fail-closed boundaries for the live Playwright evidence protocols."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from scripts import live_stand_playwright_evidence as evidence
from tests import test_live_stand as contracts


def test_map_zoom_diagnostics_accept_only_bounded_phase_and_duration_records() -> None:
    rows = (
        "UE_LIVE_MAP_ZOOM_V1 project=desktop attempt=0 sample=1 total=2 "
        "step=0 phase=0 duration_ms=50\n"
        "UE_LIVE_MAP_ZOOM_V1 project=desktop attempt=0 sample=2 total=2 "
        "step=2 phase=3 duration_ms=63\r\n"
        "UE_LIVE_MAP_ZOOM_V1 project=mobile attempt=1 sample=1 total=1 "
        "step=3 phase=4 duration_ms=60000\n"
    )
    assert evidence._live_playwright_map_zoom_tasks(rows) == [
        ("desktop", 0, 1, 2, 0, 0, 50),
        ("desktop", 0, 2, 2, 2, 3, 63),
        ("mobile", 1, 1, 1, 3, 4, 60000),
    ]


def test_map_zoom_diagnostics_reject_malformed_or_private_fields() -> None:
    row = (
        "UE_LIVE_MAP_ZOOM_V1 project=desktop attempt=0 sample=1 total=2 "
        "step=2 phase=3 duration_ms=63\n"
    )
    replacements = (
        ("project=desktop", "project=other"),
        ("attempt=0", "attempt=2"),
        ("sample=1", "sample=9"),
        ("total=2", "total=0"),
        ("total=2", "total=1000"),
        ("sample=1 total=2", "sample=2 total=1"),
        ("step=2", "step=4"),
        ("step=2 phase=3", "step=0 phase=3"),
        ("step=2 phase=3", "step=2 phase=0"),
        ("step=2 phase=3", "step=2 phase=4"),
        ("phase=3", "phase=5"),
        ("duration_ms=63", "duration_ms=49"),
        ("duration_ms=63", "duration_ms=60001"),
        ("duration_ms=63", "duration_ms=063"),
        ("\n", " private-value\n"),
        ("\n", " " + "x" * 200 + "\n"),
        ("\n", ""),
        ("UE_LIVE", "private\rUE_LIVE"),
    )
    for old, new in replacements:
        assert evidence._live_playwright_map_zoom_tasks(row.replace(old, new)) == []


def test_map_zoom_diagnostics_deduplicate_by_attempt_and_sample() -> None:
    rows = []
    for project in ("desktop", "mobile"):
        for attempt in range(2):
            for sample in range(1, 9):
                row = (
                    f"UE_LIVE_MAP_ZOOM_V1 project={project} attempt={attempt} "
                    f"sample={sample} total=8 step=1 phase=1 duration_ms={50 + sample}\n"
                )
                rows.extend((row, row))
    parsed = evidence._live_playwright_map_zoom_tasks("".join(rows))
    assert len(parsed) == 32
    assert parsed[0] == ("desktop", 0, 1, 8, 1, 1, 51)
    assert parsed[-1] == ("mobile", 1, 8, 8, 1, 1, 58)


def test_map_zoom_diagnostics_reject_conflicting_totals_within_attempt() -> None:
    rows = (
        "UE_LIVE_MAP_ZOOM_V1 project=desktop attempt=0 sample=1 total=2 "
        "step=1 phase=1 duration_ms=51\n"
        "UE_LIVE_MAP_ZOOM_V1 project=desktop attempt=0 sample=2 total=3 "
        "step=1 phase=2 duration_ms=52\n"
    )
    assert evidence._live_playwright_map_zoom_tasks(rows) == [
        ("desktop", 0, 1, 2, 1, 1, 51)
    ]


def test_story_memory_cycle_rejects_a_malformed_nested_sample() -> None:
    valid = contracts._story_memory_cycle_trace_record()
    samples = dict(valid["samples"])
    samples["baseline"] = []
    malformed = {**valid, "samples": samples}

    assert evidence._validated_story_memory_cycle_trace(malformed) is None
    rows = contracts._story_memory_cycle_trace_row(malformed)
    rows += contracts._story_memory_cycle_trace_row(valid)
    assert evidence._live_playwright_story_memory_cycle_trace_diagnostics(rows) == [
        valid
    ]


def test_story_memory_cycle_deduplicates_before_applying_its_record_cap() -> None:
    records = []
    for value in range(1, 6):
        record = contracts._story_memory_cycle_trace_record()
        samples = {
            name: dict(sample) if isinstance(sample, dict) else sample
            for name, sample in record["samples"].items()
        }
        samples["baseline"]["nodes"] = value
        record["samples"] = samples
        records.append(record)

    output = "".join(
        contracts._story_memory_cycle_trace_row(record)
        for record in (records[0], records[0], *records[1:])
    )

    parsed = evidence._live_playwright_story_memory_cycle_trace_diagnostics(output)
    assert parsed == records[:4]
    assert len(parsed) == 4


def test_story_memory_cycle_preserves_bounded_mismatch_and_historical_rows() -> None:
    historical = contracts._story_memory_cycle_trace_record()
    samples = historical["samples"]
    assert isinstance(samples, dict)
    warm = {"documents": 2, "nodes": 788, "jsEventListeners": 458}
    actual = {**warm, "nodes": 789}
    for cycle, observed in ((0, actual), (19, actual), (17, warm), (0, warm)):
        current = {
            **historical,
            "samples": {**samples, "afterCloseSettled": observed},
            "mismatch": {"cycle": cycle, "warmDOM": warm, "actualDOM": observed},
        }
        rows = contracts._story_memory_cycle_trace_row(historical)
        rows += contracts._story_memory_cycle_trace_row(current)
        assert evidence._live_playwright_story_memory_cycle_trace_diagnostics(rows) == [
            historical,
            current,
        ]


def test_story_memory_cycle_rejects_malformed_mismatch_records() -> None:
    valid = contracts._story_memory_cycle_trace_record()
    warm = {"documents": 2, "nodes": 788, "jsEventListeners": 458}
    actual = {**warm, "nodes": 789}
    mismatch = {"cycle": 1, "warmDOM": warm, "actualDOM": actual}
    bad_mismatches = (
        None,
        {**mismatch, "cycle": True},
        {**mismatch, "cycle": -1},
        {**mismatch, "cycle": 20},
        {**mismatch, "cycle": 1.5},
        {**mismatch, "extra": "private-value"},
        {**mismatch, "warmDOM": {**warm, "extra": "private-value"}},
        {**mismatch, "actualDOM": {**actual, "nodes": True}},
        {**mismatch, "actualDOM": {**actual, "nodes": -1}},
        {**mismatch, "actualDOM": {**actual, "nodes": 2**53}},
        {**mismatch, "actualDOM": None},
        {**mismatch, "warmDOM": {**warm, "nodes": 999}},
    )
    rows = "".join(
        contracts._story_memory_cycle_trace_row({**valid, "mismatch": bad})
        for bad in bad_mismatches
    )
    assert evidence._live_playwright_story_memory_cycle_trace_diagnostics(rows) == []
    bad_cycle_zero = {**mismatch, "cycle": 0}
    assert (
        evidence._live_playwright_story_memory_cycle_trace_diagnostics(
            contracts._story_memory_cycle_trace_row(
                {**valid, "mismatch": bad_cycle_zero}
            )
        )
        == []
    )
    samples = valid["samples"]
    assert isinstance(samples, dict)
    for cycle, missing in ((1, "baseline"), (0, "afterCloseSettled")):
        incomplete = {
            **valid,
            "diagnosticStatus": "partial",
            "samples": {**samples, missing: None},
            "mismatch": {**mismatch, "cycle": cycle},
        }
        assert (
            evidence._live_playwright_story_memory_cycle_trace_diagnostics(
                contracts._story_memory_cycle_trace_row(incomplete)
            )
            == []
        )


def test_story_memory_cycle_regions_accept_only_closed_v2_counts() -> None:
    historical = contracts._story_memory_cycle_trace_record()
    warm = {"documents": 2, "nodes": 788, "jsEventListeners": 458}
    actual = {**warm, "nodes": 852}
    region_counts = {
        "connectedDocumentNodes": 100,
        "mainNodes": 80,
        "scheduleNodes": 10,
        "newsNodes": 11,
        "eventsNodes": 12,
        "navNodes": 13,
        "dialogNodes": 0,
        "statusNodes": 2,
    }
    regions = {
        "baseline": region_counts,
        "afterMismatch": {**region_counts, "mainNodes": 81},
    }
    current = {
        **historical,
        "schema": 2,
        "mismatch": {
            "cycle": 17,
            "warmDOM": warm,
            "actualDOM": actual,
            "regions": regions,
        },
    }
    rows = contracts._story_memory_cycle_trace_row(historical)
    rows += contracts._story_memory_cycle_trace_row(current)
    assert evidence._live_playwright_story_memory_cycle_trace_diagnostics(rows) == [
        historical,
        current,
    ]
    for baseline, after_mismatch in (
        (None, region_counts),
        (region_counts, None),
        (None, None),
    ):
        partial = {
            **current,
            "mismatch": {
                **current["mismatch"],
                "regions": {"baseline": baseline, "afterMismatch": after_mismatch},
            },
        }
        assert evidence._validated_story_memory_cycle_trace(partial) == partial


def test_story_memory_cycle_regions_reject_private_or_malformed_values() -> None:
    record = contracts._story_memory_cycle_trace_record()
    warm = {"documents": 2, "nodes": 788, "jsEventListeners": 458}
    counts = {
        "connectedDocumentNodes": 100,
        "mainNodes": 80,
        "scheduleNodes": 10,
        "newsNodes": 11,
        "eventsNodes": 12,
        "navNodes": 13,
        "dialogNodes": 0,
        "statusNodes": 2,
    }
    mismatch = {
        "cycle": 2,
        "warmDOM": warm,
        "actualDOM": {**warm, "nodes": 852},
        "regions": {"baseline": counts, "afterMismatch": counts},
    }
    bad_regions = (
        None,
        {"baseline": counts},
        {"baseline": counts, "afterMismatch": counts, "private": "PRIVATE"},
        {"baseline": {**counts, "private": "PRIVATE"}, "afterMismatch": counts},
        {"baseline": {**counts, "mainNodes": True}, "afterMismatch": counts},
        {"baseline": {**counts, "mainNodes": -1}, "afterMismatch": counts},
        {"baseline": {**counts, "mainNodes": 2**53}, "afterMismatch": counts},
    )
    for regions in bad_regions:
        candidate = {
            **record,
            "schema": 2,
            "mismatch": {**mismatch, "regions": regions},
        }
        assert evidence._validated_story_memory_cycle_trace(candidate) is None
    assert evidence._validated_story_memory_cycle_trace({**record, "schema": 2}) is None
    assert (
        evidence._validated_story_memory_cycle_trace(
            {**record, "schema": 1, "mismatch": mismatch}
        )
        is None
    )


@pytest.mark.parametrize("exit_code", [0, 1])
def test_story_memory_cycle_regions_are_bounded_and_emitted_on_failure_only(
    exit_code: int,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    record = contracts._story_memory_cycle_trace_record()
    warm = {"documents": 2, "nodes": 788, "jsEventListeners": 458}
    counts = {
        "connectedDocumentNodes": 100,
        "mainNodes": 80,
        "scheduleNodes": 10,
        "newsNodes": 11,
        "eventsNodes": 12,
        "navNodes": 13,
        "dialogNodes": 0,
        "statusNodes": 2,
    }
    record.update(
        schema=2,
        mismatch={
            "cycle": 17,
            "warmDOM": warm,
            "actualDOM": {**warm, "nodes": 852},
            "regions": {"baseline": counts, "afterMismatch": None},
        },
    )
    row = contracts._story_memory_cycle_trace_row(record)
    malformed = contracts._story_memory_cycle_trace_row(
        {**record, "mismatch": {**record["mismatch"], "private": "PRIVATE"}}
    )
    oversized = "STORY_MEMORY_CYCLE_TRACE_DIAG " + "x" * 2049 + "\n"
    output = row + row + malformed + oversized + "PRIVATE_BODY\n"
    assert evidence._live_playwright_story_memory_cycle_trace_diagnostics(output) == [
        record
    ]
    completed = subprocess.CompletedProcess(
        contracts.live_stand._live_e2e_command(mode="smoke"),
        exit_code,
        stdout=output.encode(),
        stderr=b"PRIVATE_STACK\n",
    )
    contracts._patch_live_playwright_result(monkeypatch, completed)
    if exit_code:
        with pytest.raises(contracts.live_stand.StandError, match="exit code 1"):
            contracts.live_stand._run_live_playwright(
                cwd=tmp_path, environment={}, mode="smoke"
            )
    else:
        contracts.live_stand._run_live_playwright(
            cwd=tmp_path, environment={}, mode="smoke"
        )
    printed = capsys.readouterr()
    expected = "live E2E story memory cycle trace " + json.dumps(
        record, separators=(",", ":")
    )
    assert (expected in printed.out.splitlines()) is bool(exit_code)
    assert "PRIVATE" not in printed.out + printed.err


@pytest.mark.parametrize("exit_code", [0, 1])
@pytest.mark.parametrize("equal_counts", [False, True])
def test_story_memory_mismatch_is_projected_on_failure_only(
    exit_code: int,
    equal_counts: bool,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    record = contracts._story_memory_cycle_trace_record()
    warm = {"documents": 2, "nodes": 788, "jsEventListeners": 458}
    record["mismatch"] = {
        "cycle": 17 if equal_counts else 7,
        "warmDOM": warm,
        "actualDOM": warm if equal_counts else {**warm, "jsEventListeners": 459},
    }
    row = contracts._story_memory_cycle_trace_row(record)
    completed = subprocess.CompletedProcess(
        contracts.live_stand._live_e2e_command(mode="smoke"),
        exit_code,
        stdout=(row + "private-body\n").encode(),
        stderr=b"private-stack\n",
    )
    contracts._patch_live_playwright_result(monkeypatch, completed)
    if exit_code:
        with pytest.raises(contracts.live_stand.StandError, match="exit code 1"):
            contracts.live_stand._run_live_playwright(
                cwd=tmp_path, environment={}, mode="smoke"
            )
    else:
        contracts.live_stand._run_live_playwright(
            cwd=tmp_path, environment={}, mode="smoke"
        )
    printed = capsys.readouterr()
    expected = "live E2E story memory cycle trace " + json.dumps(
        record, separators=(",", ":")
    )
    assert (expected in printed.out.splitlines()) is bool(exit_code)
    assert "private-body" not in printed.out + printed.err
    assert "private-stack" not in printed.out + printed.err


def test_password_forgot_stats_reject_impossible_request_outcomes() -> None:
    base = contracts._password_forgot_record()["forgot"]
    no_request_with_response = {
        **base,
        "responses": "1",
        "status": "2xx",
        "responsePhase": "after-click",
    }
    conflicting_single_request = {
        **base,
        "requests": "1",
        "responses": "1",
        "completed": "1",
        "failed": "1",
        "status": "mixed",
        "responsePhase": "mixed",
    }

    assert evidence._validated_password_forgot_stat(no_request_with_response) is None
    assert evidence._validated_password_forgot_stat(conflicting_single_request) is None


def test_password_forgot_record_rejects_unconfirmed_requests_and_orphan_submit_state() -> (
    None
):
    unconfirmed = contracts._password_forgot_record()
    unconfirmed["scope"] = "unconfirmed"
    unconfirmed["forgot"] = {
        **unconfirmed["forgot"],
        "requests": "1",
        "responses": "1",
        "failed": "1",
        "status": "429",
        "responsePhase": "after-click",
    }

    snapshot_without_submit = contracts._password_forgot_record()
    snapshot_without_submit["snapshot"] = {
        "forgotRoute": True,
        "hydrated": True,
        "formPresent": True,
        "formInvalid": False,
        "formAlert": False,
        "submitPresent": False,
        "submitDisabled": False,
        "submitBusy": True,
        "successMarkerVisible": False,
    }

    assert evidence._validated_password_forgot_record(unconfirmed) is None
    assert evidence._validated_password_forgot_record(snapshot_without_submit) is None


def test_registration_admission_diagnostics_deduplicate_and_cap_records() -> None:
    stages = ("deadline", "origin", "state-root", "owner-read", "ledger-read")
    records = [
        contracts._registration_admission_diag_record(stage=stage) for stage in stages
    ]
    output = "".join(
        contracts._registration_admission_diag_row(record)
        for record in (records[0], records[0], *records[1:])
    )

    parsed = evidence._live_playwright_registration_admission_diagnostics(output)
    assert parsed == records[:4]
    assert len(parsed) == 4


def test_pwa_bundle_route_rejects_service_worker_without_any_route() -> None:
    invalid = contracts._pwa_bundle_route_diag_record(
        routeEntries=0,
        originMatches=0,
        bundlePathMatches=0,
        serviceWorkerRequestSeen=True,
    )
    valid = contracts._pwa_bundle_route_diag_record()

    assert evidence._validated_pwa_bundle_route_diag(invalid) is None
    rows = contracts._pwa_bundle_route_diag_row(invalid)
    rows += contracts._pwa_bundle_route_diag_row(valid)
    assert evidence._live_playwright_pwa_bundle_route_diagnostics(rows) == [valid]


def test_pwa_update_lifecycle_diagnostics_deduplicate_and_cap_records() -> None:
    records = [
        contracts._pwa_update_lifecycle_diag_record(controllerChangeCount=count)
        for count in range(5)
    ]
    output = "".join(
        contracts._pwa_update_lifecycle_diag_row(record)
        for record in (records[0], records[0], *records[1:])
    )

    parsed = evidence._live_playwright_pwa_update_lifecycle_diagnostics(output)
    assert parsed == records[:4]
    assert len(parsed) == 4


def test_map_zoom_attribution_accepts_only_matching_closed_partial_records() -> None:
    tasks = [("mobile", 1, 1, 1, 1, 2, 55)]
    valid = (
        "UE_LIVE_MAP_ZOOM_ATTRIBUTION_V1 project=mobile attempt=1 sample=1 "
        "category=map completeness=partial\n"
    )
    rendering = valid.replace("category=map", "category=rendering")
    bad = (
        valid.replace("category=map", "category=other")
        + valid.replace("category=map", "category=weather")
        + valid.replace("category=map", "category=router")
        + valid.replace("category=map", "category=private")
        + valid.replace("sample=1", "sample=2")
        + valid.replace("attempt=1", "attempt=0")
        + valid.replace("project=mobile", "project=desktop")
        + valid.replace("completeness=partial", "completeness=complete")
        + valid.replace("\n", " private\n")
        + valid.replace("\n", " " + "x" * 200 + "\n")
        + valid.replace("\n", "\x00\n")
        + valid.rstrip("\n")
    )
    assert evidence._live_playwright_map_zoom_attributions(
        valid + valid + rendering + bad, tasks
    ) == [
        ("mobile", 1, 1, "map"),
        ("mobile", 1, 1, "rendering"),
    ]
    assert evidence._live_playwright_map_zoom_attributions(valid, []) == []


def test_map_zoom_attribution_transport_is_failure_only_and_drops_private_fields(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    base = (
        "UE_LIVE_MAP_ZOOM_V1 project=mobile attempt=1 sample=1 total=1 "
        "step=1 phase=2 duration_ms=55\n"
    )
    attribution = (
        "UE_LIVE_MAP_ZOOM_ATTRIBUTION_V1 project=mobile attempt=1 sample=1 "
        "category=map completeness=partial\n"
    )
    private = "private-value"
    for code in (0, 1):
        result = subprocess.CompletedProcess(
            contracts.live_stand._live_e2e_command(mode="smoke"),
            code,
            stdout=(
                base + attribution + attribution.rstrip("\n") + " " + private + "\n"
            ).encode(),
            stderr=(attribution + private + "\n").encode(),
        )
        contracts._patch_live_playwright_result(monkeypatch, result)
        if code:
            with pytest.raises(contracts.live_stand.StandError, match="exit code 1"):
                contracts.live_stand._run_live_playwright(
                    cwd=tmp_path, environment={}, mode="smoke"
                )
        else:
            contracts.live_stand._run_live_playwright(
                cwd=tmp_path, environment={}, mode="smoke"
            )
        captured = capsys.readouterr()
        expected = "live E2E map zoom attribution project=mobile attempt=1 sample=1 category=map completeness=partial"
        assert (expected in captured.out) is bool(code)
        assert private not in captured.out + captured.err
        assert captured.err == ""


def test_map_zoom_attribution_deduplicates_and_caps_each_valid_attempt_sample() -> None:
    tasks = [
        (project, attempt, sample, 8, 1, 2, 55)
        for project in ("desktop", "mobile")
        for attempt in (0, 1)
        for sample in range(1, 9)
    ]
    rows = [
        f"UE_LIVE_MAP_ZOOM_ATTRIBUTION_V1 project={project} attempt={attempt} "
        f"sample={sample} category={category} completeness=partial\n"
        for project, attempt, sample, *_ in tasks
        for category in ("map", "rendering")
    ]
    parsed = evidence._live_playwright_map_zoom_attributions(
        "".join(rows + rows), tasks
    )
    assert len(parsed) == 64
    assert len(set(parsed)) == 64
