from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
DEPLOY_WORKFLOW = ROOT / ".github" / "workflows" / "deploy.yml"


def _load(path: Path) -> dict[str, object]:
    document = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert isinstance(document, dict)
    return document


def _triggers(workflow: dict[str, object]) -> dict[str, object]:
    triggers = workflow.get("on", workflow.get(True))
    assert isinstance(triggers, dict)
    return triggers


def _step(job: dict[str, object], name: str) -> dict[str, object]:
    steps = job["steps"]
    assert isinstance(steps, list)
    step = next(item for item in steps if item.get("name") == name)
    assert isinstance(step, dict)
    return step


def test_staging_deploy_emits_sha_bound_metadata_after_verification() -> None:
    workflow = _load(DEPLOY_WORKFLOW)
    deploy = workflow["jobs"]["deploy"]

    create = _step(deploy, "Create staging field-evidence metadata")
    upload = _step(deploy, "Upload staging field-evidence metadata")
    smoke_index = deploy["steps"].index(_step(deploy, "Post-deployment smoke test"))
    create_index = deploy["steps"].index(create)

    assert create_index > smoke_index
    assert create["if"] == "${{ inputs.environment == 'staging' }}"
    expected_environment = {
        "RELEASE_SHA": "${{ inputs.release-sha }}",
        "FRONTEND_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.frontend-digest }}",
        "IMAGE_MANIFEST_SHA256": "${{ needs.resolve-images.outputs.manifest-sha256 }}",
        "IMAGE_BUILD_RUN_ID": "${{ inputs.image-build-run-id }}",
        "IMAGE_BUILD_RUN_ATTEMPT": "${{ inputs.image-build-run-attempt }}",
        "BACKEND_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.backend-digest }}",
        "CADDY_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.caddy-digest }}",
        "WS_HUB_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.ws-hub-digest }}",
        "GATEWAY_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.gateway-digest }}",
        "FILE_PROCESSOR_IMAGE_DIGEST": "${{ needs.resolve-images.outputs.file-processor-digest }}",
        "DEPLOYMENT_URL": "${{ vars.DEPLOYMENT_URL }}",
        "DEPLOYED_AT": "${{ steps.field-evidence-time.outputs.timestamp }}",
        "DEPLOY_RUN_ID": "${{ github.run_id }}",
        "DEPLOY_RUN_ATTEMPT": "${{ github.run_attempt }}",
    }
    assert create["env"] == expected_environment
    create_script = create["run"]
    assert "staging-deployment.json" in create_script
    assert "staging-deployment.json.sha256" in create_script
    assert "sha256sum" in create_script

    assert upload["if"] == "${{ inputs.environment == 'staging' }}"
    assert str(upload["uses"]).startswith("actions/upload-artifact@")
    assert upload["with"]["name"] == (
        "staging-deployment-${{ inputs.release-sha }}-attempt-${{ github.run_attempt }}"
    )
    assert upload["with"]["path"] == (
        "artifacts/cwv/staging-deployment.json\n"
        "artifacts/cwv/staging-deployment.json.sha256\n"
    )
    assert upload["with"]["if-no-files-found"] == "error"
    assert upload["with"]["retention-days"] == 30


def test_production_deploy_requires_exact_field_certificate() -> None:
    workflow = _load(DEPLOY_WORKFLOW)
    dispatch = _triggers(workflow)["workflow_dispatch"]
    assert "cwv-certification-run-id" in dispatch["inputs"]
    assert "cwv-certification-run-attempt" in dispatch["inputs"]
    assert "cwv-certified-frontend-image-digest" not in dispatch["inputs"]
    assert "image-build-run-id" in dispatch["inputs"]
    assert "image-build-run-attempt" in dispatch["inputs"]
    deploy = workflow["jobs"]["deploy"]
    assert deploy["permissions"]["actions"] == "read"

    verify = _step(deploy, "Verify production field certification run")
    download = _step(deploy, "Download production field certification")
    validate = _step(deploy, "Validate production field certification")
    production_guard = "${{ inputs.environment == 'production' }}"
    assert verify["if"] == production_guard
    assert download["if"] == production_guard
    assert validate["if"] == production_guard
    assert verify["env"]["CERTIFICATION_RUN_ID"] == (
        "${{ inputs.cwv-certification-run-id }}"
    )
    verify_script = verify["run"]
    for invariant in (
        ".head_sha",
        ".conclusion",
        ".event",
        ".head_branch",
        ".path",
        ".github/workflows/cwv-field-certification.yml",
        "cwv-field-certificate-$RELEASE_SHA-attempt-$CERTIFICATION_RUN_ATTEMPT",
    ):
        assert invariant in verify_script
    assert download["with"]["run-id"] == "${{ inputs.cwv-certification-run-id }}"
    validate_script = validate["run"]
    assert "production-certificate/certificate" in validate_script
    assert "sha256sum --check field-verdict.json.sha256" in validate_script
    assert '--arg sha "$RELEASE_SHA"' in validate_script
    assert '--arg digest "$FRONTEND_IMAGE_DIGEST"' in validate_script
    assert ".schema_version == 2" in validate_script
    assert "image_manifest_sha256" in validate_script
    assert "image_build_run_id" in validate_script
    assert "image_build_run_attempt" in validate_script
    assert ".valid == true" in validate_script
    assert "generated_at" in validate_script
    assert "current_epoch - generated_epoch" in validate_script
    assert "259200" in validate_script
