from __future__ import annotations

import importlib.util
import json
import sys
from datetime import date, timedelta
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def _load_script(name: str):
    path = ROOT / "scripts" / "quality" / f"{name}.py"
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_certification_is_content_addressed_and_hmac_signed(tmp_path: Path) -> None:
    certification = _load_script("generate_certification")
    contract = tmp_path / "contract.json"
    report = tmp_path / "coverage.json"
    contract.write_text('{"exclusions": [], "quarantines": []}\n', encoding="utf-8")
    report.write_text('{"covered": 10}\n', encoding="utf-8")

    record = certification.build_record(
        commit_sha="a" * 40,
        contract_path=contract,
        report_paths=[report],
        check_results={"quality": "success"},
        known_limitations=["browser promotion is tracked separately"],
        signing_key=b"test-key",
        generated_at="2026-07-22T00:00:00Z",
    )

    assert (
        record["record_sha256"]
        == certification.hashlib.sha256(
            certification._canonical(
                {
                    key: value
                    for key, value in record.items()
                    if key not in {"record_sha256", "hmac_sha256"}
                }
            )
        ).hexdigest()
    )
    assert len(record["hmac_sha256"]) == 64
    assert record["report_hashes"][report.as_posix()] == certification._sha256(report)


def test_dashboard_surfaces_missing_evidence_and_expiry(tmp_path: Path) -> None:
    dashboard = _load_script("generate_dashboard")
    snapshot = {
        "generated_at": "2026-07-22T00:00:00Z",
        "commit_sha": "b" * 40,
        "components": {
            "python": {"metrics": {"lines": {"percent": 99.0}}},
            "frontend": {"metrics": {"lines": {"percent": None}}},
            "go-gateway": {"metrics": {"statements": {"percent": 99.0}}},
            "go-ws-hub": {"metrics": {"statements": {"percent": None}}},
            "go-file-processor": {"metrics": {"statements": {"percent": 98.0}}},
            "go-shared": {"metrics": {"statements": {"percent": 100.0}}},
        },
    }
    output = dashboard.render_dashboard(
        [(Path("artifacts/quality/history/one.json"), snapshot)],
        {
            "policy": {"patch_coverage": 100, "viable_mutant_score": 100},
            "exclusions": [
                {"id": "ex-1", "owner": "@egorribun", "expires_on": "2026-07-21"}
            ],
            "quarantines": [],
        },
        today=dashboard.date(2026, 7, 22),
    )

    assert "99.00%" in output
    assert "—" in output
    assert "expired" in output
    assert "never interpreted as a passing score" in output


def test_dashboard_distinguishes_configured_mutation_value_from_release_gate() -> None:
    dashboard = _load_script("generate_dashboard")
    output = dashboard.render_dashboard(
        [],
        {
            "policy": {"patch_coverage": 100, "viable_mutant_score": 100},
            "exclusions": [],
            "quarantines": [],
        },
        today=date(2026, 10, 10),
    )

    assert "Configured current patch-coverage floor: **100%**" in output
    assert "Tier 0 keeps 100% coverage" in output
    assert "floors for measured component totals and for changed lines stay" in output
    assert "no 90% floor or separate ratchet is planned" in output
    assert "Configured viable-mutation score value: **100%**" in output
    assert "nightly/manual lanes" in output
    assert "mutation jobs from the MVP release gate" in output
    assert "Q2 regression check" in output
    assert "Mutation Score Record workflow supplies the records only" in output
    assert "planned, not implemented" not in output
    assert "## Mutation score trend" in output
    assert "no mutation records" in output
    assert "never a baseline" in output
    assert "No certified quality snapshot is currently published" in output
    assert "MVP master plan" in output and "O1–O8" in output
    assert "A release certification record requires" in output
    assert "Trusted Codecov Upload" in output
    assert "mutation jobs are not among them" in output
    assert "mutation gates" not in output
    assert "CI_CAPACITY_AUDIT_2026-09-08.md" not in output
    assert "AUDIT_BE_DEFAULTS_CDC_2026-09-08.md" not in output


def test_certification_cli_hashes_every_file_in_report_directory(
    tmp_path: Path, monkeypatch
) -> None:
    certification = _load_script("generate_certification")
    contract = tmp_path / "contract.json"
    checks = tmp_path / "checks.json"
    check_policy = tmp_path / "release-required-checks.json"
    reports = tmp_path / "reports"
    reports.mkdir()
    report = reports / "mutation.json"
    output = tmp_path / "certification.json"
    contract.write_text('{"exclusions": [], "quarantines": []}\n', encoding="utf-8")
    commit_sha = "c" * 40
    checks.write_text(
        json.dumps(
            {
                "commit_sha": commit_sha,
                "check_runs": [
                    {
                        "id": 1,
                        "name": "CI Success",
                        "head_sha": commit_sha,
                        "status": "completed",
                        "conclusion": "success",
                        "details_url": "https://example.test/check-runs/1",
                        "app": {"slug": "github-actions"},
                        "workflow_run": {
                            "id": 1001,
                            "path": ".github/workflows/ci.yml",
                            "event": "push",
                            "head_branch": "main",
                            "head_sha": commit_sha,
                            "status": "completed",
                            "conclusion": "success",
                            "run_attempt": 1,
                            "repository": "egorribun/university_ecosystem",
                            "job_id": 2001,
                        },
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    check_policy.write_text(
        json.dumps(
            {
                "schema_version": 2,
                "events": {
                    "push_main": {
                        "github_event": "push",
                        "github_ref": "refs/heads/main",
                        "github_repository": "egorribun/university_ecosystem",
                        "required_checks": [
                            {
                                "name": "CI Success",
                                "workflow_path": ".github/workflows/ci.yml",
                                "category": "aggregate",
                                "allowed_conclusions": ["success"],
                                "rationale": "Test release aggregate.",
                            }
                        ],
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    report.write_text('{"score": 1.0}\n', encoding="utf-8")

    monkeypatch.setattr(
        sys,
        "argv",
        [
            "generate_certification.py",
            "--commit-sha",
            commit_sha,
            "--contract",
            str(contract),
            "--checks",
            str(checks),
            "--check-policy",
            str(check_policy),
            "--check-event",
            "push_main",
            "--report-dir",
            str(reports),
            "--output",
            str(output),
        ],
    )
    monkeypatch.delenv("QUALITY_CERTIFICATION_KEY", raising=False)

    assert certification.main() == 0
    record = json.loads(output.read_text(encoding="utf-8"))
    assert report.as_posix() in record["report_hashes"]
    assert record["check_event"] == "push_main"
    assert record["check_policy_sha256"] == certification._sha256(check_policy)


def test_stabilization_window_requires_every_calendar_day() -> None:
    stabilization = _load_script("check_stabilization_window")
    as_of = date(2026, 8, 8)
    runs = [
        {
            "conclusion": "success",
            "head_branch": "main",
            "completed_at": f"{as_of - timedelta(days=offset):%Y-%m-%d}T01:30:00Z",
        }
        for offset in range(30)
    ]

    result = stabilization.evaluate_window(runs, days=30, as_of=as_of, branch="main")

    assert result["eligible"] is True
    assert result["missing_dates"] == []


def test_stabilization_window_rejects_failed_or_stale_runs() -> None:
    stabilization = _load_script("check_stabilization_window")
    as_of = date(2026, 8, 8)
    runs = [
        {
            "conclusion": "success",
            "head_branch": "main",
            "completed_at": f"{as_of - timedelta(days=offset):%Y-%m-%d}T01:30:00Z",
        }
        for offset in range(1, 30)
    ]
    runs.append(
        {
            "conclusion": "failure",
            "head_branch": "main",
            "completed_at": f"{as_of:%Y-%m-%d}T01:30:00Z",
        }
    )

    result = stabilization.evaluate_window(runs, days=30, as_of=as_of, branch="main")

    assert result["eligible"] is False
    assert result["missing_dates"] == [as_of.isoformat()]
    assert "latest successful run" in result["reason"]


def _mutation_record(
    run_id: str,
    killed: int,
    survived: int,
    *,
    generated_at: str,
    tool: str = "stryker",
    reasons: list[str] | None = None,
    tier0_killed: int = 0,
) -> dict:
    from scripts.quality import mutation_regression as mr

    def counts(k: int, s: int) -> dict[str, int]:
        value = dict.fromkeys(mr.COUNT_FIELDS, 0)
        value["killed"], value["survived"] = k, s
        return value

    files = {}
    if not reasons:
        files["src/a.ts"] = {
            "component": "frontend",
            "tier0": False,
            "counts": counts(killed, survived),
            "universe_sha256": "a" * 64,
        }
        if tier0_killed:
            files["src/auth.ts"] = {
                "component": "frontend",
                "tier0": True,
                "counts": counts(tier0_killed, 0),
                "universe_sha256": "b" * 64,
            }
    return mr._finish_record(
        tool=tool,
        generated_at=generated_at,
        run={
            "workflow_run_id": run_id,
            "run_attempt": 1,
            "source_sha": None if tool == "mutmut" else "c" * 40,
            "shard_count": 1,
            "shards_present": [0],
        },
        reasons=reasons or [],
        files=files,
    )


def test_dashboard_publishes_mutation_scores_with_deltas_and_incomplete_runs() -> None:
    dashboard = _load_script("generate_dashboard")
    records = [
        (
            Path("mutation-history/c.json"),
            _mutation_record(
                "300",
                0,
                0,
                generated_at="2026-12-03T01:00:00Z",
                reasons=["1/64 shards are present | missing shard-027"],
            ),
        ),
        (
            Path("mutation-history/b.json"),
            _mutation_record(
                "200", 98, 2, generated_at="2026-12-02T01:00:00Z", tier0_killed=7
            ),
        ),
        (
            Path("mutation-history/a.json"),
            _mutation_record("100", 90, 10, generated_at="2026-12-01T01:00:00Z"),
        ),
        (
            Path("mutation-history/m.json"),
            _mutation_record(
                "150", 5, 5, generated_at="2026-12-01T12:00:00Z", tool="mutmut"
            ),
        ),
    ]

    output = dashboard.render_dashboard(
        [],
        {"policy": {}, "exclusions": [], "quarantines": []},
        today=date(2026, 12, 4),
        mutation_records=records,
    )

    rows = [line for line in output.splitlines() if line.startswith("| `2026-12-0")]
    assert [row.split("|")[1].strip() for row in rows] == [
        "`2026-12-01T01:00:00Z`",
        "`2026-12-01T12:00:00Z`",
        "`2026-12-02T01:00:00Z`",
        "`2026-12-03T01:00:00Z`",
    ]
    assert (
        "| stryker | 100/1 | `cccccccccccc` | complete | 90.00% | — | frontend 90.00% | — |"
        in rows[0]
    )
    assert "| mutmut | 150/1 | `unknown` | complete | 50.00% |" in rows[1]
    assert "| 98.13% | 100.00% | frontend 98.13% | +8.13 pp |" in rows[2]
    assert "**incomplete**: 1/64 shards are present \\| missing shard-027" in rows[3]
    assert "| — | — | — | — |" in rows[3]
    assert "no mutation records" not in output


def test_dashboard_cli_reads_verified_mutation_records(tmp_path, monkeypatch) -> None:
    dashboard = _load_script("generate_dashboard")
    history = tmp_path / "docs" / "testing" / "mutation-history"
    history.mkdir(parents=True)
    for index, (killed, survived) in enumerate([(90, 10), (95, 5), (96, 4)]):
        record = _mutation_record(
            str(100 + index),
            killed,
            survived,
            generated_at=f"2026-12-0{index + 1}T01:00:00Z",
        )
        (history / f"{index}.json").write_text(json.dumps(record), encoding="utf-8")
    contract = tmp_path / "contract.json"
    contract.write_text('{"policy": {}}\n', encoding="utf-8")
    output = tmp_path / "docs" / "testing" / "dashboard.md"
    arguments = [
        "generate_dashboard.py",
        "--history-dir",
        str(tmp_path / "absent"),
        "--contract",
        str(contract),
        "--output",
        str(output),
        "--mutation-history-dir",
        str(history),
        "--limit",
        "2",
    ]
    monkeypatch.setattr(sys, "argv", arguments)

    assert dashboard.main() == 0

    text = output.read_text(encoding="utf-8")
    assert "(mutation-history/1.json)" in text
    assert "(mutation-history/2.json)" in text
    assert "(mutation-history/0.json)" not in text
    assert "+1.00 pp" in text
    assert str(tmp_path).replace("\\", "/") not in text

    (history / "2.json").write_text("[]", encoding="utf-8")
    with pytest.raises(ValueError, match="JSON object"):
        dashboard.main()
