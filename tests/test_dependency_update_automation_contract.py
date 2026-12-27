"""Contracts for reviewed updates to tool versions embedded in workflows."""

from __future__ import annotations

import hashlib
import re
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]

# The osv-scanner release version and its checksum, written on one shell line.
OSV_RELEASE_PIN = re.compile(
    r'osv_scanner_version="(?P<currentValue>v\d+\.\d+\.\d+)" '
    r'osv_scanner_sha256="(?P<currentDigest>[0-9a-f]{64})"'
)

MANUAL_UPDATE_ROUTES = {
    "Trivy archive version and SHA-256 move together": {
        ".github/workflows/reusable-build-and-sign.yml": (
            "TRIVY_VERSION",
            "TRIVY_ARCHIVE_SHA256",
        ),
        "tests/test_security_hardening_workflow_contract.py": (
            "TRIVY_VERSION",
            "TRIVY_ARCHIVE_SHA256",
        ),
    },
    "Deploy-time kubectl and Helm archives are checksum-coupled": {
        ".github/workflows/deploy.yml": (
            "KUBECTL_VERSION",
            "KUBECTL_SHA256",
            "HELM_VERSION",
            "HELM_ARCHIVE_SHA256",
        ),
        "tests/test_workflow_fail_closed_contracts.py": (
            "KUBECTL_VERSION",
            "KUBECTL_SHA256",
            "HELM_VERSION",
            "HELM_ARCHIVE_SHA256",
        ),
    },
    "GHCR workflow services move version and digest together by hand": {
        ".github/workflows/nightly-full-gate.yml": (
            "ghcr.io/chrislusf/seaweedfs",
            "ghcr.io/shopify/toxiproxy",
            "@sha256:",
        ),
        "tests/test_workflow_fail_closed_contracts.py": (
            "ghcr.io/chrislusf/seaweedfs",
            "ghcr.io/shopify/toxiproxy",
            "@sha256:",
        ),
        ".github/workflows/reusable-backend-tests.yml": (
            "ghcr.io/axllent/mailpit",
            "@sha256:",
        ),
        "tests/test_mfa_mailpit_workflow_contract.py": (
            "ghcr\\.io/axllent/mailpit:v1\\.31\\.4@sha256:"
        ),
    },
    "The oasdiff npm wrapper and native binary remain a reviewed pair": {
        ".github/workflows/contract-validation.yml": (
            "npm ci --prefix tools/oasdiff --ignore-scripts --no-audit --no-fund",
        ),
        "tests/test_contract_validation_workflow_contract.py": (
            "npm ci --prefix tools/oasdiff --ignore-scripts --no-audit --no-fund",
        ),
        "tools/oasdiff/package.json": ('"@oasdiff-js/oasdiff-js": "1.0.0"',),
        "tools/oasdiff/package-lock.json": (
            '"@oasdiff-js/oasdiff-linux-x64": "1.15.0"',
        ),
    },
    "Docker Hub image rows in tests retain exact version and digest pairs": {
        "tests/test_workflow_fail_closed_contracts.py": (
            "EXPECTED_EXTERNAL_IMAGES",
            "pgvector/pgvector:pg17@sha256:",
            "redis:7-alpine@sha256:",
            "nats:2.15.0-alpine@sha256:",
        ),
    },
    "Go pseudo-version tool installs require explicit reviewed commits": {
        ".github/workflows/nilaway.yml": (
            "go.uber.org/nilaway/cmd/nilaway@v0.0.0-20260918162853-acb8859b9031",
        ),
        ".github/workflows/reusable-go-tests.yml": (
            "github.com/avito-tech/go-mutesting/cmd/go-mutesting@v0.0.0-20261002081621-9ce5f731e321",
        ),
        "tests/test_workflow_fail_closed_contracts.py": (
            "go.uber.org/nilaway/cmd/nilaway@v0.0.0-20260918162853-acb8859b9031",
            "github.com/avito-tech/go-mutesting/cmd/go-mutesting@v0.0.0-20261002081621-9ce5f731e321",
        ),
    },
}


def _text(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


def test_dependabot_keeps_ecosystem_coverage_and_seven_day_cooldowns() -> None:
    dependabot = yaml.safe_load(_text(".github/dependabot.yml"))
    updates = dependabot["updates"]
    ecosystems = [item["package-ecosystem"] for item in updates]
    assert ecosystems.count("npm") == 1
    assert ecosystems.count("uv") == 1
    assert ecosystems.count("pip") == 1
    assert ecosystems.count("github-actions") == 1
    assert ecosystems.count("gomod") == 3
    for item in updates:
        assert item["target-branch"] == "egorribun"
        assert item["schedule"]["interval"] == "weekly"
        assert item["cooldown"]["default-days"] == 7
    npm = next(item for item in updates if item["package-ecosystem"] == "npm")
    assert set(npm["directories"]) == {"/", "/frontend", "/tools/oasdiff"}
    uv = next(item for item in updates if item["package-ecosystem"] == "uv")
    assert {item["dependency-name"] for item in uv["ignore"]} == {
        "jsonschema",
        "types-jsonschema",
    }


def test_manual_tool_and_checksum_routes_have_live_contracts() -> None:
    for route, files in MANUAL_UPDATE_ROUTES.items():
        assert route
        for relative, required_fragments in files.items():
            source = _text(relative)
            for fragment in required_fragments:
                assert fragment in source, (route, relative, fragment)

    # GHCR service images are updated by hand and always carry a digest.
    ghcr_images = re.findall(
        r"(?m)^\s*image:\s*(ghcr\.io/[^\s]+)",
        "\n".join(
            path.read_text(encoding="utf-8")
            for path in (ROOT / ".github" / "workflows").glob("*.yml")
        ),
    )
    assert ghcr_images
    assert all("@sha256:" in image for image in ghcr_images)


def _osv_release_pairs(
    workflow_text: str, matcher: re.Pattern[str]
) -> list[re.Match[str]]:
    matches = list(matcher.finditer(workflow_text))
    assert len(matches) == 2
    workflow = yaml.safe_load(workflow_text)
    expected = (
        ("sbom-go", "Install osv-scanner"),
        ("vuln-gate-pr", "Install osv-scanner (pull request inventory)"),
    )
    installer_pairs = []
    for job_id, step_name in expected:
        installers = [
            step
            for step in workflow["jobs"][job_id]["steps"]
            if step.get("name") == step_name
        ]
        assert len(installers) == 1
        step_matches = list(matcher.finditer(installers[0]["run"]))
        assert len(step_matches) == 1
        installer_pairs.append(step_matches[0].groupdict())
    assert [match.groupdict() for match in matches] == installer_pairs
    pairs = {(pair["currentValue"], pair["currentDigest"]) for pair in installer_pairs}
    assert len(pairs) == 1
    return matches


def test_osv_release_pins_are_two_identical_version_checksum_pairs() -> None:
    matches = _osv_release_pairs(_text(".github/workflows/sbom.yml"), OSV_RELEASE_PIN)
    for matched in matches:
        assert matched.group("currentValue") == "v2.6.0"
        assert re.fullmatch(r"[0-9a-f]{64}", matched.group("currentDigest"))


def _serialize_osv_workflow_fixture(workflow: dict) -> str:
    """Preserve literal run bytes without changing the raw release matcher."""

    class LiteralRunDumper(yaml.SafeDumper):
        pass

    def represent_string(dumper: yaml.SafeDumper, value: str) -> yaml.ScalarNode:
        style = "|" if "\n" in value else None
        return dumper.represent_scalar("tag:yaml.org,2002:str", value, style=style)

    LiteralRunDumper.add_representer(str, represent_string)
    serialized = yaml.dump(
        workflow,
        Dumper=LiteralRunDumper,
        sort_keys=False,
        width=4096,
    )
    assert yaml.safe_load(serialized) == workflow
    return serialized


def test_osv_fixture_serialization_preserves_run_bytes_without_global_changes() -> None:
    run = 'printf "%s\\n" "quoted value"\n'
    workflow = {"jobs": {"fixture": {"steps": [{"run": run}]}}}
    original_representer = yaml.SafeDumper.yaml_representers[str]
    original_serialized = yaml.safe_dump(workflow, sort_keys=False, width=4096)

    serialized = _serialize_osv_workflow_fixture(workflow)

    assert yaml.safe_load(serialized)["jobs"]["fixture"]["steps"][0]["run"] == run
    assert "run: |\n" in serialized
    assert 'printf "%s\\n" "quoted value"' in serialized
    assert yaml.SafeDumper.yaml_representers[str] is original_representer
    assert yaml.safe_dump(workflow, sort_keys=False, width=4096) == original_serialized


@pytest.mark.parametrize(
    "mutation",
    (
        "missing-main",
        "missing-pr",
        "duplicate-main",
        "extra-job",
        "version-drift",
        "digest-drift",
        "malformed-version",
        "malformed-digest",
    ),
)
def test_osv_release_pair_inventory_rejects_missing_extra_or_drift(
    mutation: str,
) -> None:
    matcher = OSV_RELEASE_PIN
    workflow = yaml.safe_load(_text(".github/workflows/sbom.yml"))
    # Preserve the producer run strings as literal YAML; the serialized positive
    # must pass before any rejected mutation can satisfy its negative oracle.
    _osv_release_pairs(_serialize_osv_workflow_fixture(workflow), matcher)
    main_steps = workflow["jobs"]["sbom-go"]["steps"]
    pr_steps = workflow["jobs"]["vuln-gate-pr"]["steps"]
    main_install = next(
        step for step in main_steps if step.get("name") == "Install osv-scanner"
    )
    pr_install = next(
        step
        for step in pr_steps
        if step.get("name") == "Install osv-scanner (pull request inventory)"
    )
    original = matcher.search(pr_install["run"])
    assert original is not None
    if mutation == "missing-main":
        main_steps.remove(main_install)
    elif mutation == "missing-pr":
        pr_steps.remove(pr_install)
    elif mutation == "duplicate-main":
        main_steps.append(dict(main_install))
    elif mutation == "extra-job":
        workflow["jobs"]["unreviewed-producer"] = {"steps": [dict(main_install)]}
    else:
        field = "currentValue" if "version" in mutation else "currentDigest"
        old_value = original.group(field)
        if mutation == "version-drift":
            new_value = "v9.8.7"
        elif mutation == "digest-drift":
            new_value = hashlib.sha256(b"synthetic different release").hexdigest()
        else:
            new_value = "invalid"
        assert new_value != old_value
        pr_install["run"] = pr_install["run"].replace(old_value, new_value, 1)

    with pytest.raises(AssertionError):
        _osv_release_pairs(_serialize_osv_workflow_fixture(workflow), matcher)
