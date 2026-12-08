"""Fail-closed gate for the ZAP DAST JSON report (AUD-381).

The pinned zaproxy/action-full-scan runs ``zap-full-scan.py -J report_json.json``
in the workspace. ZAP records each alert with a ``riskcode`` string: ``0``
informational, ``1`` low, ``2`` medium and ``3`` high. A missing, symlinked,
unreadable, oversized, unparsable or unexpectedly shaped report makes the scan
result unknown, so the gate fails.

Owner decision (2026-11-09): alerts of medium (riskcode 2) or high (riskcode 3)
fail the job, matching the Nuclei gate. Informational and low alerts are
reported only. The gate prints counts per risk and ZAP rule identifiers only;
it never prints URLs, parameters, evidence or any other report value.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, NoReturn

MAX_REPORT_BYTES = 128 * 1024 * 1024
MAX_POLICY_BYTES = 1024 * 1024
BLOCKING_RISKCODE = 2
RISK_NAMES = {3: "high", 2: "medium", 1: "low", 0: "informational"}
_RISKCODES = {"0": 0, "1": 1, "2": 2, "3": 3}
_PLUGIN_ID = re.compile(r"[0-9]{1,10}")
_RULE_ID = re.compile(r"[0-9]{1,10}(?:-[0-9]{1,4})?")
_ISO_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_APPROVED_OWNER = "egorribun"
_TSV_ACTIONS = frozenset({"IGNORE", "WARN", "FAIL"})
_TSV_SUPPRESSION_ACTIONS = frozenset({"IGNORE", "WARN"})
_DISPOSITION_ACTIONS = frozenset({"IGNORE", "WARN", "HOOK"})
_DISPOSITION_KEYS = frozenset(
    {"rule_id", "action", "owner", "approved", "expires", "reason"}
)

_INVALID = "Could not validate ZAP JSON report; the scan result is unknown."
_MISSING = "ZAP produced no JSON report; the scan result is unknown."
_NOT_REGULAR = "ZAP JSON report is not a regular file; the scan result is unknown."
_OVERSIZED = "ZAP JSON report exceeds the size bound; the scan result is unknown."
_UNREADABLE = "Could not read ZAP JSON report; the scan result is unknown."
_DISPOSITIONS_INVALID = (
    "Could not validate ZAP dispositions policy; the scan result is unknown."
)
_DISPOSITIONS_MISMATCH = (
    "ZAP rules.tsv and zap-dispositions.json do not match; the scan result is unknown."
)
_DISPOSITIONS_EXPIRED = (
    "One or more ZAP rule dispositions have expired; renew or remove them."
)


class ReportError(ValueError):
    """Raised when the ZAP JSON report is absent, unreadable or unrecognised."""


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ReportError(_INVALID)
        result[key] = value
    return result


def _reject_nonfinite_constant(value: str) -> NoReturn:
    raise ReportError(_INVALID)


def _risk_of(alert: dict[str, Any]) -> int:
    riskcode = alert.get("riskcode")
    if not isinstance(riskcode, str) or riskcode not in _RISKCODES:
        raise ReportError(_INVALID)
    return _RISKCODES[riskcode]


def _rule_id_of(alert: dict[str, Any]) -> str:
    plugin_id = alert.get("pluginid")
    if not isinstance(plugin_id, str) or _PLUGIN_ID.fullmatch(plugin_id) is None:
        raise ReportError(_INVALID)
    return plugin_id


def parse_alerts(text: str) -> list[tuple[int, str]]:
    """Return ``(riskcode, rule id)`` for every alert of a valid ZAP JSON report.

    A report without a ``site`` list is rejected, while a valid report whose site
    list is empty (or whose sites hold no alerts) yields no alerts.
    """

    try:
        document = json.loads(
            text,
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=_reject_nonfinite_constant,
        )
    except (json.JSONDecodeError, RecursionError) as error:
        raise ReportError(_INVALID) from error
    if not isinstance(document, dict):
        raise ReportError(_INVALID)
    sites = document.get("site")
    if not isinstance(sites, list):
        raise ReportError(_INVALID)

    alerts: list[tuple[int, str]] = []
    for site in sites:
        if not isinstance(site, dict):
            raise ReportError(_INVALID)
        site_alerts = site.get("alerts")
        if not isinstance(site_alerts, list):
            raise ReportError(_INVALID)
        for alert in site_alerts:
            if not isinstance(alert, dict):
                raise ReportError(_INVALID)
            alerts.append((_risk_of(alert), _rule_id_of(alert)))
    return alerts


def _read_regular_utf8(
    path: Path,
    *,
    max_bytes: int,
    missing: str,
    not_regular: str,
    unreadable: str,
    oversized: str,
    invalid: str,
) -> str:
    if path.is_symlink():
        raise ReportError(not_regular)
    if not path.exists():
        raise ReportError(missing)
    if not path.is_file():
        raise ReportError(not_regular)
    try:
        with path.open("rb") as handle:
            payload = handle.read(max_bytes + 1)
    except OSError as error:
        raise ReportError(unreadable) from error
    if len(payload) > max_bytes:
        raise ReportError(oversized)
    try:
        return payload.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ReportError(invalid) from error


def _parse_rules_tsv(text: str) -> dict[str, str]:
    seen: set[str] = set()
    suppressions: dict[str, str] = {}
    for raw_line in text.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        parts = raw_line.split("\t")
        if len(parts) < 2:
            raise ReportError(_DISPOSITIONS_INVALID)
        rule_id, action = parts[0].strip(), parts[1].strip()
        if (
            _RULE_ID.fullmatch(rule_id) is None
            or action not in _TSV_ACTIONS
            or rule_id in seen
        ):
            raise ReportError(_DISPOSITIONS_INVALID)
        seen.add(rule_id)
        if action in _TSV_SUPPRESSION_ACTIONS:
            suppressions[rule_id] = action
    return suppressions


def _parse_iso_date(value: Any) -> date:
    if not isinstance(value, str) or _ISO_DATE.fullmatch(value) is None:
        raise ReportError(_DISPOSITIONS_INVALID)
    try:
        return date.fromisoformat(value)
    except ValueError as error:
        raise ReportError(_DISPOSITIONS_INVALID) from error


def validate_zap_dispositions(
    rules_path: Path,
    dispositions_path: Path,
    *,
    today: date | None = None,
) -> None:
    """Fail closed unless every ZAP rules.tsv suppression is owned and unexpired."""

    rules_text = _read_regular_utf8(
        rules_path,
        max_bytes=MAX_POLICY_BYTES,
        missing=_DISPOSITIONS_INVALID,
        not_regular=_DISPOSITIONS_INVALID,
        unreadable=_DISPOSITIONS_INVALID,
        oversized=_DISPOSITIONS_INVALID,
        invalid=_DISPOSITIONS_INVALID,
    )
    dispositions_text = _read_regular_utf8(
        dispositions_path,
        max_bytes=MAX_POLICY_BYTES,
        missing=_DISPOSITIONS_INVALID,
        not_regular=_DISPOSITIONS_INVALID,
        unreadable=_DISPOSITIONS_INVALID,
        oversized=_DISPOSITIONS_INVALID,
        invalid=_DISPOSITIONS_INVALID,
    )
    rules_from_tsv = _parse_rules_tsv(rules_text)
    try:
        document = json.loads(
            dispositions_text,
            object_pairs_hook=_reject_duplicate_keys,
            parse_constant=_reject_nonfinite_constant,
        )
    except (json.JSONDecodeError, RecursionError) as error:
        raise ReportError(_DISPOSITIONS_INVALID) from error
    if (
        not isinstance(document, dict)
        or set(document) != {"schema_version", "dispositions"}
        or type(document["schema_version"]) is not int
        or document["schema_version"] != 1
        or not isinstance(document["dispositions"], list)
    ):
        raise ReportError(_DISPOSITIONS_INVALID)

    current_date = datetime.now(UTC).date() if today is None else today
    seen_ids: set[str] = set()
    tsv_dispositions: dict[str, str] = {}
    for entry in document["dispositions"]:
        if not isinstance(entry, dict) or set(entry) != _DISPOSITION_KEYS:
            raise ReportError(_DISPOSITIONS_INVALID)
        rule_id = entry["rule_id"]
        action = entry["action"]
        owner = entry["owner"]
        reason = entry["reason"]
        if (
            not isinstance(rule_id, str)
            or _RULE_ID.fullmatch(rule_id) is None
            or rule_id in seen_ids
            or not isinstance(action, str)
            or action not in _DISPOSITION_ACTIONS
            or owner != _APPROVED_OWNER
            or not isinstance(reason, str)
            or not reason.strip()
        ):
            raise ReportError(_DISPOSITIONS_INVALID)
        approved_date = _parse_iso_date(entry["approved"])
        expires_date = _parse_iso_date(entry["expires"])
        if approved_date > expires_date:
            raise ReportError(_DISPOSITIONS_INVALID)
        if current_date > expires_date:
            raise ReportError(_DISPOSITIONS_EXPIRED)
        seen_ids.add(rule_id)
        if action in _TSV_SUPPRESSION_ACTIONS:
            tsv_dispositions[rule_id] = action

    if tsv_dispositions != rules_from_tsv:
        raise ReportError(_DISPOSITIONS_MISMATCH)


def read_alerts(report_path: Path) -> list[tuple[int, str]]:
    """Read the report as one bounded regular file and parse its alerts."""

    text = _read_regular_utf8(
        report_path,
        max_bytes=MAX_REPORT_BYTES,
        missing=_MISSING,
        not_regular=_NOT_REGULAR,
        unreadable=_UNREADABLE,
        oversized=_OVERSIZED,
        invalid=_INVALID,
    )
    return parse_alerts(text)


def _write_summary(summary_path: Path | None, lines: list[str]) -> None:
    if summary_path is None:
        return
    with summary_path.open("a", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines) + "\n")


def run_gate(
    report_path: Path,
    summary_path: Path | None,
    *,
    rules_path: Path | None = None,
    dispositions_path: Path | None = None,
) -> int:
    """Validate optional dispositions and the report, publish a summary, and exit."""

    try:
        if rules_path is not None or dispositions_path is not None:
            if rules_path is None or dispositions_path is None:
                raise ReportError(
                    "ZAP disposition validation requires both --rules and --dispositions."
                )
            validate_zap_dispositions(rules_path, dispositions_path)
        alerts = read_alerts(report_path)
    except ReportError as error:
        print(f"::error::{error}", file=sys.stderr)
        return 1

    return evaluate_alerts(alerts, summary_path)


def evaluate_alerts(alerts: list[tuple[int, str]], summary_path: Path | None) -> int:
    """Apply the existing threshold to alerts already parsed from bounded input."""
    counts = Counter(risk for risk, _ in alerts)
    blocking_rules = sorted(
        {rule for risk, rule in alerts if risk >= BLOCKING_RISKCODE}, key=int
    )
    blocking = sum(count for risk, count in counts.items() if risk >= BLOCKING_RISKCODE)
    summary = [
        "### ZAP DAST findings",
        "",
        "| Risk | Alerts | Blocks the job |",
        "| --- | ---: | --- |",
    ]
    for riskcode in (3, 2, 1, 0):
        summary.append(
            f"| {RISK_NAMES[riskcode]} | {counts[riskcode]} | "
            f"{'yes' if riskcode >= BLOCKING_RISKCODE else 'no'} |"
        )
    _write_summary(summary_path, summary)

    if blocking:
        print(
            f"::error::ZAP reported {blocking} medium or high alert(s); "
            f"rule ids: {', '.join(blocking_rules)}.",
            file=sys.stderr,
        )
        return 1
    print("ZAP reported no medium or high alerts.")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("report", type=Path, help="ZAP JSON report (zap-full-scan -J)")
    parser.add_argument(
        "--summary-file",
        type=Path,
        default=None,
        help="Markdown job summary file to append to (for GITHUB_STEP_SUMMARY)",
    )
    parser.add_argument(
        "--rules",
        type=Path,
        default=None,
        help="ZAP rules.tsv file to validate against --dispositions",
    )
    parser.add_argument(
        "--dispositions",
        type=Path,
        default=None,
        help="ZAP zap-dispositions.json policy file to validate against --rules",
    )
    arguments = parser.parse_args(argv)
    return run_gate(
        arguments.report,
        arguments.summary_file,
        rules_path=arguments.rules,
        dispositions_path=arguments.dispositions,
    )


if __name__ == "__main__":
    raise SystemExit(main())
