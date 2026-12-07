from __future__ import annotations

import datetime as dt
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
import yaml

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
VALIDATOR = REPOSITORY_ROOT / "scripts" / "check_dependency_audit_report.py"
_MISSING = object()
_CVSS_MISSING = object()


def _pip_vulnerability(
    *,
    identifier: str = "PYSEC-2099-1",
    aliases: list[str] | None = None,
    fix_versions: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "id": identifier,
        "aliases": aliases if aliases is not None else ["CVE-2099-0001"],
        "fix_versions": fix_versions if fix_versions is not None else [],
    }


def _pip_dependency(
    *,
    name: str = "demo-package",
    vulnerabilities: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "name": name,
        "version": "1.0.0",
        "vulns": vulnerabilities if vulnerabilities is not None else [],
    }


def _pip_report(dependencies: list[dict[str, Any]]) -> dict[str, Any]:
    return {"dependencies": dependencies, "fixes": []}


def _allowlist_entry(*, identifier: str = "PYSEC-2099-1") -> dict[str, str]:
    return {
        "id": identifier,
        "package": "demo-package",
        "owner": "security@example.test",
        "reason": "Accepted temporarily while the dependency update is reviewed.",
        "expires": "2099-12-31",
    }


def _allowlist(*entries: dict[str, str]) -> dict[str, Any]:
    return {"pip": {"advisories": list(entries)}}


def _cargo_finding(
    *,
    cvss: object = _CVSS_MISSING,
    identifier: str = "RUSTSEC-2099-0001",
    package: str = "demo-crate",
    version: str = "1.0.0",
) -> dict[str, Any]:
    advisory: dict[str, Any] = {"id": identifier}
    if cvss is not _CVSS_MISSING:
        advisory["cvss"] = cvss
    return {
        "advisory": advisory,
        "package": {"name": package, "version": version},
    }


_CARGO_LOCKFILE = "native/demo/Cargo.lock"


def _cargo_allowance(
    *,
    identifier: str = "RUSTSEC-2099-0001",
    lockfile: str = _CARGO_LOCKFILE,
) -> dict[str, str]:
    return {
        "id": identifier,
        "package": "demo-crate",
        "version": "1.0.0",
        "lockfile": lockfile,
        "owner": "security@example.test",
        "reason": "Accepted temporarily while the dependency update is reviewed.",
        "expires": "2099-12-31",
    }


def _cargo_allowlist(*entries: dict[str, Any]) -> dict[str, Any]:
    return {"pip": {"advisories": []}, "cargo": {"advisories": list(entries)}}


def _cargo_report(
    findings: list[dict[str, Any]],
    *,
    found: bool | None = None,
    count: int | None = None,
) -> dict[str, Any]:
    return {
        "database": {"advisory-count": 1},
        "lockfile": {"dependency-count": 1},
        "settings": {"severity": "high", "ignore": []},
        "vulnerabilities": {
            "found": bool(findings) if found is None else found,
            "count": len(findings) if count is None else count,
            "list": findings,
        },
        "warnings": {},
    }


def _run_validator(
    tmp_path: Path,
    mode: str,
    *,
    payload: object = _MISSING,
    scanner_status: int = 0,
    allowlist: dict[str, Any] | None = None,
    report_only: bool = False,
    block_yaml_import: bool = False,
    lockfile: str | None = None,
    allowlist_path: Path | None = None,
) -> subprocess.CompletedProcess[str]:
    report_path = tmp_path / f"{mode}-audit.json"
    if payload is not _MISSING:
        content = payload if isinstance(payload, str) else json.dumps(payload)
        report_path.write_text(content, encoding="utf-8")

    command = [
        sys.executable,
        str(VALIDATOR),
        mode,
        "--report",
        str(report_path),
        "--scanner-status",
        str(scanner_status),
    ]
    if allowlist_path is None and (mode == "pip" or allowlist is not None):
        allowlist_path = tmp_path / "audit-allowlist.yaml"
        allowlist_path.write_text(
            yaml.safe_dump(allowlist if allowlist is not None else _allowlist()),
            encoding="utf-8",
        )
    if allowlist_path is not None:
        command.extend(["--allowlist", str(allowlist_path)])
    if lockfile is not None:
        command.extend(["--lockfile", lockfile])
    if report_only:
        command.append("--report-only")

    environment = None
    if block_yaml_import:
        blocked_imports = tmp_path / "blocked-imports"
        blocked_imports.mkdir()
        (blocked_imports / "yaml.py").write_text(
            'raise ModuleNotFoundError("yaml intentionally unavailable")\n',
            encoding="utf-8",
        )
        environment = os.environ.copy()
        existing_pythonpath = environment.get("PYTHONPATH")
        environment["PYTHONPATH"] = os.pathsep.join(
            path
            for path in (str(blocked_imports), existing_pythonpath)
            if path is not None
        )

    return subprocess.run(  # noqa: S603
        command,
        cwd=REPOSITORY_ROOT,
        capture_output=True,
        text=True,
        check=False,
        env=environment,
    )


@pytest.mark.parametrize("mode", ["pip", "cargo"])
@pytest.mark.parametrize(
    "payload",
    [_MISSING, "", " \n\t", "{", [], {}, {"dependencies": [], "fixes": []}],
)
def test_common_invalid_reports_fail_closed(
    tmp_path: Path, mode: str, payload: object
) -> None:
    result = _run_validator(tmp_path, mode, payload=payload)
    assert result.returncode != 0


@pytest.mark.parametrize("mode", ["pip", "cargo"])
@pytest.mark.parametrize("scanner_status", [2, 127])
def test_operational_scanner_failures_are_rejected(
    tmp_path: Path, mode: str, scanner_status: int
) -> None:
    payload = _pip_report([_pip_dependency()]) if mode == "pip" else _cargo_report([])
    result = _run_validator(
        tmp_path,
        mode,
        payload=payload,
        scanner_status=scanner_status,
        report_only=mode == "cargo",
    )
    assert result.returncode != 0


def test_pip_clean_inventory_matches_zero_status(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report([_pip_dependency()]),
        scanner_status=0,
    )
    assert result.returncode == 0, result.stderr


def test_cargo_mode_does_not_require_pyyaml(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([]),
        scanner_status=0,
        block_yaml_import=True,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("fix_versions", [[], ["2.0.0"]])
def test_pip_blocks_unapproved_advisories_regardless_of_fix_availability(
    tmp_path: Path, fix_versions: list[str]
) -> None:
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report(
            [
                _pip_dependency(
                    vulnerabilities=[_pip_vulnerability(fix_versions=fix_versions)]
                )
            ]
        ),
        scanner_status=1,
    )
    assert result.returncode != 0


@pytest.mark.parametrize("allowed_id", ["PYSEC-2099-1", "CVE-2099-0001"])
def test_pip_allowlist_matches_primary_and_alias_ids(
    tmp_path: Path, allowed_id: str
) -> None:
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report([_pip_dependency(vulnerabilities=[_pip_vulnerability()])]),
        scanner_status=1,
        allowlist=_allowlist(_allowlist_entry(identifier=allowed_id)),
    )
    assert result.returncode == 0, result.stderr


def test_pip_allowlist_requires_matching_package(tmp_path: Path) -> None:
    entry = _allowlist_entry()
    entry["package"] = "different-package"
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report([_pip_dependency(vulnerabilities=[_pip_vulnerability()])]),
        scanner_status=1,
        allowlist=_allowlist(entry),
    )
    assert result.returncode != 0


def test_pip_allowlist_rejects_dormant_entries(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report([_pip_dependency()]),
        scanner_status=0,
        allowlist=_allowlist(_allowlist_entry()),
    )
    assert result.returncode != 0
    assert "dormant Python advisory allowances" in result.stderr


@pytest.mark.parametrize("field", ["id", "package", "owner", "reason", "expires"])
@pytest.mark.parametrize("missing", [True, False])
def test_pip_allowlist_fields_are_mandatory_and_nonempty(
    tmp_path: Path, field: str, missing: bool
) -> None:
    entry = _allowlist_entry()
    if missing:
        entry.pop(field)
    else:
        entry[field] = "   "
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report([_pip_dependency()]),
        allowlist=_allowlist(entry),
    )
    assert result.returncode != 0


def test_pip_allowlist_rejects_expired_entries(tmp_path: Path) -> None:
    entry = _allowlist_entry()
    entry["expires"] = "2000-01-01"
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report([_pip_dependency()]),
        allowlist=_allowlist(entry),
    )
    assert result.returncode != 0


@pytest.mark.parametrize(
    ("scanner_status", "dependencies"),
    [
        (0, [_pip_dependency(vulnerabilities=[_pip_vulnerability()])]),
        (1, [_pip_dependency()]),
    ],
)
def test_pip_rejects_exit_report_status_mismatches(
    tmp_path: Path,
    scanner_status: int,
    dependencies: list[dict[str, Any]],
) -> None:
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report(dependencies),
        scanner_status=scanner_status,
    )
    assert result.returncode != 0


@pytest.mark.parametrize(
    "dependency",
    [
        {"name": "skipped", "skip_reason": "Dependency could not be audited"},
        {"name": "", "version": "1.0", "vulns": []},
        {"name": "demo-package", "vulns": []},
        {"name": "demo-package", "version": "1.0", "vulns": {}},
        {
            "name": "demo-package",
            "version": "1.0",
            "vulns": [{"aliases": [], "fix_versions": []}],
        },
        {
            "name": "demo-package",
            "version": "1.0",
            "vulns": [{"id": "PYSEC-1", "aliases": "CVE-1", "fix_versions": []}],
        },
        {
            "name": "demo-package",
            "version": "1.0",
            "vulns": [{"id": "PYSEC-1", "aliases": [], "fix_versions": "2.0"}],
        },
    ],
)
def test_pip_rejects_skipped_and_malformed_dependency_records(
    tmp_path: Path, dependency: dict[str, Any]
) -> None:
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report([dependency]),
        scanner_status=0,
    )
    assert result.returncode != 0


CVSS_V3 = "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"
CVSS_V4 = "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N"


def test_cargo_consistent_clean_report_matches_zero_status(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([]),
        scanner_status=0,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    "section", ["database", "lockfile", "settings", "vulnerabilities", "warnings"]
)
def test_cargo_requires_exact_root_sections(tmp_path: Path, section: str) -> None:
    payload = _cargo_report([])
    payload.pop(section)
    result = _run_validator(tmp_path, "cargo", payload=payload, scanner_status=0)
    assert result.returncode != 0

    payload = _cargo_report([])
    payload["unexpected"] = {}
    result = _run_validator(tmp_path, "cargo", payload=payload, scanner_status=0)
    assert result.returncode != 0


@pytest.mark.parametrize(
    "value",
    [
        None,
        {},
        {"advisory-count": 0},
        {"advisory-count": True},
        {"advisory-count": "1"},
    ],
)
def test_cargo_requires_positive_database_advisory_count(
    tmp_path: Path, value: object
) -> None:
    payload = _cargo_report([])
    payload["database"] = value
    result = _run_validator(tmp_path, "cargo", payload=payload, scanner_status=0)
    assert result.returncode != 0


@pytest.mark.parametrize(
    "value",
    [
        None,
        {},
        {"dependency-count": 0},
        {"dependency-count": True},
        {"dependency-count": "1"},
    ],
)
def test_cargo_requires_positive_lockfile_dependency_count(
    tmp_path: Path, value: object
) -> None:
    payload = _cargo_report([])
    payload["lockfile"] = value
    result = _run_validator(tmp_path, "cargo", payload=payload, scanner_status=0)
    assert result.returncode != 0


@pytest.mark.parametrize(
    "value",
    [
        None,
        {},
        {"severity": "medium", "ignore": []},
        {"severity": "high", "ignore": ["RUSTSEC-2099-0001"]},
    ],
)
def test_cargo_requires_effective_high_severity_and_empty_ignore_policy(
    tmp_path: Path, value: object
) -> None:
    payload = _cargo_report([])
    payload["settings"] = value
    result = _run_validator(tmp_path, "cargo", payload=payload, scanner_status=0)
    assert result.returncode != 0


@pytest.mark.parametrize("value", [None, [], "warnings"])
def test_cargo_requires_warnings_object(tmp_path: Path, value: object) -> None:
    payload = _cargo_report([])
    payload["warnings"] = value
    result = _run_validator(tmp_path, "cargo", payload=payload, scanner_status=0)
    assert result.returncode != 0


@pytest.mark.parametrize("cvss", [_CVSS_MISSING, None, CVSS_V3, CVSS_V4])
def test_cargo_report_only_accepts_valid_v3_v4_and_unknown_findings(
    tmp_path: Path, cvss: object
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding(cvss=cvss)]),
        scanner_status=1,
        report_only=True,
    )
    assert result.returncode == 0, result.stderr


def test_cargo_policy_gate_blocks_valid_findings(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding(cvss=CVSS_V3)]),
        scanner_status=1,
    )
    assert result.returncode != 0


@pytest.mark.parametrize(
    "cvss",
    [7.5, "7.5", "CVSS:2.0/AV:N/AC:L/Au:N/C:C/I:C/A:C", "CVSS:3.1/AV:N"],
)
def test_cargo_rejects_numeric_and_malformed_cvss(tmp_path: Path, cvss: object) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding(cvss=cvss)]),
        scanner_status=1,
        report_only=True,
    )
    assert result.returncode != 0


@pytest.mark.parametrize(
    ("found", "count", "findings"),
    [
        (False, 1, [_cargo_finding()]),
        (True, 0, [_cargo_finding()]),
        (True, 1, []),
    ],
)
def test_cargo_rejects_count_found_list_mismatches(
    tmp_path: Path,
    found: bool,
    count: int,
    findings: list[dict[str, Any]],
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report(findings, found=found, count=count),
        scanner_status=1,
        report_only=True,
    )
    assert result.returncode != 0


@pytest.mark.parametrize(
    ("scanner_status", "findings"),
    [(0, [_cargo_finding()]), (1, [])],
)
def test_cargo_rejects_exit_report_status_mismatches(
    tmp_path: Path,
    scanner_status: int,
    findings: list[dict[str, Any]],
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report(findings),
        scanner_status=scanner_status,
        report_only=True,
    )
    assert result.returncode != 0


def test_cargo_allowlist_accepts_only_exact_lockfile_scoped_findings(
    tmp_path: Path,
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report(
            [
                _cargo_finding(cvss=CVSS_V3),
                _cargo_finding(identifier="RUSTSEC-2099-0002"),
            ]
        ),
        scanner_status=1,
        allowlist=_cargo_allowlist(
            _cargo_allowance(),
            _cargo_allowance(identifier="RUSTSEC-2099-0002"),
        ),
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode == 0, result.stderr
    assert (
        "Accepted exact cargo advisory allowance RUSTSEC-2099-0001 for demo-crate "
        f"1.0.0 in {_CARGO_LOCKFILE}."
    ) in result.stdout
    assert "cargo-audit report contains no blocking findings." in result.stdout


@pytest.mark.parametrize(
    "finding",
    [
        _cargo_finding(identifier="RUSTSEC-2099-0009"),
        _cargo_finding(package="other-crate"),
        _cargo_finding(version="1.0.1"),
    ],
    ids=["wrong-id", "wrong-package", "wrong-version"],
)
def test_cargo_allowlist_blocks_findings_without_an_exact_match(
    tmp_path: Path, finding: dict[str, Any]
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([finding]),
        scanner_status=1,
        allowlist=_cargo_allowlist(_cargo_allowance()),
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert "Rust high/critical/unknown vulnerability findings" in result.stderr


def test_cargo_allowlist_blocks_a_finding_in_another_lockfile(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding()]),
        scanner_status=1,
        allowlist=_cargo_allowlist(_cargo_allowance()),
        lockfile="native/other/Cargo.lock",
    )
    assert result.returncode != 0
    assert (
        "Rust high/critical/unknown vulnerability findings: RUSTSEC-2099-0001"
    ) in result.stderr


def test_cargo_allowlist_blocks_partially_approved_reports(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report(
            [_cargo_finding(), _cargo_finding(identifier="RUSTSEC-2099-0002")]
        ),
        scanner_status=1,
        allowlist=_cargo_allowlist(_cargo_allowance()),
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert (
        "Rust high/critical/unknown vulnerability findings: RUSTSEC-2099-0002"
    ) in result.stderr


def test_cargo_allowlist_rejects_dormant_entries_for_the_audited_lockfile(
    tmp_path: Path,
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([]),
        scanner_status=0,
        allowlist=_cargo_allowlist(_cargo_allowance()),
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert (
        f"dormant Rust advisory allowances for {_CARGO_LOCKFILE}: "
        "RUSTSEC-2099-0001:demo-crate@1.0.0"
    ) in result.stderr


def test_cargo_allowlist_entries_for_other_lockfiles_are_not_dormant(
    tmp_path: Path,
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([]),
        scanner_status=0,
        allowlist=_cargo_allowlist(_cargo_allowance()),
        lockfile="native/other/Cargo.lock",
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("expires", ["2000-01-01", dt.date(2000, 1, 1)])
@pytest.mark.parametrize("lockfile", [_CARGO_LOCKFILE, "native/other/Cargo.lock"])
def test_cargo_allowlist_rejects_expired_entries_for_every_lockfile(
    tmp_path: Path, expires: object, lockfile: str
) -> None:
    entry: dict[str, Any] = _cargo_allowance()
    entry["expires"] = expires
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding()]),
        scanner_status=1,
        allowlist=_cargo_allowlist(entry),
        lockfile=lockfile,
    )
    assert result.returncode != 0
    assert "expired on 2000-01-01 and is invalid" in result.stderr


@pytest.mark.parametrize(
    "expires", ["2099/12/31", "", dt.datetime(2099, 12, 31, tzinfo=dt.UTC)]
)
def test_cargo_allowlist_requires_an_iso_expiry_date(
    tmp_path: Path, expires: object
) -> None:
    entry: dict[str, Any] = _cargo_allowance()
    entry["expires"] = expires
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding()]),
        scanner_status=1,
        allowlist=_cargo_allowlist(entry),
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0


@pytest.mark.parametrize(
    "field", ["id", "package", "version", "lockfile", "owner", "reason", "expires"]
)
@pytest.mark.parametrize("missing", [True, False])
def test_cargo_allowlist_fields_are_mandatory_and_nonempty(
    tmp_path: Path, field: str, missing: bool
) -> None:
    entry = _cargo_allowance()
    if missing:
        entry.pop(field)
    else:
        entry[field] = "   "
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding()]),
        scanner_status=1,
        allowlist=_cargo_allowlist(entry),
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0


@pytest.mark.parametrize("field", ["id", "package", "version", "lockfile"])
def test_cargo_allowlist_match_fields_must_be_exact_strings(
    tmp_path: Path, field: str
) -> None:
    entry = _cargo_allowance()
    entry[field] = f" {entry[field]} "
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding()]),
        scanner_status=1,
        allowlist=_cargo_allowlist(entry),
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert "must not contain surrounding whitespace" in result.stderr


def test_cargo_allowlist_rejects_unexpected_fields(tmp_path: Path) -> None:
    entry = _cargo_allowance()
    entry["scope"] = "all"
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding()]),
        scanner_status=1,
        allowlist=_cargo_allowlist(entry),
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert "fields do not match schema" in result.stderr


def test_cargo_allowlist_rejects_duplicate_entries(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding()]),
        scanner_status=1,
        allowlist=_cargo_allowlist(_cargo_allowance(), _cargo_allowance()),
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert "duplicates an earlier cargo allowance" in result.stderr


@pytest.mark.parametrize(
    "allowlist",
    [
        {"pip": {"advisories": []}},
        {"cargo": None},
        {"cargo": {"advisories": None}},
        {"cargo": {"advisories": ["RUSTSEC-2099-0001"]}},
    ],
)
def test_cargo_allowlist_requires_a_cargo_advisory_list(
    tmp_path: Path, allowlist: dict[str, Any]
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([]),
        scanner_status=0,
        allowlist=allowlist,
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0


def test_cargo_allowlist_is_missing_fails_closed(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([]),
        scanner_status=0,
        allowlist_path=tmp_path / "missing-allowlist.yaml",
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert "audit allowlist is missing" in result.stderr


def test_cargo_allowlist_requires_pyyaml(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([]),
        scanner_status=0,
        allowlist=_cargo_allowlist(),
        lockfile=_CARGO_LOCKFILE,
        block_yaml_import=True,
    )
    assert result.returncode != 0
    assert "cargo allowlist validation requires the PyYAML package" in result.stderr


@pytest.mark.parametrize(
    ("with_allowlist", "lockfile"),
    [(True, None), (False, _CARGO_LOCKFILE), (True, "")],
)
def test_cargo_allowlist_and_lockfile_are_required_together(
    tmp_path: Path, with_allowlist: bool, lockfile: str | None
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([]),
        scanner_status=0,
        allowlist=_cargo_allowlist() if with_allowlist else None,
        lockfile=lockfile,
    )
    assert result.returncode != 0


@pytest.mark.parametrize("lockfile", [None, _CARGO_LOCKFILE])
def test_cargo_report_only_rejects_allowlist_policy(
    tmp_path: Path, lockfile: str | None
) -> None:
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding()]),
        scanner_status=1,
        allowlist=_cargo_allowlist(_cargo_allowance()),
        lockfile=lockfile,
        report_only=True,
    )
    assert result.returncode != 0


def test_pip_mode_rejects_lockfile(tmp_path: Path) -> None:
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report([_pip_dependency()]),
        scanner_status=0,
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert "--lockfile is supported only in cargo mode" in result.stderr


def test_cargo_allowlist_keeps_empty_ignore_and_exit_status_policy(
    tmp_path: Path,
) -> None:
    allowlist = _cargo_allowlist(_cargo_allowance())
    payload = _cargo_report([_cargo_finding()])
    payload["settings"] = {"severity": "high", "ignore": ["RUSTSEC-2099-0001"]}
    result = _run_validator(
        tmp_path,
        "cargo",
        payload=payload,
        scanner_status=1,
        allowlist=allowlist,
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert "settings.ignore must be empty" in result.stderr

    result = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([_cargo_finding()]),
        scanner_status=0,
        allowlist=allowlist,
        lockfile=_CARGO_LOCKFILE,
    )
    assert result.returncode != 0
    assert "exited 0 but its report contains findings" in result.stderr


def test_pip_allowlist_rejects_timestamp_expiry(tmp_path: Path) -> None:
    entry: dict[str, Any] = _allowlist_entry()
    entry["expires"] = dt.datetime(2099, 12, 31, tzinfo=dt.UTC)
    result = _run_validator(
        tmp_path,
        "pip",
        payload=_pip_report([_pip_dependency()]),
        allowlist=_allowlist(entry),
    )
    assert result.returncode != 0
    assert "expires must use YYYY-MM-DD" in result.stderr


# Owner decision 2026-12-07 (ADR-047): native/rust_ext keeps serde_json 1.0.151
# behind the criterion bench harness; only these two exact entries exist.
_REPOSITORY_ALLOWLIST = REPOSITORY_ROOT / "security" / "audit-allowlist.yaml"
_NATIVE_LOCKFILE = "native/rust_ext/Cargo.lock"
_SERDE_JSON_ADVISORIES = ("RUSTSEC-2026-0649", "RUSTSEC-2026-0650")


def _serde_json_report() -> dict[str, Any]:
    return _cargo_report(
        [
            _cargo_finding(
                identifier=identifier, package="serde_json", version="1.0.151"
            )
            for identifier in _SERDE_JSON_ADVISORIES
        ]
    )


def test_repository_cargo_allowlist_is_exactly_the_native_serde_json_exception() -> (
    None
):
    policy = yaml.safe_load(_REPOSITORY_ALLOWLIST.read_text(encoding="utf-8"))
    entries = policy["cargo"]["advisories"]
    assert set(policy["cargo"]) == {"advisories"}
    assert [
        {key: value for key, value in entry.items() if key != "reason"}
        for entry in entries
    ] == [
        {
            "id": identifier,
            "package": "serde_json",
            "version": "1.0.151",
            "lockfile": _NATIVE_LOCKFILE,
            "owner": "egorribun",
            "expires": dt.date(2027, 1, 10),
        }
        for identifier in _SERDE_JSON_ADVISORIES
    ]
    for entry in entries:
        reason = entry["reason"]
        assert "Owner decision 2026-12-07" in reason
        assert "criterion -> serde_json" in reason
        assert "not linked into the extension module" in reason
        assert "47822411977" in reason
        assert "47827798309" in reason
        assert "Remove by 2027-01-10" in reason
    assert policy["pip"] == {"advisories": []}

    workflow = yaml.safe_load(
        (REPOSITORY_ROOT / ".github" / "workflows" / "sbom.yml").read_text(
            encoding="utf-8"
        )
    )
    assert _NATIVE_LOCKFILE in workflow["env"]["RUST_AUDIT_LOCKFILES"].splitlines()


def test_repository_cargo_allowlist_approves_only_the_native_lockfile(
    tmp_path: Path,
) -> None:
    accepted = _run_validator(
        tmp_path,
        "cargo",
        payload=_serde_json_report(),
        scanner_status=1,
        allowlist_path=_REPOSITORY_ALLOWLIST,
        lockfile=_NATIVE_LOCKFILE,
    )
    assert accepted.returncode == 0, accepted.stderr

    for lockfile in (
        "frontend/rust-crypto/Cargo.lock",
        "frontend/wasm-sanitizer/Cargo.lock",
        "native/rust_ext/fuzz/Cargo.lock",
    ):
        blocked = _run_validator(
            tmp_path,
            "cargo",
            payload=_serde_json_report(),
            scanner_status=1,
            allowlist_path=_REPOSITORY_ALLOWLIST,
            lockfile=lockfile,
        )
        assert blocked.returncode != 0, lockfile
        clean = _run_validator(
            tmp_path,
            "cargo",
            payload=_cargo_report([]),
            scanner_status=0,
            allowlist_path=_REPOSITORY_ALLOWLIST,
            lockfile=lockfile,
        )
        assert clean.returncode == 0, (lockfile, clean.stderr)

    upgraded = _run_validator(
        tmp_path,
        "cargo",
        payload=_cargo_report([]),
        scanner_status=0,
        allowlist_path=_REPOSITORY_ALLOWLIST,
        lockfile=_NATIVE_LOCKFILE,
    )
    assert upgraded.returncode != 0
    assert "dormant Rust advisory allowances" in upgraded.stderr


def test_enforcing_rust_gates_pass_the_exact_lockfile_scoped_allowlist() -> None:
    # Both enforcing Rust gates validate every lockfile against the exact,
    # lockfile-scoped cargo allowlist; the report-only SBOM path takes no policy
    # and the validator still rejects any cargo-audit ignore list.
    workflow = yaml.safe_load(
        (REPOSITORY_ROOT / ".github" / "workflows" / "sbom.yml").read_text(
            encoding="utf-8"
        )
    )
    invocation = [
        "if python3 ../../scripts/check_dependency_audit_report.py cargo \\",
        '--report "/tmp/rust-audit-reports/$report_name" \\',
        '--scanner-status "$cargo_audit_status" \\',
        "--allowlist ../../security/audit-allowlist.yaml \\",
        '--lockfile "$lockfile"; then',
        'echo "Passed RustSec gate for $lockfile"',
    ]
    step_name = "Rust — high/critical/unknown vulnerability gate"
    for job in ("vuln-gate", "vuln-gate-pr"):
        steps = workflow["jobs"][job]["steps"]
        [step] = [step for step in steps if step.get("name") == step_name]
        assert step["working-directory"] == "native/rust_ext"
        lines = [line.strip() for line in step["run"].splitlines()]
        starts = [
            index
            for index, line in enumerate(lines)
            if "check_dependency_audit_report.py" in line
        ]
        assert len(starts) == 1, job
        start = starts[0]
        assert lines[start : start + len(invocation)] == invocation, job
        assert step["run"].count("--allowlist") == 1, job
        assert step["run"].count("--lockfile") == 1, job
        assert "--report-only" not in step["run"], job

    [report_step] = [
        step
        for step in workflow["jobs"]["sbom-rust"]["steps"]
        if step.get("name") == "Run cargo-audit report and validate output"
    ]
    assert "--report-only" in report_step["run"]
    assert "--allowlist" not in report_step["run"]
    assert "--lockfile" not in report_step["run"]
