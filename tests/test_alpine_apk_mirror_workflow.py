"""Contract tests for the workflow that publishes the verified APK mirror."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "alpine-apk-mirror.yml"
IMAGE_DOCKERFILE = ROOT / "containers" / "alpine-apk-mirror" / "Dockerfile"
MANIFEST = ROOT / "quality" / "alpine-apk-mirror.json"
CATALOG = ROOT / "quality" / "ci-check-catalog.json"
UNTRUSTED_FLAG = "--allow-" + "untrusted"
WORKFLOW_TEXT = WORKFLOW_PATH.read_text(encoding="utf-8")
WORKFLOW: dict[str, Any] = yaml.safe_load(WORKFLOW_TEXT)
JOB: dict[str, Any] = WORKFLOW["jobs"]["publish"]
STEPS: list[dict[str, Any]] = JOB["steps"]
FULL_SHA_USE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@[0-9a-f]{40}$")


def _step(name_fragment: str) -> dict[str, Any]:
    matches = [step for step in STEPS if name_fragment in step.get("name", "")]
    assert len(matches) == 1, name_fragment
    return matches[0]


def test_it_runs_only_by_manual_dispatch_on_main() -> None:
    triggers = WORKFLOW[True] if True in WORKFLOW else WORKFLOW["on"]

    assert triggers == {"workflow_dispatch": {}}
    assert JOB["if"] == "${{ github.ref == 'refs/heads/main' }}"
    assert set(triggers) == {"workflow_dispatch"}


def test_it_never_runs_two_publications_at_once() -> None:
    assert WORKFLOW["concurrency"] == {
        "group": "alpine-apk-mirror",
        "cancel-in-progress": False,
    }
    assert JOB["timeout-minutes"] == 30


def test_permissions_are_read_only_except_for_the_publishing_job() -> None:
    assert WORKFLOW["permissions"] == {"contents": "read"}
    assert JOB["permissions"] == {
        "contents": "read",
        "packages": "write",
        "id-token": "write",
        "attestations": "write",
    }


def test_every_action_is_pinned_to_a_full_commit_sha() -> None:
    used = [step["uses"] for step in STEPS if "uses" in step]

    assert len(used) >= 8
    assert all(FULL_SHA_USE.fullmatch(reference) for reference in used), used


def test_checkout_does_not_persist_credentials_and_binds_to_main() -> None:
    checkout = _step("Checkout")
    verify = _step("Verify trusted main source")["run"]

    assert checkout["with"] == {
        "ref": "${{ github.sha }}",
        "persist-credentials": False,
    }
    assert 'test "$GITHUB_REF" = "refs/heads/main"' in verify
    assert 'test "$(git rev-parse origin/main)" = "$GITHUB_SHA"' in verify


def test_the_tool_runs_isolated_and_before_any_registry_credential_exists() -> None:
    names = [step.get("name", "") for step in STEPS]
    fetch = _step("Download and verify the pinned packages")["run"]
    resolve = _step("Validate the manifest and resolve the image")["run"]

    assert "python -I scripts/quality/alpine_apk_mirror.py fetch" in fetch
    assert "--manifest quality/alpine-apk-mirror.json" in fetch
    assert "python -I scripts/quality/alpine_apk_mirror.py validate" in resolve
    assert (
        'test "$image" = "ghcr.io/${GITHUB_REPOSITORY,,}/alpine-apk-mirror"' in resolve
    )
    assert names.index("Download and verify the pinned packages") < next(
        index for index, name in enumerate(names) if name.startswith("Login to GHCR")
    )
    assert names.index("Login to GHCR after the packages were verified") < names.index(
        "Publish the data-only image"
    )


def test_the_published_image_is_built_from_the_verified_directory_only() -> None:
    build = _step("Publish the data-only image")["with"]

    assert build["context"] == "${{ runner.temp }}/alpine-apk-mirror"
    assert build["file"] == "containers/alpine-apk-mirror/Dockerfile"
    assert build["push"] is True
    assert build["platforms"] == "linux/amd64"
    assert build["provenance"] is False and build["sbom"] is False
    fetch_env = _step("Download and verify the pinned packages")["env"]
    assert fetch_env["MIRROR_DIR"] == build["context"]
    assert build["tags"].endswith(":run-${{ github.run_id }}-${{ github.run_attempt }}")


def test_the_image_is_signed_attested_and_verified_against_this_workflow() -> None:
    attest = _step("Attest build provenance")["with"]
    sign = _step("Sign image")
    verify = _step("Verify the signature and the attestation")

    assert attest["subject-digest"] == "${{ steps.build.outputs.digest }}"
    assert attest["push-to-registry"] is True
    assert sign["run"].strip() == 'cosign sign --yes "$IMAGE_REF"'
    assert sign["env"]["IMAGE_REF"].endswith("@${{ steps.build.outputs.digest }}")
    assert (
        '--certificate-identity "https://github.com/${GITHUB_REPOSITORY}'
        '/.github/workflows/alpine-apk-mirror.yml@refs/heads/main"'
    ) in verify["run"]
    assert (
        '--signer-workflow "$GITHUB_REPOSITORY/.github/workflows/alpine-apk-mirror.yml"'
        in verify["run"]
    )


def test_untrusted_package_installs_are_absent_from_the_publishing_path() -> None:
    for text in (
        WORKFLOW_TEXT,
        IMAGE_DOCKERFILE.read_text(encoding="utf-8"),
    ):
        assert UNTRUSTED_FLAG not in text


def test_the_mirror_image_is_data_only_and_unprivileged() -> None:
    lines = [
        line.strip()
        for line in IMAGE_DOCKERFILE.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    ]

    assert lines[0] == "FROM scratch"
    assert "COPY apk/ /apk/" in lines
    assert "COPY manifest.json provenance.json /" in lines
    assert "USER 65534:65534" in lines
    assert "HEALTHCHECK NONE" in lines
    assert not [
        line for line in lines if re.match(r"(?i)(RUN|ADD|CMD|ENTRYPOINT)\b", line)
    ]


def test_the_published_image_name_matches_the_manifest() -> None:
    image = json.loads(MANIFEST.read_text(encoding="utf-8"))["image"]

    assert image == "ghcr.io/egorribun/university_ecosystem/alpine-apk-mirror"
    assert WORKFLOW["name"] == "Alpine APK Mirror"


def test_the_catalog_lists_the_workflow_as_a_manual_main_only_lane() -> None:
    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
    entries = [
        item
        for item in catalog["workflows"]
        if item["path"] == ".github/workflows/alpine-apk-mirror.yml"
    ]

    assert len(entries) == 1
    entry = entries[0]
    assert entry["events"] == [{"event": "workflow_dispatch", "guard": "{}"}]
    job = entry["jobs"]["publish"]
    assert job["profile"] == "manual"
    assert job["guard"] == JOB["if"]
    assert job["expected_timeout_minutes"] == JOB["timeout-minutes"]


@pytest.mark.parametrize("secret_use", ["secrets.", "GH_TOKEN"])
def test_credentials_are_only_given_to_the_steps_that_need_them(
    secret_use: str,
) -> None:
    holders = [step["name"] for step in STEPS if secret_use in yaml.safe_dump(step)]

    expected = {
        "secrets.": ["Login to GHCR after the packages were verified"],
        "GH_TOKEN": ["Verify the signature and the attestation"],
    }
    assert holders == expected[secret_use]
