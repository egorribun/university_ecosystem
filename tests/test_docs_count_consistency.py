"""Documented secret-scanning counts match the workspace inventories.

The counts are read from the files they describe, so documentation stays aligned
with the current checkout, including approved policy updates that are not yet
published.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXPECTED_DISPOSITION_RECORDS = 524


def _baseline_identities() -> int:
    baseline = json.loads((ROOT / ".secrets.baseline").read_text(encoding="utf-8"))
    return sum(len(entries) for entries in baseline["results"].values())


FROZEN_RC_MANIFEST = "quality/frozen-rc.json"


def _policy_records() -> list[dict]:
    policy = json.loads(
        (ROOT / "quality" / "security-false-positive-dispositions.json").read_text(
            encoding="utf-8"
        )
    )
    return policy["records"]


def _frozen_rc_records() -> int:
    return sum(
        record["identity"]["path"] == FROZEN_RC_MANIFEST for record in _policy_records()
    )


def _disposition_records() -> int:
    # ADR-047: the documented inventory excludes the one frozen-RC commit
    # identity, which exists only while quality/frozen-rc.json names a candidate.
    return len(_policy_records()) - _frozen_rc_records()


def _text(relative: str) -> str:
    return " ".join((ROOT / relative).read_text(encoding="utf-8").split())


def _has_current_baseline_count(document: str) -> bool:
    return f"baseline contains {_baseline_identities()} identities" in document


def test_secrets_baseline_count_matches_the_workspace_file() -> None:
    assert _baseline_identities() == 232


def test_disposition_policy_count_matches_the_workspace_file() -> None:
    assert _disposition_records() == EXPECTED_DISPOSITION_RECORDS


def test_frozen_rc_record_follows_the_manifest() -> None:
    manifest = json.loads((ROOT / FROZEN_RC_MANIFEST).read_text(encoding="utf-8"))
    frozen = manifest["source_sha"] is not None
    assert _frozen_rc_records() == frozen
    assert len(_policy_records()) == EXPECTED_DISPOSITION_RECORDS + frozen


def test_docs_index_states_the_workspace_baseline_and_disposition_counts() -> None:
    document = _text("docs/README.md")

    assert _has_current_baseline_count(document)
    assert re.search(
        rf"working tree contains\s+{EXPECTED_DISPOSITION_RECORDS}\b", document
    )
    assert (
        "363 previously active records, 106 previously owner-approved identities now materialized, "
        "21 previously approved exact identities, and five newly approved exact identities"
    ) in document
    assert (
        "The inventory is not evidence of a passing scan or required checks; each "
        "source SHA requires its own validation."
    ) in document
    assert "319" not in re.findall(r"\b\d{3}\b", document)


def test_agents_guide_states_the_workspace_baseline_and_disposition_counts() -> None:
    guide = _text("AGENTS.md")

    assert _has_current_baseline_count(guide)
    assert f"contains {EXPECTED_DISPOSITION_RECORDS} finite approved" in guide
    assert (
        "This count is inventory only, not evidence of a passing scan or required checks."
    ) in guide


def test_audit_summaries_state_the_current_policy_inventory() -> None:
    inventory = (
        "The current policy-file inventory is **"
        f"{_disposition_records()} dispositions / "
        f"{_baseline_identities()} baseline identities / 27 Gitleaks fingerprints / "
        "15 Semgrep rows**."
    )
    for relative in (
        "docs/audits/INDEX.md",
        "docs/superpowers/plans/STATUS.md",
        "docs/audits/AUDIT-2026-11-06-full-reassessment.md",
    ):
        assert inventory in _text(relative), relative
    assert (
        f"Inventory is **{_disposition_records()} dispositions / "
        f"{_baseline_identities()} baseline identities / 27 Gitleaks fingerprints / "
        "15 Semgrep rows**"
    ) in _text("docs/audits/AUDIT-2026-10.md")
    assert (
        f"The current policy inventory is {_disposition_records()} dispositions."
    ) in _text("docs/audits/AUDIT-2026-10-30-reconciliation.md")


def test_count_census_detects_a_stale_claim() -> None:
    stale = "The current baseline contains 319 identities."
    current = f"The current baseline contains {_baseline_identities()} identities."

    assert _has_current_baseline_count(stale) is False
    assert _has_current_baseline_count(current) is True


def test_ws_hub_readme_matches_capped_reconnect_behavior() -> None:
    readme = _text("services/ws-hub/README.md")
    hook = (ROOT / "frontend/src/hooks/useChatWebSocket.ts").read_text(encoding="utf-8")

    assert "stops after 10 retries" not in readme
    assert "11 attempts" not in readme
    assert "MAX_RECONNECT_ATTEMPTS" not in hook
    assert "30 s cap" in readme
    assert "keeps retrying at that capped delay" in readme


def test_docs_index_links_every_runbook() -> None:
    index = (ROOT / "docs/README.md").read_text(encoding="utf-8")
    runbooks = sorted((ROOT / "docs/runbooks").glob("*.md"))

    assert runbooks
    for path in runbooks:
        assert f"(runbooks/{path.name})" in index, path.name
