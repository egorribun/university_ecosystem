from __future__ import annotations

import hashlib
import importlib.util
import json
import subprocess
import sys
import tomllib
from pathlib import Path
from typing import Any

import pytest
import yaml
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[1]
RELEASE_WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"
PRODUCER_WORKFLOW = ROOT / ".github" / "workflows" / "build-release-images.yml"
POLICY_PATH = ROOT / "quality" / "release-required-checks.json"
POLICY_SCHEMA_PATH = ROOT / "quality" / "release-required-checks.schema.json"


def _load_certification_module():
    path = ROOT / "scripts" / "quality" / "generate_certification.py"
    spec = importlib.util.spec_from_file_location("generate_certification", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _load_collection_module():
    path = ROOT / "scripts" / "quality" / "collect_release_check_evidence.py"
    spec = importlib.util.spec_from_file_location(
        "collect_release_check_evidence", path
    )
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _load_artifact_collection_module():
    path = ROOT / "scripts" / "quality" / "validate_release_artifact_evidence.py"
    spec = importlib.util.spec_from_file_location("release_artifact_evidence", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _load_release_image_aggregator_module():
    path = ROOT / "scripts" / "quality" / "aggregate_release_image_evidence.py"
    spec = importlib.util.spec_from_file_location("release_image_evidence", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _load_verifier_module():
    path = ROOT / "scripts" / "quality" / "verify_certification.py"
    spec = importlib.util.spec_from_file_location("verify_certification", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _step(job: dict[str, Any], name: str) -> dict[str, Any]:
    return next(step for step in job["steps"] if step.get("name") == name)


def _run(
    name: str,
    sha: str,
    check_id: int,
    *,
    status: str = "completed",
    conclusion: str | None = "success",
    workflow_path: str = ".github/workflows/ci.yml",
    event: str = "push",
    head_branch: str = "main",
    app_slug: str = "github-actions",
    repository: str = "egorribun/university_ecosystem",
) -> dict[str, Any]:
    return {
        "id": check_id,
        "name": name,
        "head_sha": sha,
        "status": status,
        "conclusion": conclusion,
        "details_url": f"https://example.test/check-runs/{check_id}",
        "app": {"slug": app_slug},
        "workflow_run": {
            "id": 1000 + check_id,
            "path": workflow_path,
            "event": event,
            "head_branch": head_branch,
            "head_sha": sha,
            "status": "completed",
            "conclusion": "success",
            "run_attempt": 1,
            "repository": repository,
            "job_id": 2000 + check_id,
        },
    }


def _policy(*, allow_safe_skip: bool = False) -> dict[str, Any]:
    second: dict[str, Any] = {
        "name": "Security Gate",
        "category": "security",
        "allowed_conclusions": ["success"],
        "rationale": "Release security boundary.",
    }
    if allow_safe_skip:
        second.update(
            allowed_conclusions=["success", "skipped"],
            safe_to_skip=True,
            skip_reason="Not applicable to this exact push event.",
        )
    return {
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
                        "category": "quality_manifest",
                        "allowed_conclusions": ["success"],
                        "rationale": "Canonical aggregate quality gate.",
                    },
                    {**second, "workflow_path": ".github/workflows/security.yml"},
                ],
            }
        },
    }


def _evidence(sha: str) -> dict[str, Any]:
    return {
        "commit_sha": sha,
        "check_runs": [
            _run("CI Success", sha, 1),
            _run(
                "Security Gate",
                sha,
                2,
                workflow_path=".github/workflows/security.yml",
            ),
        ],
    }


def test_release_collects_every_paginated_check_run_for_exact_sha() -> None:
    workflow = yaml.safe_load(PRODUCER_WORKFLOW.read_text(encoding="utf-8"))
    certify = workflow["jobs"]["certify"]
    collect = _step(certify, "Collect SHA-bound release check evidence")
    script = str(collect["run"])

    assert collect["env"]["RELEASE_SHA"] == "${{ inputs.release-sha }}"
    assert "gh api --paginate --slurp" in script
    assert "commits/$RELEASE_SHA/check-runs?per_page=100&filter=latest" in script
    assert "check-run-pages.json" in script
    assert "scripts/quality/collect_release_check_evidence.py" in script
    assert "--event push_main" in script
    assert '--repository "$GITHUB_REPOSITORY"' in script
    assert '--commit-sha "$RELEASE_SHA"' in script


def test_release_collects_and_validates_every_quality_artifact_page() -> None:
    workflow = yaml.safe_load(PRODUCER_WORKFLOW.read_text(encoding="utf-8"))
    verify = _step(workflow["jobs"]["certify"], "Verify release SHA and quality run")
    script = str(verify["run"])

    assert "gh api --paginate --slurp" in script
    assert "actions/runs/$QUALITY_RUN_ID/artifacts?per_page=100" in script
    assert "quality-artifact-pages.json" in script
    assert "scripts/quality/validate_release_artifact_evidence.py" in script
    assert (
        '--expected-name "quality-evidence-$RELEASE_SHA-attempt-$run_attempt"' in script
    )


def test_artifact_inventory_accepts_complete_multi_page_response() -> None:
    module = _load_artifact_collection_module()
    target = "quality-evidence-" + "a" * 40 + "-attempt-1"
    first_page = {
        "total_count": 101,
        "artifacts": [
            {"id": index + 1, "name": f"optional-{index}", "expired": False}
            for index in range(100)
        ],
    }
    second_page = {
        "total_count": 101,
        "artifacts": [{"id": 101, "name": target, "expired": False}],
    }

    selected = module.validate_artifact_pages(
        [first_page, second_page], expected_name=target
    )

    assert selected["id"] == 101


@pytest.mark.parametrize(
    "pages, message",
    [
        (
            [
                {"total_count": 2, "artifacts": []},
                {"total_count": 1, "artifacts": []},
            ],
            "inconsistent",
        ),
        ([{"total_count": 2, "artifacts": []}], "truncated"),
        ([{"total_count": 1, "artifacts": "invalid"}], "artifacts array"),
    ],
)
def test_artifact_inventory_rejects_malformed_or_incomplete_pagination(
    pages: object, message: str
) -> None:
    module = _load_artifact_collection_module()

    with pytest.raises(ValueError, match=message):
        module.validate_artifact_pages(
            pages, expected_name="quality-evidence-" + "a" * 40 + "-attempt-1"
        )


def test_artifact_inventory_rejects_duplicate_expected_name() -> None:
    module = _load_artifact_collection_module()
    target = "quality-evidence-" + "a" * 40 + "-attempt-1"
    pages = [
        {
            "total_count": 2,
            "artifacts": [
                {"id": 1, "name": target, "expired": False},
                {"id": 2, "name": target, "expired": True},
            ],
        }
    ]

    with pytest.raises(ValueError, match="duplicate"):
        module.validate_artifact_pages(pages, expected_name=target)


def test_artifact_inventory_rejects_wrong_attempt_artifact() -> None:
    module = _load_artifact_collection_module()
    expected = "quality-evidence-" + "a" * 40 + "-attempt-2"
    pages = [
        {
            "total_count": 1,
            "artifacts": [
                {
                    "id": 7,
                    "name": "quality-evidence-" + "a" * 40 + "-attempt-1",
                    "expired": False,
                }
            ],
        }
    ]

    with pytest.raises(ValueError, match="is missing"):
        module.validate_artifact_pages(pages, expected_name=expected)


def _release_image_artifact(
    image_name: str, sha: str, attempt: int, artifact_id: int
) -> dict[str, object]:
    return {
        "id": artifact_id,
        "name": f"image-digest-evidence-{image_name}-{sha}-attempt-{attempt}",
        "expired": False,
    }


def _release_certification_artifact(
    sha: str, attempt: int, artifact_id: int
) -> dict[str, object]:
    return {
        "id": artifact_id,
        "name": f"quality-certification-{sha}-attempt-{attempt}",
        "expired": False,
    }


def _release_artifact_pages(
    artifacts: list[dict[str, object]],
) -> list[dict[str, object]]:
    return [{"total_count": len(artifacts), "artifacts": artifacts}]


def test_release_artifact_cohort_reuses_complete_prior_attempt_for_aggregate_retry() -> (
    None
):
    """An aggregate-only retry consumes the complete successful prior cohort."""

    module = _load_artifact_collection_module()
    sha = "a" * 40
    images = [
        _release_image_artifact(image_name, sha, 1, index)
        for index, image_name in enumerate(
            ("backend", "caddy", "file-processor", "frontend", "gateway", "ws-hub"),
            start=1,
        )
    ]
    pages = _release_artifact_pages(
        [*images, _release_certification_artifact(sha, 1, 7)]
    )

    cohort = module.select_release_artifact_cohort(
        pages,
        expected_repository="egorribun/university_ecosystem",
        expected_sha=sha,
        build_run_id=101,
        consumer_run_attempt=2,
    )

    assert cohort["consumer_run_attempt"] == 2
    assert {
        item["image_name"]: item["producer_run_attempt"] for item in cohort["images"]
    } == {
        "backend": 1,
        "caddy": 1,
        "file-processor": 1,
        "frontend": 1,
        "gateway": 1,
        "ws-hub": 1,
    }
    assert cohort["certification"]["producer_run_attempt"] == 1


def test_release_artifact_cohort_uses_only_the_retried_image_from_new_attempt() -> None:
    """A one-image retry retains the five valid evidence artifacts from attempt one."""

    module = _load_artifact_collection_module()
    sha = "a" * 40
    first_attempt = [
        _release_image_artifact(image_name, sha, 1, index)
        for index, image_name in enumerate(
            ("caddy", "file-processor", "frontend", "gateway", "ws-hub"),
            start=1,
        )
    ]
    pages = _release_artifact_pages(
        [
            *first_attempt,
            _release_certification_artifact(sha, 1, 6),
            _release_image_artifact("backend", sha, 2, 7),
        ]
    )

    cohort = module.select_release_artifact_cohort(
        pages,
        expected_repository="egorribun/university_ecosystem",
        expected_sha=sha,
        build_run_id=101,
        consumer_run_attempt=2,
    )

    assert {
        item["image_name"]: item["producer_run_attempt"] for item in cohort["images"]
    } == {
        "backend": 2,
        "caddy": 1,
        "file-processor": 1,
        "frontend": 1,
        "gateway": 1,
        "ws-hub": 1,
    }
    assert cohort["certification"]["producer_run_attempt"] == 1


@pytest.mark.parametrize(
    ("candidate", "message"),
    [
        (
            _release_image_artifact("backend", "a" * 40, 3, 8),
            "future producer attempt",
        ),
        (
            _release_image_artifact("backend", "b" * 40, 1, 8),
            "foreign source SHA",
        ),
        (
            {
                "id": 8,
                "name": "image-digest-evidence-unknown-" + "a" * 40 + "-attempt-1",
                "expired": False,
            },
            "malformed image evidence artifact candidate",
        ),
        (
            _release_image_artifact("backend", "a" * 40, 1, 8),
            "duplicate image evidence artifact candidate",
        ),
    ],
)
def test_release_artifact_cohort_rejects_untrusted_candidates(
    candidate: dict[str, object], message: str
) -> None:
    module = _load_artifact_collection_module()
    sha = "a" * 40
    complete = [
        _release_image_artifact(image_name, sha, 1, index)
        for index, image_name in enumerate(
            ("backend", "caddy", "file-processor", "frontend", "gateway", "ws-hub"),
            start=1,
        )
    ]
    pages = _release_artifact_pages(
        [*complete, _release_certification_artifact(sha, 1, 7), candidate]
    )

    with pytest.raises(ValueError, match=message):
        module.select_release_artifact_cohort(
            pages,
            expected_repository="egorribun/university_ecosystem",
            expected_sha=sha,
            build_run_id=101,
            consumer_run_attempt=2,
        )


def test_aggregate_records_and_validates_each_selected_producer_attempt(
    tmp_path: Path,
) -> None:
    """Mixed retry evidence is safe only when the manifest binds every producer."""

    module = _load_release_image_aggregator_module()
    sha = "a" * 40
    repository = "egorribun/university_ecosystem"
    quality_contract = ROOT / "quality" / "quality-contract.json"
    check_policy = ROOT / "quality" / "release-required-checks.json"
    evidence_dir = tmp_path / "image-evidence"
    evidence_dir.mkdir()
    attempts = {
        "backend": 2,
        "caddy": 1,
        "file-processor": 1,
        "frontend": 1,
        "gateway": 1,
        "ws-hub": 1,
    }
    images: list[dict[str, object]] = []
    for index, (image_name, attempt) in enumerate(sorted(attempts.items()), start=1):
        digest = f"sha256:{format(index, 'x') * 64}"
        artifact_name = f"image-digest-evidence-{image_name}-{sha}-attempt-{attempt}"
        producer = {
            "repository": repository,
            "workflow_path": ".github/workflows/build-release-images.yml",
            "workflow_ref": (
                f"{repository}/.github/workflows/build-release-images.yml@refs/heads/main"
            ),
            "workflow_sha": sha,
            "source_ref": "refs/heads/main",
            "event": "workflow_dispatch",
            "run_id": 101,
            "run_attempt": attempt,
            "artifact_name": artifact_name,
        }
        payload = {
            "schema_version": 2,
            "image_name": image_name,
            "source_sha": sha,
            "subject_name": f"ghcr.io/{repository}/{image_name}",
            "digest": digest,
            "reference": f"ghcr.io/{repository}/{image_name}@{digest}",
            "signature_verified": True,
            "attestation_verified": True,
            "producer": producer,
            "verification": {
                "trivy_version": "0.75.0",
                "sbom_format": "cyclonedx-json",
                "signature": "cosign-keyless",
                "attestation": "github-build-provenance",
            },
            "build_contract": {
                "canonical_frontend": image_name == "frontend",
                "release_sha": sha,
            },
        }
        (evidence_dir / f"{image_name}.json").write_text(
            json.dumps(payload), encoding="utf-8"
        )
        images.append(
            {
                "image_name": image_name,
                "artifact_id": index,
                "artifact_name": artifact_name,
                "producer_run_attempt": attempt,
            }
        )

    certification = tmp_path / "certification.json"
    certification.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "commit_sha": sha,
                "contract_sha256": hashlib.sha256(
                    quality_contract.read_bytes()
                ).hexdigest(),
                "check_policy_sha256": hashlib.sha256(
                    check_policy.read_bytes()
                ).hexdigest(),
                "check_event": "push_main",
                "record_sha256": "c" * 64,
                "hmac_sha256": "d" * 64,
            }
        ),
        encoding="utf-8",
    )
    certification_artifact = f"quality-certification-{sha}-attempt-1"
    certification_provenance = tmp_path / "certification-provenance.json"
    certification_provenance.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "certification_sha256": hashlib.sha256(
                    certification.read_bytes()
                ).hexdigest(),
                "producer": {
                    "repository": repository,
                    "workflow_path": ".github/workflows/build-release-images.yml",
                    "workflow_ref": (
                        f"{repository}/.github/workflows/"
                        "build-release-images.yml@refs/heads/main"
                    ),
                    "workflow_sha": sha,
                    "source_ref": "refs/heads/main",
                    "event": "workflow_dispatch",
                    "run_id": 101,
                    "run_attempt": 1,
                    "artifact_name": certification_artifact,
                },
                "quality": {
                    "run_id": 99,
                    "run_attempt": 1,
                    "evidence_artifact_name": (f"quality-evidence-{sha}-attempt-1"),
                    "contract_sha256": hashlib.sha256(
                        quality_contract.read_bytes()
                    ).hexdigest(),
                    "check_policy_sha256": hashlib.sha256(
                        check_policy.read_bytes()
                    ).hexdigest(),
                    "check_event": "push_main",
                },
            }
        ),
        encoding="utf-8",
    )
    cohort = tmp_path / "cohort.json"
    cohort.write_text(
        json.dumps(
            {
                "schema_version": 1,
                "repository": repository,
                "source_sha": sha,
                "build_run_id": 101,
                "consumer_run_attempt": 2,
                "images": images,
                "certification": {
                    "artifact_id": 7,
                    "artifact_name": certification_artifact,
                    "producer_run_attempt": 1,
                },
            }
        ),
        encoding="utf-8",
    )

    manifest = module.aggregate_image_evidence(
        evidence_dir,
        expected_repository=repository,
        expected_sha=sha,
        certification_path=certification,
        certification_provenance_path=certification_provenance,
        cohort_path=cohort,
        quality_contract_path=quality_contract,
        check_policy_path=check_policy,
        build_run_id=101,
        build_run_attempt=2,
        quality_run_id=99,
        quality_run_attempt=1,
    )

    assert {
        image["image_name"]: image["producer"]["run_attempt"]
        for image in manifest["images"]
    } == attempts
    backend = json.loads((evidence_dir / "backend.json").read_text(encoding="utf-8"))
    backend["producer"]["artifact_name"] = "image-digest-evidence-backend-mismatch"
    (evidence_dir / "backend.json").write_text(json.dumps(backend), encoding="utf-8")
    with pytest.raises(ValueError, match="producer provenance"):
        module.aggregate_image_evidence(
            evidence_dir,
            expected_repository=repository,
            expected_sha=sha,
            certification_path=certification,
            certification_provenance_path=certification_provenance,
            cohort_path=cohort,
            quality_contract_path=quality_contract,
            check_policy_path=check_policy,
            build_run_id=101,
            build_run_attempt=2,
            quality_run_id=99,
            quality_run_attempt=1,
        )


def test_collector_binds_check_to_exact_actions_run_and_job() -> None:
    module = _load_collection_module()
    sha = "a" * 40
    repository = "egorribun/university_ecosystem"
    check = _run("CI Success", sha, 11)
    check["details_url"] = f"https://github.com/{repository}/actions/runs/21/job/31"
    check.pop("workflow_run")
    responses = {
        f"repos/{repository}/actions/runs/21": {
            "id": 21,
            "path": ".github/workflows/ci.yml",
            "event": "push",
            "head_branch": "main",
            "head_sha": sha,
            "status": "completed",
            "conclusion": "success",
            "run_attempt": 2,
            "repository": {"full_name": repository},
        },
        f"repos/{repository}/actions/jobs/31": {
            "id": 31,
            "run_id": 21,
            "run_attempt": 2,
            "head_sha": sha,
            "check_run_url": f"https://api.github.com/repos/{repository}/check-runs/11",
        },
    }

    evidence = module.collect_evidence(
        [{"total_count": 1, "check_runs": [check]}],
        _policy(),
        event="push_main",
        repository=repository,
        commit_sha=sha,
        fetch_json=responses.__getitem__,
    )

    assert evidence["check_runs"][0]["workflow_run"] == {
        "id": 21,
        "path": ".github/workflows/ci.yml",
        "event": "push",
        "head_branch": "main",
        "head_sha": sha,
        "status": "completed",
        "conclusion": "success",
        "run_attempt": 2,
        "repository": repository,
        "job_id": 31,
    }


@pytest.mark.parametrize(
    "endpoint",
    [
        "file:///etc/passwd",
        "https://evil.example/repos/owner/repo/actions/runs/1",
        "repos/owner/repo/actions/runs/1?token=leak",
        "repos/other/repo/actions/jobs/1",
        "repos/owner/repo/check-runs/1",
    ],
)
def test_github_fetcher_rejects_noncanonical_endpoints(endpoint: str) -> None:
    module = _load_collection_module()

    with pytest.raises(ValueError, match="unsupported GitHub API endpoint"):
        module._github_api_url(endpoint, "owner/repo")


@pytest.mark.parametrize("resource", ["runs", "jobs"])
def test_github_fetcher_accepts_only_canonical_actions_endpoints(resource: str) -> None:
    module = _load_collection_module()
    endpoint = f"repos/owner/repo/actions/{resource}/123"

    assert module._github_api_url(endpoint, "owner/repo") == (
        f"https://api.github.com/{endpoint}"
    )


def test_collector_rejects_job_not_bound_to_check_run() -> None:
    module = _load_collection_module()
    sha = "a" * 40
    repository = "egorribun/university_ecosystem"
    check = _run("CI Success", sha, 11)
    check["details_url"] = f"https://github.com/{repository}/actions/runs/21/job/31"
    check.pop("workflow_run")

    def fetch_json(endpoint: str) -> dict[str, Any]:
        if endpoint.endswith("/runs/21"):
            return {
                "id": 21,
                "path": ".github/workflows/ci.yml",
                "event": "push",
                "head_branch": "main",
                "head_sha": sha,
                "status": "completed",
                "conclusion": "success",
                "run_attempt": 1,
                "repository": {"full_name": repository},
            }
        return {
            "id": 31,
            "run_id": 21,
            "run_attempt": 1,
            "head_sha": sha,
            "check_run_url": f"https://api.github.com/repos/{repository}/check-runs/999",
        }

    with pytest.raises(ValueError, match="not bound to check run"):
        module.collect_evidence(
            [{"total_count": 1, "check_runs": [check]}],
            _policy(),
            event="push_main",
            repository=repository,
            commit_sha=sha,
            fetch_json=fetch_json,
        )


def test_release_certification_is_gated_by_canonical_policy() -> None:
    workflow = yaml.safe_load(PRODUCER_WORKFLOW.read_text(encoding="utf-8"))
    certify = workflow["jobs"]["certify"]
    runtime = _step(certify, "Setup release quality runtime")
    assert str(runtime["uses"]).startswith("astral-sh/setup-uv@")
    install = _step(certify, "Install locked certification dependencies")
    assert "uv sync --frozen --only-group release-certification" in install["run"]
    assert "--no-install-project" in install["run"]
    assert "QUALITY_CERTIFICATION_KEY" not in str(install)
    generate = _step(certify, "Generate quality certification record")
    script = str(generate["run"])

    assert "--check-policy quality/release-required-checks.json" in script
    assert "--check-event push_main" in script
    assert "--checks artifacts/quality/check-runs.json" in script
    assert (
        "uv run --frozen --no-sync --only-group release-certification python" in script
    )
    assert "--with" not in script
    assert generate["env"]["UV_OFFLINE"] == "true"
    verify = _step(certify, "Verify signed certification")
    assert (
        "uv run --frozen --no-sync --only-group release-certification python"
        in verify["run"]
    )
    assert "--with" not in verify["run"]
    assert verify["env"]["UV_OFFLINE"] == "true"
    assert "-m scripts.quality.verify_certification" in verify["run"]
    assert '--expected-commit-sha "$RELEASE_SHA"' in verify["run"]


def test_release_certification_dependency_group_is_lock_pinned() -> None:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    lock = tomllib.loads((ROOT / "uv.lock").read_text(encoding="utf-8"))

    assert project["dependency-groups"]["release-certification"] == [
        "jsonschema==4.25.1"
    ]
    root_package = next(
        package
        for package in lock["package"]
        if package["name"] == "university-ecosystem"
    )
    assert root_package["dev-dependencies"]["release-certification"] == [
        {"name": "jsonschema"}
    ]


def test_semantic_release_waits_for_every_signed_image() -> None:
    workflow = yaml.safe_load(RELEASE_WORKFLOW.read_text(encoding="utf-8"))
    producer = yaml.safe_load(PRODUCER_WORKFLOW.read_text(encoding="utf-8"))

    assert workflow["concurrency"] == {
        "group": "release-main",
        "cancel-in-progress": False,
    }
    assert producer["jobs"]["build"]["needs"] == ["certify"]
    assert set(producer["jobs"]["aggregate-image-provenance"]["needs"]) == {
        "certify",
        "build",
    }
    assert workflow["jobs"]["publish"]["needs"] == ["resolve-images"]
    assert "Release" not in {
        step.get("name")
        for step in producer["jobs"]["aggregate-image-provenance"]["steps"]
    }
    release = _step(workflow["jobs"]["publish"], "Release")
    assert "semantic-release" in release["run"]
    assert release["run"].index("git fetch origin refs/heads/main") < release[
        "run"
    ].index("semantic-release")
    assert 'test "$(git rev-parse origin/main)" = "$RELEASE_SHA"' in release["run"]
    checkout = _step(workflow["jobs"]["publish"], "Checkout certified source")
    assert checkout["with"]["ref"] == "${{ github.sha }}"
    assert "inputs.release-sha" not in str(checkout)
    workflow_text = RELEASE_WORKFLOW.read_text(encoding="utf-8")
    assert (
        workflow_text.count(
            "node node_modules/semantic-release/bin/semantic-release.js"
        )
        == 1
    )
    assert workflow_text.count("secrets.RELEASE_TOKEN") == 1


def test_release_audits_root_toolchain_after_install() -> None:
    """The privileged release toolchain must keep an explicit npm audit gate."""
    workflow = yaml.safe_load(RELEASE_WORKFLOW.read_text(encoding="utf-8"))
    steps = workflow["jobs"]["publish"]["steps"]
    install_index = next(
        index
        for index, step in enumerate(steps)
        if step.get("name") == "Install dependencies"
    )
    audit_index = next(
        index
        for index, step in enumerate(steps)
        if step.get("name") == "Audit release toolchain dependencies"
    )
    assert install_index < audit_index
    audit_step = steps[audit_index]
    assert audit_step["run"] == "npm audit --audit-level=high --json"
    assert "if" not in audit_step
    assert audit_step.get("continue-on-error") is not True
    verify_index = next(
        index
        for index, step in enumerate(steps)
        if step.get("name") == "Verify release toolchain"
    )
    assert audit_index < verify_index


def test_release_jobs_check_out_event_sha_before_trusting_dispatch_inputs() -> None:
    """Privileged release jobs must execute only the workflow event's source.

    ``release-sha`` remains an input for binding promoted artifacts, but it must
    never select the repository revision used by a job with write permissions.
    The checkout and fail-closed assertions therefore precede every script that
    consumes release artifacts or invokes a release tool.
    """

    workflow = yaml.safe_load(RELEASE_WORKFLOW.read_text(encoding="utf-8"))
    expected_guard_fragments = (
        '[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]]',
        'test "$GITHUB_REF" = "refs/heads/main"',
        'test "$RELEASE_SHA" = "$GITHUB_SHA"',
        'test "$RELEASE_SHA" = "$GITHUB_WORKFLOW_SHA"',
        'test "$(git rev-parse HEAD)" = "$RELEASE_SHA"',
        "git fetch origin refs/heads/main:refs/remotes/origin/main --depth=1",
        'test "$(git rev-parse origin/main)" = "$RELEASE_SHA"',
    )

    for job_name, verify_name in (
        (
            "resolve-images",
            "Verify canonical image producer run and artifact inventory",
        ),
        ("publish", "Verify publish source"),
    ):
        job = workflow["jobs"][job_name]
        checkout = _step(job, "Checkout certified source")
        assert checkout["with"]["ref"] == "${{ github.sha }}"
        assert checkout["with"]["persist-credentials"] is False
        assert "inputs.release-sha" not in str(checkout)

        verify = _step(job, verify_name)
        script = str(verify["run"])
        assert verify["env"]["RELEASE_SHA"] == "${{ inputs.release-sha }}"
        assert all(fragment in script for fragment in expected_guard_fragments)

        steps = job["steps"]
        checkout_index = steps.index(checkout)
        verify_index = steps.index(verify)
        assert verify_index == checkout_index + 1
        # No release-side script may run before the source trust boundary is
        # established.  Download actions are checked separately by artifact
        # contract tests and are intentionally after this guard.
        assert all(
            not step.get("run") for step in steps[checkout_index + 1 : verify_index]
        )


def test_canonical_image_pipeline_checks_trusted_source_before_privileged_tools() -> (
    None
):
    """Input SHAs may bind artifacts, but never select executable workflow code."""

    producer = yaml.safe_load(PRODUCER_WORKFLOW.read_text(encoding="utf-8"))
    certify = producer["jobs"]["certify"]
    certify_checkout = _step(certify, "Checkout certified source")
    certify_verify = _step(certify, "Verify trusted source checkout")
    assert certify_checkout["with"]["ref"] == "${{ github.sha }}"
    assert certify_checkout["with"]["persist-credentials"] is False
    assert "inputs.release-sha" not in str(certify_checkout)
    certify_steps = certify["steps"]
    assert (
        certify_steps.index(certify_verify) == certify_steps.index(certify_checkout) + 1
    )
    certify_run = str(certify_verify["run"])
    for fragment in (
        '[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]]',
        'test "$GITHUB_REF" = "refs/heads/main"',
        'test "$RELEASE_SHA" = "$GITHUB_SHA"',
        'test "$RELEASE_SHA" = "$GITHUB_WORKFLOW_SHA"',
        'test "$(git rev-parse HEAD)" = "$RELEASE_SHA"',
        "git fetch origin refs/heads/main:refs/remotes/origin/main --depth=1",
        'test "$(git rev-parse origin/main)" = "$RELEASE_SHA"',
    ):
        assert fragment in certify_run
    assert "gh api" not in certify_run
    setup_index = certify_steps.index(_step(certify, "Setup release quality runtime"))
    assert setup_index > certify_steps.index(certify_verify)
    quality_verify = _step(certify, "Verify release SHA and quality run")
    assert certify_steps.index(quality_verify) > setup_index
    assert '[[ "$QUALITY_RUN_ID" =~ ^[1-9][0-9]*$ ]]' in str(quality_verify["run"])

    aggregate = producer["jobs"]["aggregate-image-provenance"]
    aggregate_checkout = _step(aggregate, "Checkout certified source")
    aggregate_verify = _step(aggregate, "Verify aggregate source")
    assert aggregate_checkout["with"]["ref"] == "${{ github.sha }}"
    assert aggregate_checkout["with"]["persist-credentials"] is False
    assert "inputs.release-sha" not in str(aggregate_checkout)
    aggregate_steps = aggregate["steps"]
    assert aggregate_steps.index(aggregate_verify) == (
        aggregate_steps.index(aggregate_checkout) + 1
    )
    aggregate_run = str(aggregate_verify["run"])
    for fragment in (
        '[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]]',
        'test "$GITHUB_REF" = "refs/heads/main"',
        'test "$RELEASE_SHA" = "$GITHUB_SHA"',
        'test "$RELEASE_SHA" = "$GITHUB_WORKFLOW_SHA"',
        'test "$(git rev-parse HEAD)" = "$RELEASE_SHA"',
        "git fetch origin refs/heads/main:refs/remotes/origin/main --depth=1",
        'test "$(git rev-parse origin/main)" = "$RELEASE_SHA"',
    ):
        assert fragment in aggregate_run


def test_release_image_retry_selects_a_provenance_bound_artifact_cohort() -> None:
    """Retry consumers may reuse only selected same-run producer artifacts."""

    producer = yaml.safe_load(PRODUCER_WORKFLOW.read_text(encoding="utf-8"))
    aggregate = producer["jobs"]["aggregate-image-provenance"]
    selector = _step(aggregate, "Select retry-safe release artifact cohort")
    selector_script = str(selector["run"])

    assert selector["env"]["BUILD_RUN_ATTEMPT"] == "${{ github.run_attempt }}"
    assert selector["env"]["BUILD_RUN_ID"] == "${{ github.run_id }}"
    assert selector["env"]["RELEASE_SHA"] == "${{ inputs.release-sha }}"
    assert "validate_release_artifact_evidence.py" in selector_script
    assert "--select-release-cohort" in selector_script
    assert '--source-sha "$RELEASE_SHA"' in selector_script
    assert '--build-run-id "$BUILD_RUN_ID"' in selector_script
    assert '--consumer-run-attempt "$BUILD_RUN_ATTEMPT"' in selector_script
    assert "selected-release-artifact-cohort.json" in selector_script

    image_download = _step(
        aggregate, "Download selected verified image digest evidence"
    )
    assert image_download["with"]["artifact-ids"] == (
        "${{ steps.select-artifact-cohort.outputs.image-artifact-ids }}"
    )
    assert "pattern" not in image_download["with"]
    certification_download = _step(aggregate, "Download selected signed certification")
    assert certification_download["with"]["artifact-ids"] == (
        "${{ steps.select-artifact-cohort.outputs.certification-artifact-id }}"
    )

    aggregate_step = _step(aggregate, "Aggregate selected release image inventory")
    aggregate_script = str(aggregate_step["run"])
    assert (
        "--cohort artifacts/image-evidence-provenance/selected-release-artifact-cohort.json"
        in aggregate_script
    )
    assert (
        "--certification-provenance artifacts/quality/certification-provenance.json"
        in aggregate_script
    )
    assert "--quality-contract quality/quality-contract.json" in aggregate_script
    assert "--check-policy quality/release-required-checks.json" in aggregate_script

    reusable = yaml.safe_load(
        (ROOT / ".github" / "workflows" / "reusable-build-and-sign.yml").read_text(
            encoding="utf-8"
        )
    )
    evidence = _step(reusable["jobs"]["build"], "Write verified image digest evidence")
    assert evidence["env"]["PRODUCER_WORKFLOW_REF"] == "${{ github.workflow_ref }}"
    assert evidence["env"]["PRODUCER_WORKFLOW_SHA"] == "${{ github.workflow_sha }}"
    assert "artifact_name" in str(evidence["run"])
    assert '"producer"' in str(evidence["run"])


def test_aggregate_reverifies_the_selected_certification_before_aggregation() -> None:
    """Artifact integrity is insufficient without rechecking the certification HMAC."""

    producer = yaml.safe_load(PRODUCER_WORKFLOW.read_text(encoding="utf-8"))
    aggregate = producer["jobs"]["aggregate-image-provenance"]
    certification_download = _step(aggregate, "Download selected signed certification")
    verify = _step(aggregate, "Verify selected signed certification")
    aggregate_step = _step(aggregate, "Aggregate selected release image inventory")

    assert verify["env"] == {
        "QUALITY_CERTIFICATION_KEY": "${{ secrets.QUALITY_CERTIFICATION_KEY }}",
        "RELEASE_SHA": "${{ inputs.release-sha }}",
        "UV_OFFLINE": "true",
    }
    assert "QUALITY_CERTIFICATION_KEY is required" in verify["run"]
    assert (
        "uv run --frozen --no-sync --only-group release-certification python"
        in verify["run"]
    )
    assert "-m scripts.quality.verify_certification" in verify["run"]
    assert "--record artifacts/quality/certification.json" in verify["run"]
    assert '--expected-commit-sha "$RELEASE_SHA"' in verify["run"]
    steps = aggregate["steps"]
    assert (
        steps.index(certification_download)
        < steps.index(verify)
        < steps.index(aggregate_step)
    )


def test_selected_certification_verifier_rejects_tampered_record(
    tmp_path: Path,
) -> None:
    certification = _load_certification_module()
    verifier = _load_verifier_module()
    key = b"release-certification-test-key"
    path = tmp_path / "certification.json"
    record = certification.build_record(
        commit_sha="a" * 40,
        contract_path=ROOT / "quality" / "quality-contract.json",
        report_paths=[],
        check_results={"CI Success": {"conclusion": "success"}},
        known_limitations=[],
        signing_key=key,
        generated_at="2026-08-27T00:00:00Z",
    )
    record["known_limitations"] = ["tampered after signing"]
    path.write_text(json.dumps(record), encoding="utf-8")

    with pytest.raises(ValueError, match="HMAC"):
        verifier.verify_certification(path, expected_commit_sha="a" * 40, key=key)


def test_policy_binds_each_check_to_a_workflow_and_repository() -> None:
    policy = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    event = policy["events"]["push_main"]

    assert event["github_repository"] == "egorribun/university_ecosystem"
    assert event["github_event"] == "push"
    assert event["github_ref"] == "refs/heads/main"
    assert all(
        check["workflow_path"].startswith(".github/workflows/")
        for check in event["required_checks"]
    )


def test_canonical_release_check_policy_is_schema_valid_and_auditable() -> None:
    schema = json.loads(POLICY_SCHEMA_PATH.read_text(encoding="utf-8"))
    policy = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    Draft202012Validator(schema).validate(policy)

    checks = policy["events"]["push_main"]["required_checks"]
    names = [check["name"] for check in checks]
    assert names.count("CI Success") == 1
    assert any(check["category"] == "security" for check in checks)
    assert all(check["rationale"].strip() for check in checks)
    assert all(check["allowed_conclusions"] == ["success"] for check in checks)


def test_canonical_policy_requires_every_codeql_language() -> None:
    codeql = yaml.safe_load(
        (ROOT / ".github" / "workflows" / "codeql.yml").read_text(encoding="utf-8")
    )
    languages = {
        entry["language"]
        for entry in codeql["jobs"]["analyze"]["strategy"]["matrix"]["include"]
    }
    policy = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    names = {
        check["name"] for check in policy["events"]["push_main"]["required_checks"]
    }

    assert {f"Analyze ({language})" for language in languages} <= names


def test_canonical_policy_requires_independent_release_security_gates() -> None:
    independent_gates: set[str] = set()
    for workflow_name, job_name in [
        ("gitleaks.yml", "gitleaks"),
        ("cargo-deny.yml", "cargo-deny"),
        ("checkov.yml", "checkov"),
        ("zizmor.yml", "zizmor"),
    ]:
        workflow = yaml.safe_load(
            (ROOT / ".github" / "workflows" / workflow_name).read_text(encoding="utf-8")
        )
        independent_gates.add(workflow["jobs"][job_name]["name"])
    # The vulnerability gate has an event-specific job: ``vuln-gate`` on push
    # to main and ``vuln-gate-pr`` on pull requests, with distinct names.
    sbom = yaml.safe_load(
        (ROOT / ".github" / "workflows" / "sbom.yml").read_text(encoding="utf-8")
    )
    vuln_gate_by_event = {
        "push_main": sbom["jobs"]["vuln-gate"]["name"],
        "pull_request_main": sbom["jobs"]["vuln-gate-pr"]["name"],
    }

    codeql = yaml.safe_load(
        (ROOT / ".github" / "workflows" / "codeql.yml").read_text(encoding="utf-8")
    )
    codeql_languages = {
        entry["language"]
        for entry in codeql["jobs"]["analyze"]["strategy"]["matrix"]["include"]
    }
    codeql_gates = {f"Analyze ({language})" for language in codeql_languages}

    policy = json.loads(POLICY_PATH.read_text(encoding="utf-8"))
    names_by_event = {
        event: {check["name"] for check in policy["events"][event]["required_checks"]}
        for event in ("push_main", "pull_request_main")
    }
    for event, required_names in names_by_event.items():
        expected = independent_gates | codeql_gates | {vuln_gate_by_event[event]}
        assert expected <= required_names, event

    moved_gates: set[str] = set()
    for workflow_name, job_name in [
        ("trufflehog.yml", "trufflehog"),
        ("sqlmap.yml", "sqlmap"),
    ]:
        workflow = yaml.safe_load(
            (ROOT / ".github" / "workflows" / workflow_name).read_text(encoding="utf-8")
        )
        triggers = workflow.get("on", workflow.get(True, {}))
        assert set(triggers) == {"schedule", "workflow_dispatch"}, workflow_name

        verify_job = workflow["jobs"]["verify-default-branch-dispatch"]
        assert verify_job["if"] == "${{ github.event_name == 'workflow_dispatch' }}"
        guard = next(
            step
            for step in verify_job["steps"]
            if step.get("name") == "Require protected default branch"
        )
        assert guard["env"]["WORKFLOW_REF"] == "${{ github.ref }}"
        assert "refs/heads/main" in guard["run"]
        assert "exit 1" in guard["run"]

        scan_job = workflow["jobs"][job_name]
        assert scan_job["needs"] == "verify-default-branch-dispatch"
        scan_guard = scan_job["if"]
        assert "github.ref == 'refs/heads/main'" in scan_guard
        assert "github.event_name != 'workflow_dispatch'" in scan_guard
        assert "needs.verify-default-branch-dispatch.result == 'success'" in scan_guard
        moved_gates.add(scan_job["name"])

    assert moved_gates.isdisjoint(names_by_event["push_main"])
    assert moved_gates.isdisjoint(names_by_event["pull_request_main"])


def test_validator_accepts_complete_successful_sha_bound_evidence() -> None:
    module = _load_certification_module()
    sha = "a" * 40

    validated = module.validate_required_checks(
        _evidence(sha), _policy(), event="push_main", commit_sha=sha
    )

    assert validated == {
        "CI Success": {
            "id": 1,
            "status": "completed",
            "conclusion": "success",
            "details_url": "https://example.test/check-runs/1",
            "app_slug": "github-actions",
            "workflow_run": _evidence(sha)["check_runs"][0]["workflow_run"],
        },
        "Security Gate": {
            "id": 2,
            "status": "completed",
            "conclusion": "success",
            "details_url": "https://example.test/check-runs/2",
            "app_slug": "github-actions",
            "workflow_run": _evidence(sha)["check_runs"][1]["workflow_run"],
        },
    }


@pytest.mark.parametrize(
    ("mutate", "message"),
    [
        (lambda evidence: evidence.update(commit_sha="b" * 40), "commit SHA"),
        (lambda evidence: evidence["check_runs"].pop(), "Security Gate.*missing"),
        (
            lambda evidence: evidence["check_runs"][0].update(
                status="in_progress", conclusion=None
            ),
            "CI Success.*not completed",
        ),
        (
            lambda evidence: evidence["check_runs"][0].update(conclusion="failure"),
            "CI Success.*failure",
        ),
        (
            lambda evidence: evidence["check_runs"][0].update(conclusion="skipped"),
            "CI Success.*skipped",
        ),
        (
            lambda evidence: evidence["check_runs"].append(
                dict(evidence["check_runs"][0], id=99)
            ),
            "CI Success.*duplicate",
        ),
        (
            lambda evidence: evidence["check_runs"][0].update(head_sha="b" * 40),
            "foreign commit SHA",
        ),
    ],
)
def test_validator_fails_closed_on_untrusted_check_evidence(
    mutate, message: str
) -> None:
    module = _load_certification_module()
    sha = "a" * 40
    evidence = _evidence(sha)
    mutate(evidence)

    with pytest.raises(ValueError, match=message):
        module.validate_required_checks(
            evidence, _policy(), event="push_main", commit_sha=sha
        )


@pytest.mark.parametrize(
    ("mutate", "message"),
    [
        (lambda run: run.update(app={"slug": "third-party"}), "GitHub Actions app"),
        (lambda run: run.pop("workflow_run"), "workflow provenance"),
        (
            lambda run: run["workflow_run"].update(
                path=".github/workflows/nightly.yml"
            ),
            "workflow path",
        ),
        (lambda run: run["workflow_run"].update(event="schedule"), "workflow event"),
        (lambda run: run["workflow_run"].update(head_branch="feature"), "head branch"),
        (
            lambda run: run["workflow_run"].update(head_sha="b" * 40),
            "workflow head SHA",
        ),
        (
            lambda run: run["workflow_run"].update(repository="attacker/fork"),
            "workflow repository",
        ),
        (lambda run: run["workflow_run"].pop("job_id"), "workflow job id"),
    ],
)
def test_validator_rejects_wrong_or_missing_workflow_provenance(
    mutate, message: str
) -> None:
    module = _load_certification_module()
    sha = "a" * 40
    evidence = _evidence(sha)
    mutate(evidence["check_runs"][0])

    with pytest.raises(ValueError, match=message):
        module.validate_required_checks(
            evidence, _policy(), event="push_main", commit_sha=sha
        )


RELEASE_SHA = "a" * 40
RELEASE_REPOSITORY = "egorribun/university_ecosystem"


def _codeql_policy() -> dict[str, Any]:
    return {
        "schema_version": 2,
        "events": {
            "push_main": {
                "github_event": "push",
                "github_ref": "refs/heads/main",
                "github_repository": RELEASE_REPOSITORY,
                "required_checks": [
                    {
                        "name": "Analyze (actions)",
                        "workflow_path": ".github/workflows/codeql.yml",
                        "category": "security",
                        "allowed_conclusions": ["success"],
                        "rationale": "Blocking CodeQL analysis of the release commit.",
                    }
                ],
            }
        },
    }


def _analyze_run(check_id: int, *, run_id: int, **overrides: Any) -> dict[str, Any]:
    """A CodeQL check run shaped like GitHub's, with its resolved run provenance."""
    run = _run(
        "Analyze (actions)",
        RELEASE_SHA,
        check_id,
        workflow_path=".github/workflows/codeql.yml",
        **overrides,
    )
    run["details_url"] = (
        f"https://github.com/{RELEASE_REPOSITORY}/actions/runs/{run_id}/job/{check_id}"
    )
    run["workflow_run"]["id"] = run_id
    run["workflow_run"]["job_id"] = check_id
    return run


def _validate_codeql(*runs: dict[str, Any]) -> dict[str, dict[str, Any]]:
    module = _load_certification_module()
    return module.validate_required_checks(
        {"commit_sha": RELEASE_SHA, "check_runs": list(runs)},
        _codeql_policy(),
        event="push_main",
        commit_sha=RELEASE_SHA,
    )


PUSH_ANALYSIS = (150358029299, 48891237233)
SCHEDULED_ANALYSIS = (150964130673, 49077297489)


@pytest.mark.parametrize("scheduled_first", [False, True])
def test_validator_uses_the_push_run_when_a_scheduled_run_shares_the_check_name(
    scheduled_first: bool,
) -> None:
    push = _analyze_run(PUSH_ANALYSIS[0], run_id=PUSH_ANALYSIS[1])
    scheduled = _analyze_run(
        SCHEDULED_ANALYSIS[0], run_id=SCHEDULED_ANALYSIS[1], event="schedule"
    )
    runs = (scheduled, push) if scheduled_first else (push, scheduled)

    validated = _validate_codeql(*runs)

    assert validated["Analyze (actions)"]["id"] == PUSH_ANALYSIS[0]
    assert validated["Analyze (actions)"]["workflow_run"]["id"] == PUSH_ANALYSIS[1]
    assert validated["Analyze (actions)"]["workflow_run"]["event"] == "push"


def test_validator_still_rejects_two_runs_with_the_trusted_provenance() -> None:
    push = _analyze_run(PUSH_ANALYSIS[0], run_id=PUSH_ANALYSIS[1])
    rerun = _analyze_run(PUSH_ANALYSIS[0] + 1, run_id=PUSH_ANALYSIS[1] + 1)
    scheduled = _analyze_run(
        SCHEDULED_ANALYSIS[0], run_id=SCHEDULED_ANALYSIS[1], event="schedule"
    )

    with pytest.raises(ValueError, match="duplicate ambiguous"):
        _validate_codeql(push, rerun)
    with pytest.raises(ValueError, match="duplicate ambiguous"):
        _validate_codeql(scheduled, push, rerun)


def test_validator_does_not_let_a_scheduled_success_replace_a_failed_push_run() -> None:
    push = _analyze_run(PUSH_ANALYSIS[0], run_id=PUSH_ANALYSIS[1], conclusion="failure")
    scheduled = _analyze_run(
        SCHEDULED_ANALYSIS[0], run_id=SCHEDULED_ANALYSIS[1], event="schedule"
    )

    with pytest.raises(ValueError, match="concluded 'failure'"):
        _validate_codeql(push, scheduled)


def test_validator_rejects_a_lone_scheduled_run() -> None:
    scheduled = _analyze_run(
        SCHEDULED_ANALYSIS[0], run_id=SCHEDULED_ANALYSIS[1], event="schedule"
    )

    with pytest.raises(ValueError, match="wrong workflow event"):
        _validate_codeql(scheduled)


@pytest.mark.parametrize(
    "foreign",
    [
        {"repository": "attacker/university_ecosystem"},
        {"head_branch": "feature/codeql"},
        {"event": "pull_request"},
        {"app_slug": "third-party"},
    ],
    ids=["forked-repository", "other-branch", "pull-request", "other-app"],
)
def test_validator_ignores_same_named_runs_outside_the_policy_provenance(
    foreign: dict[str, str],
) -> None:
    push = _analyze_run(PUSH_ANALYSIS[0], run_id=PUSH_ANALYSIS[1])
    other = _analyze_run(SCHEDULED_ANALYSIS[0], run_id=SCHEDULED_ANALYSIS[1], **foreign)

    validated = _validate_codeql(other, push)

    assert validated["Analyze (actions)"]["id"] == PUSH_ANALYSIS[0]
    with pytest.raises(ValueError, match="no check run from the required workflow"):
        _validate_codeql(
            other,
            _analyze_run(
                PUSH_ANALYSIS[0],
                run_id=PUSH_ANALYSIS[1],
                event="schedule",
            ),
        )


def test_collected_scheduled_and_push_runs_validate_end_to_end() -> None:
    """GitHub lists the scheduled run next to the push run on the branch head."""
    collector = _load_collection_module()
    runs = [
        _analyze_run(SCHEDULED_ANALYSIS[0], run_id=SCHEDULED_ANALYSIS[1]),
        _analyze_run(PUSH_ANALYSIS[0], run_id=PUSH_ANALYSIS[1]),
    ]
    events = {SCHEDULED_ANALYSIS[1]: "schedule", PUSH_ANALYSIS[1]: "push"}
    responses: dict[str, dict[str, Any]] = {}
    for run in runs:
        run.pop("workflow_run")
        match = run["details_url"].rsplit("/actions/runs/", 1)[1].split("/job/")
        run_id, job_id = int(match[0]), int(match[1])
        responses[f"repos/{RELEASE_REPOSITORY}/actions/runs/{run_id}"] = {
            "id": run_id,
            "path": ".github/workflows/codeql.yml",
            "event": events[run_id],
            "head_branch": "main",
            "head_sha": RELEASE_SHA,
            "status": "completed",
            "conclusion": "success",
            "run_attempt": 1,
            "repository": {"full_name": RELEASE_REPOSITORY},
        }
        responses[f"repos/{RELEASE_REPOSITORY}/actions/jobs/{job_id}"] = {
            "id": job_id,
            "run_id": run_id,
            "run_attempt": 1,
            "head_sha": RELEASE_SHA,
            "check_run_url": (
                f"https://api.github.com/repos/{RELEASE_REPOSITORY}/check-runs/{job_id}"
            ),
        }

    evidence = collector.collect_evidence(
        [{"total_count": 2, "check_runs": runs}],
        _codeql_policy(),
        event="push_main",
        repository=RELEASE_REPOSITORY,
        commit_sha=RELEASE_SHA,
        fetch_json=responses.__getitem__,
    )
    validated = _validate_codeql(*evidence["check_runs"])

    assert validated["Analyze (actions)"]["workflow_run"]["id"] == PUSH_ANALYSIS[1]


def test_hmac_verifier_rejects_tampered_certification() -> None:
    module = _load_certification_module()
    key = b"release-certification-test-key"
    record = module.build_record(
        commit_sha="a" * 40,
        contract_path=ROOT / "quality" / "quality-contract.json",
        report_paths=[],
        check_results={"CI Success": {"conclusion": "success"}},
        known_limitations=[],
        signing_key=key,
        generated_at="2026-08-27T00:00:00Z",
    )

    module.verify_record_hmac(record, key)
    record["commit_sha"] = "b" * 40
    with pytest.raises(ValueError, match="HMAC"):
        module.verify_record_hmac(record, key)


def test_on_disk_certification_verifier_checks_sha_and_hmac(tmp_path: Path) -> None:
    certification = _load_certification_module()
    verifier = _load_verifier_module()
    key = b"release-certification-test-key"
    path = tmp_path / "certification.json"
    record = certification.build_record(
        commit_sha="a" * 40,
        contract_path=ROOT / "quality" / "quality-contract.json",
        report_paths=[],
        check_results={"CI Success": {"conclusion": "success"}},
        known_limitations=[],
        signing_key=key,
        generated_at="2026-08-27T00:00:00Z",
    )
    path.write_text(json.dumps(record), encoding="utf-8")

    verifier.verify_certification(path, expected_commit_sha="a" * 40, key=key)
    with pytest.raises(ValueError, match="release commit SHA"):
        verifier.verify_certification(path, expected_commit_sha="b" * 40, key=key)


def test_on_disk_verifier_is_invocable_as_workflow_module() -> None:
    result = subprocess.run(  # noqa: S603 - fixed interpreter and module
        [sys.executable, "-m", "scripts.quality.verify_certification", "--help"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr


def test_validator_allows_skipped_only_when_event_policy_marks_it_safe() -> None:
    module = _load_certification_module()
    sha = "a" * 40
    evidence = _evidence(sha)
    evidence["check_runs"][1]["conclusion"] = "skipped"

    validated = module.validate_required_checks(
        evidence,
        _policy(allow_safe_skip=True),
        event="push_main",
        commit_sha=sha,
    )

    assert validated["Security Gate"]["conclusion"] == "skipped"


def test_validator_rejects_unsafe_or_unexplained_skip_policy() -> None:
    module = _load_certification_module()
    sha = "a" * 40
    evidence = _evidence(sha)
    evidence["check_runs"][1]["conclusion"] = "skipped"
    policy = _policy(allow_safe_skip=True)
    del policy["events"]["push_main"]["required_checks"][1]["skip_reason"]

    with pytest.raises(ValueError, match=r"skip.*safe"):
        module.validate_required_checks(
            evidence, policy, event="push_main", commit_sha=sha
        )


def test_validator_handles_more_than_one_api_page_without_truncation() -> None:
    module = _load_certification_module()
    sha = "a" * 40
    policy = _policy()
    evidence = _evidence(sha)
    evidence["check_runs"].extend(
        _run(f"Optional {index}", sha, index + 10) for index in range(101)
    )

    validated = module.validate_required_checks(
        evidence, policy, event="push_main", commit_sha=sha
    )

    assert set(validated) == {"CI Success", "Security Gate"}
