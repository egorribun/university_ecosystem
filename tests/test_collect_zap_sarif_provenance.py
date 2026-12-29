from __future__ import annotations

import json
from pathlib import Path

import yaml

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]


def test_current_zap_upload_requires_verified_public_projection() -> None:
    """The legacy collector is no longer evidence that an action produced SARIF."""
    workflow = yaml.safe_load(
        (REPOSITORY_ROOT / ".github/workflows/dast.yml").read_text(encoding="utf-8")
    )
    steps = workflow["jobs"]["zap"]["steps"]
    by_name = {step.get("name"): step for step in steps}
    assert not any(
        "zaproxy/action-full-scan@" in step.get("uses", "") for step in steps
    )
    assert "DAST_SECRET_TARGET" not in json.dumps(steps)
    prepare = by_name["Prepare private ZAP scan and sanitized evidence"]
    verify = by_name["Verify ZAP public evidence and provenance"]
    sarif = by_name["Upload ZAP SARIF to GitHub Security"]
    artifact = by_name["Upload verified ZAP public evidence"]
    gate = by_name["Fail on medium or high ZAP findings"]
    assert "scripts.quality.zap_workflow prepare" in prepare["run"]
    assert "scripts.quality.zap_workflow verify" in verify["run"]
    assert verify["id"] == "zap_verify"
    for step in (sarif, artifact):
        assert "steps.zap_prepare.outcome == 'success'" in step["if"]
        assert "steps.zap_verify.outcome == 'success'" in step["if"]
    assert sarif["with"]["sarif_file"] == "zap-public/zap-results.sarif"
    assert artifact["with"]["path"].splitlines() == [
        "zap-public/zap-results.sarif",
        "zap-public/zap-evidence.txt",
        "zap-public/zap-sarif-provenance.json",
    ]
    assert "scripts.quality.zap_workflow gate" in gate["run"]
    assert gate["if"] == "${{ always() }}"
    assert steps[-1] is gate
