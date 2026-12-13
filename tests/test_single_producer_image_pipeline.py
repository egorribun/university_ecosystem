from __future__ import annotations

from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
PRODUCER = WORKFLOWS / "build-release-images.yml"
DEPLOY = WORKFLOWS / "deploy.yml"
RELEASE = WORKFLOWS / "release.yml"

EXPECTED_IMAGES = {
    "backend",
    "caddy",
    "frontend",
    "ws-hub",
    "gateway",
    "file-processor",
}


def _workflow(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _dispatch_inputs(workflow: dict) -> dict:
    triggers = workflow.get("on") or workflow.get(True)
    return triggers["workflow_dispatch"]["inputs"]


def _run_text(job: dict) -> str:
    return "\n".join(str(step.get("run", "")) for step in job.get("steps", []))


def test_reusable_image_build_scopes_buildkit_cache_per_image() -> None:
    reusable = _workflow(WORKFLOWS / "reusable-build-and-sign.yml")
    build_steps = reusable["jobs"]["build"]["steps"]
    build_step = next(
        step
        for step in build_steps
        if str(step.get("uses", "")).startswith("docker/build-push-action@")
    )
    build_with = build_step["with"]
    expected_scope = "university-${{ inputs.image_name }}"

    def cache_scope(specification: object) -> str:
        parts = [part.strip() for part in str(specification).split(",")]
        scopes = [part.split("=", 1)[1] for part in parts if part.startswith("scope=")]
        assert len(scopes) == 1, specification
        scope = scopes[0]
        assert scope, specification
        assert "\n" not in scope and "\r" not in scope, specification
        return scope

    from_scope = cache_scope(build_with["cache-from"])
    to_scope = cache_scope(build_with["cache-to"])
    assert from_scope == expected_scope
    assert to_scope == expected_scope


def test_exact_six_images_have_one_canonical_main_only_producer() -> None:
    producer = _workflow(PRODUCER)
    inputs = _dispatch_inputs(producer)
    assert inputs["release-sha"]["required"] is True
    assert inputs["quality-run-id"]["required"] is True
    assert producer["concurrency"] == {
        "group": "canonical-release-images-main",
        "cancel-in-progress": False,
    }
    assert producer["jobs"]["certify"]["if"] == "${{ github.ref == 'refs/heads/main' }}"

    build = producer["jobs"]["build"]
    assert build["needs"] == ["certify"]
    matrix = {
        entry["image_name"]: entry for entry in build["strategy"]["matrix"]["include"]
    }
    assert set(matrix) == EXPECTED_IMAGES
    assert matrix["caddy"] == {
        "image_name": "caddy",
        "file": "services/caddy/Dockerfile",
        "context": "services/caddy",
    }
    assert build["with"]["canonical_frontend"] == (
        "${{ matrix.image_name == 'frontend' }}"
    )
    reusable = _workflow(WORKFLOWS / "reusable-build-and-sign.yml")
    build_step = next(
        step
        for step in reusable["jobs"]["build"]["steps"]
        if str(step.get("uses", "")).startswith("docker/build-push-action@")
    )
    build_args = str(build_step["with"]["build-args"])
    assert "VITE_APP_RELEASE={0}" in build_args
    for release_frontend_arg in (
        "VITE_ENABLE_WEB_VITALS=false",
        "VITE_CWV_TRUSTED_RUM=false",
        "VITE_WEB_VITALS_ENDPOINT=/api/v1/cwv",
    ):
        assert release_frontend_arg in build_args
    for field_collection_arg in (
        "VITE_ENABLE_WEB_VITALS=true",
        "VITE_CWV_TRUSTED_RUM=true",
    ):
        assert field_collection_arg not in build_args

    aggregate = producer["jobs"]["aggregate-image-provenance"]
    assert aggregate["needs"] == ["certify", "build"]
    aggregate_text = _run_text(aggregate)
    assert "aggregate_release_image_evidence.py" in aggregate_text
    assert '--build-run-id "$BUILD_RUN_ID"' in aggregate_text
    assert '--build-run-attempt "$BUILD_RUN_ATTEMPT"' in aggregate_text
    assert '--quality-run-id "$QUALITY_RUN_ID"' in aggregate_text
    assert "release-image-manifest.json.sha256" in aggregate_text


def test_deploy_and_release_only_consume_the_canonical_manifest() -> None:
    producer = _workflow(PRODUCER)
    deploy = _workflow(DEPLOY)
    release = _workflow(RELEASE)

    assert "reusable-build-and-sign.yml" in str(producer)
    for workflow in (deploy, release):
        inputs = _dispatch_inputs(workflow)
        assert inputs["image-build-run-id"]["required"] is True
        assert inputs["image-build-run-attempt"]["required"] is True
        assert "reusable-build-and-sign.yml" not in str(workflow)
        assert not any(name.startswith("build-") for name in workflow["jobs"])
        assert "build" not in workflow["jobs"]
        assert all(
            job.get("permissions", {}).get("packages") != "write"
            for job in workflow["jobs"].values()
        )

    assert "cwv-certified-frontend-image-digest" not in _dispatch_inputs(deploy)
    resolver = deploy["jobs"]["resolve-images"]
    assert resolver["permissions"] == {
        "actions": "read",
        "attestations": "read",
        "contents": "read",
        "packages": "read",
    }
    resolver_text = _run_text(resolver)
    for required in (
        ".github/workflows/build-release-images.yml",
        "workflow_dispatch",
        "release-image-provenance-$RELEASE_SHA-attempt-$BUILD_RUN_ATTEMPT",
        "verify_release_image_manifest.py",
        "--signer-workflow",
        "--source-digest",
        "--source-ref",
    ):
        assert required in resolver_text

    release_resolver = release["jobs"]["resolve-images"]
    assert release_resolver["permissions"]["packages"] == "read"
    assert _run_text(release_resolver).count("verify_release_image_manifest.py") == 1
    release_inputs = _dispatch_inputs(release)
    assert "cwv-certification-run-id" not in release_inputs
    assert "cwv-certification-run-attempt" not in release_inputs
    release_steps = release_resolver["steps"]
    assert not any(
        step.get("name")
        in {
            "Verify exact staging field certification",
            "Download exact staging field certification",
            "Require field-certified canonical image manifest",
        }
        for step in release_steps
    )
    assert "cwv-field-certification.yml" not in _run_text(release_resolver)
    assert release["jobs"]["publish"]["needs"] == ["resolve-images"]


def test_staging_receipt_and_cwv_certificate_bind_the_canonical_manifest() -> None:
    deploy = _workflow(DEPLOY)
    deployment = deploy["jobs"]["deploy"]
    assert "resolve-images" in deployment["needs"]
    deploy_text = _run_text(deployment)
    for output in (
        "backend-digest",
        "frontend-digest",
        "ws-hub-digest",
        "gateway-digest",
        "file-processor-digest",
        "caddy-digest",
        "manifest-sha256",
    ):
        assert f"needs.resolve-images.outputs.{output}" in str(deployment)
    assert "image_manifest_sha256" in deploy_text
    assert "image_build_run_id" in deploy_text
    assert "image_build_run_attempt" in deploy_text

    cwv = _workflow(WORKFLOWS / "cwv-field-certification.yml")
    cwv_inputs = _dispatch_inputs(cwv)
    assert cwv_inputs["image-build-run-id"]["required"] is True
    assert cwv_inputs["image-build-run-attempt"]["required"] is True
    cwv_text = _run_text(cwv["jobs"]["certify"])
    assert "image_manifest_sha256" in cwv_text
    assert "image_build_run_id" in cwv_text
    assert "image_build_run_attempt" in cwv_text


def test_producer_jobs_grant_the_read_scopes_of_their_api_calls() -> None:
    jobs = _workflow(PRODUCER)["jobs"]

    certify = jobs["certify"]
    certify_text = _run_text(certify)
    assert "/check-runs" in certify_text
    assert "/actions/runs/" in certify_text
    assert certify["permissions"] == {
        "actions": "read",
        "checks": "read",
        "contents": "read",
    }

    aggregate = jobs["aggregate-image-provenance"]
    aggregate_text = _run_text(aggregate)
    assert "/actions/runs/$GITHUB_RUN_ID/artifacts" in aggregate_text
    assert any(
        str(step.get("uses", "")).startswith("actions/download-artifact@")
        and "github-token" in step.get("with", {})
        for step in aggregate["steps"]
    )
    assert aggregate["permissions"]["actions"] == "read"
