"""The bundle analyzer must install its parser without bypassing WASM checks."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest
import yaml

WORKFLOW = (
    Path(__file__).resolve().parents[1]
    / ".github"
    / "workflows"
    / "reusable-frontend-tests.yml"
)
ROOT = Path(__file__).resolve().parents[1]


def _workflow() -> dict[str, Any]:
    value = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    assert isinstance(value, dict)
    return value


def _step(job: dict[str, Any], name: str) -> tuple[int, dict[str, Any]]:
    matches = [
        (index, step)
        for index, step in enumerate(job["steps"])
        if isinstance(step, dict) and step.get("name") == name
    ]
    assert len(matches) == 1, f"Expected exactly one {name!r} step"
    return matches[0]


def test_bundle_analysis_downloads_both_conditional_wasm_artifacts_as_build_does() -> (
    None
):
    jobs = _workflow()["jobs"]
    build = jobs["build"]
    analysis = jobs["bundle-analysis"]
    assert analysis["needs"] == "build"
    assert build["needs"] == "wasm-build"
    assert analysis["defaults"] == build["defaults"]

    checkout_indices = [
        index
        for index, step in enumerate(analysis["steps"])
        if step.get("uses", "").startswith("actions/checkout@")
    ]
    assert len(checkout_indices) == 1
    checkout_index = checkout_indices[0]
    assert analysis["steps"][checkout_index]["with"]["persist-credentials"] is False
    install_index, _ = _step(analysis, "Install dependencies")
    expected = {
        "Download immutable WASM modules": {
            "if": "${{ inputs.wasm-artifact-id == '' && inputs.wasm-artifact-name == '' && inputs.wasm-artifact-digest == '' }}",
            "with": {
                "name": "frontend-wasm-${{ github.run_id }}-${{ github.run_attempt }}-${{ github.sha }}",
                "path": "${{ inputs.working-directory }}",
            },
        },
        "Download shared immutable WASM modules": {
            "if": "${{ inputs.wasm-artifact-id != '' && inputs.wasm-artifact-name != '' && inputs.wasm-artifact-digest != '' }}",
            "with": {
                "artifact-ids": "${{ inputs.wasm-artifact-id }}",
                "path": "${{ inputs.working-directory }}",
            },
        },
    }
    for name, contract in expected.items():
        index, download = _step(analysis, name)
        _, build_download = _step(build, name)
        assert download == build_download
        assert download["if"] == contract["if"]
        assert download["with"] == contract["with"]
        assert re.fullmatch(r"actions/download-artifact@[0-9a-f]{40}", download["uses"])
        assert checkout_index < index < install_index


def test_bundle_parser_is_an_exact_locked_direct_runtime_dependency() -> None:
    manifest = json.loads(
        (ROOT / "frontend" / "package.json").read_text(encoding="utf-8")
    )
    lock = json.loads(
        (ROOT / "frontend" / "package-lock.json").read_text(encoding="utf-8")
    )
    assert manifest["dependencies"]["parse5"] == "8.1.1"
    assert lock["packages"][""]["dependencies"]["parse5"] == "8.1.1"
    installed = lock["packages"]["node_modules/parse5"]
    assert installed["version"] == "8.1.1"
    assert installed.get("dev", False) is False


def test_bundle_analysis_installs_locked_dependencies_with_lifecycle_scripts() -> None:
    workflow = _workflow()
    analysis = workflow["jobs"]["bundle-analysis"]
    build = workflow["jobs"]["build"]
    setup_index, setup = _step(analysis, "Set up Node.js")
    _, build_setup = _step(build, "Setup Node.js")
    install_index, install = _step(analysis, "Install dependencies")
    _, build_install = _step(build, "Install dependencies")

    assert setup["uses"] == build_setup["uses"]
    assert setup["with"]["node-version"] == build_setup["with"]["node-version"]
    assert setup_index < install_index
    assert (
        install
        == build_install
        == {
            "name": "Install dependencies",
            "run": "npm ci --no-audit --no-fund",
        }
    )
    npmrc = (ROOT / "frontend" / ".npmrc").read_text(encoding="utf-8")
    assert not re.search(r"(?im)^\s*(?:ignore-scripts|omit|production)\s*=", npmrc)
    for scope in (workflow, analysis, install):
        env = scope.get("env", {})
        assert isinstance(env, dict)
        assert not {key.lower().replace("-", "_") for key in env}.intersection(
            {"npm_config_ignore_scripts", "npm_config_omit", "npm_config_production"}
        )
        assert str(env.get("NODE_ENV", "")).lower() != "production"


def test_bundle_analysis_tests_and_analyzes_only_after_install_and_artifact_download() -> (
    None
):
    analysis = _workflow()["jobs"]["bundle-analysis"]
    install_index, _ = _step(analysis, "Install dependencies")
    download_index, download = _step(analysis, "Download production bundle")
    test_index, test = _step(analysis, "Test bundle analyzer")
    ssr_index, ssr_test = _step(analysis, "Test SSR route boundaries")
    graph_index, graph_test = _step(analysis, "Test MapLibre graph binding")
    lab_index, lab_test = _step(analysis, "Test browser lab recorders")
    analyze_index, analyze = _step(analysis, "Analyze bundle size")
    upload_index, _ = _step(analysis, "Upload bundle report")

    assert download["with"] == {
        "artifact-ids": "${{ needs.build.outputs.bundle-artifact-id }}",
        "path": "${{ inputs.working-directory }}/dist",
        "merge-multiple": True,
        "digest-mismatch": "error",
    }
    assert re.fullmatch(r"actions/download-artifact@[0-9a-f]{40}", download["uses"])
    assert "if" not in analysis
    assert "if" not in download
    assert not download.get("continue-on-error", False)
    assert install_index < test_index < ssr_index < analyze_index < upload_index
    assert download_index < test_index
    assert download_index < graph_index < upload_index
    assert graph_test["run"] == "node --test scripts/maplibre-graph-binding.test.mjs"
    assert test["run"] == (
        "node --test scripts/check-bundle-budget.test.mjs "
        "scripts/maplibre-build-metadata.test.mjs"
    )
    assert ssr_test["run"] == "node --test scripts/static-ssr-route-boundaries.test.mjs"
    assert install_index < lab_index < analyze_index
    assert lab_test["run"] == (
        "node --test scripts/lab-inp-measure.test.mjs "
        "scripts/lab-navbar-map-measure.test.mjs"
    )
    assert analyze["run"] == "node scripts/check-bundle-budget.mjs"
    for step in (test, graph_test, ssr_test, lab_test, analyze):
        assert "if" not in step
        assert not step.get("continue-on-error", False)
    assert not analysis.get("continue-on-error", False)


@pytest.mark.parametrize(
    "defect",
    ["missing-step", "missing-command", "conditional", "nonblocking", "after-analysis"],
)
def test_bundle_analysis_contract_rejects_bypassed_ssr_tests(
    defect: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workflow = _workflow()
    analysis = workflow["jobs"]["bundle-analysis"]
    _, ssr_test = _step(analysis, "Test SSR route boundaries")
    if defect == "missing-step":
        analysis["steps"].remove(ssr_test)
    elif defect == "missing-command":
        ssr_test["run"] = "node --test"
    elif defect == "conditional":
        ssr_test["if"] = "false"
    elif defect == "nonblocking":
        ssr_test["continue-on-error"] = True
    else:
        analysis["steps"].remove(ssr_test)
        analyze_index, _ = _step(analysis, "Analyze bundle size")
        analysis["steps"].insert(analyze_index + 1, ssr_test)
    mutated_workflow = tmp_path / "frontend-tests.yml"
    mutated_workflow.write_text(yaml.safe_dump(workflow), encoding="utf-8")
    monkeypatch.setattr(f"{__name__}.WORKFLOW", mutated_workflow)

    with pytest.raises(AssertionError):
        test_bundle_analysis_tests_and_analyzes_only_after_install_and_artifact_download()


@pytest.mark.parametrize(
    "defect", ["missing-step", "other-file", "conditional", "nonblocking"]
)
def test_bundle_analysis_contract_rejects_bypassed_graph_binding_tests(
    defect: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workflow = _workflow()
    analysis = workflow["jobs"]["bundle-analysis"]
    _, graph_test = _step(analysis, "Test MapLibre graph binding")
    if defect == "missing-step":
        analysis["steps"].remove(graph_test)
    elif defect == "other-file":
        graph_test["run"] = "node --test"
    elif defect == "conditional":
        graph_test["if"] = False
    else:
        graph_test["continue-on-error"] = True
    mutated_workflow = tmp_path / "frontend-tests.yml"
    mutated_workflow.write_text(yaml.safe_dump(workflow), encoding="utf-8")
    monkeypatch.setattr(f"{__name__}.WORKFLOW", mutated_workflow)

    with pytest.raises(AssertionError):
        test_bundle_analysis_tests_and_analyzes_only_after_install_and_artifact_download()


def test_default_bundle_is_checked_for_the_test_only_sign_in() -> None:
    workflow = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["build"]["steps"]
    names = [step.get("name") for step in steps]
    check = steps[names.index("Check the default bundle for the test-only sign-in")]

    assert check == {
        "name": "Check the default bundle for the test-only sign-in",
        "run": "node scripts/check-default-bundle-identity.mjs",
    }
    # dist/ holds the default build only between these two builds.
    assert names.index("Build app") < names.index(check["name"])
    assert names.index(check["name"]) < names.index("Upload production bundle")
    assert names.index(check["name"]) < names.index("Build Lighthouse bundle")
