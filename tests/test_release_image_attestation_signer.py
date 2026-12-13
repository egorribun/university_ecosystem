"""Release image verification must authenticate its reusable signer workflow."""

from __future__ import annotations

import shlex
from pathlib import Path
from typing import Any

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
PRODUCER = WORKFLOWS / "build-release-images.yml"
BUILDER = WORKFLOWS / "reusable-build-and-sign.yml"
GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com"
VERIFY_STEPS = [
    (BUILDER, "build", "Verify final signature and attestation"),
    (
        PRODUCER,
        "aggregate-image-provenance",
        "Reverify every immutable image subject",
    ),
]


def _workflow(path: Path) -> dict[str, Any]:
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _step(path: Path, job: str, step_name: str) -> dict[str, Any]:
    steps = _workflow(path)["jobs"][job]["steps"]
    matching_steps = [step for step in steps if step.get("name") == step_name]
    assert len(matching_steps) == 1
    return matching_steps[0]


def _command(path: Path, job: str, step_name: str, program: str) -> list[str]:
    body = str(_step(path, job, step_name)["run"]).replace("\\\n", " ")
    commands = [
        line.strip() for line in body.splitlines() if line.strip().startswith(program)
    ]
    assert len(commands) == 1
    return shlex.split(commands[0])


def _verify_command(path: Path, job: str, step_name: str) -> list[str]:
    return _command(path, job, step_name, "gh attestation verify ")


def _option(command: list[str], flag: str) -> str:
    assert command.count(flag) == 1
    return command[command.index(flag) + 1]


def _expected_signer_identity() -> str:
    """Return the Fulcio SAN of the workflow that actually runs ``cosign sign``."""
    signer_path = BUILDER.relative_to(ROOT).as_posix()
    signing_steps = [
        step
        for step in _workflow(BUILDER)["jobs"]["build"]["steps"]
        if "cosign sign " in str(step.get("run", ""))
    ]
    assert len(signing_steps) == 1
    producer_build = _workflow(PRODUCER)["jobs"]["build"]
    assert producer_build["uses"] == f"./{signer_path}"
    return f"https://github.com/${{GITHUB_REPOSITORY}}/{signer_path}@refs/heads/main"


def _assert_cosign_binds_signer(command: list[str]) -> None:
    assert command[:2] == ["cosign", "verify"]
    assert _option(command, "--certificate-identity") == _expected_signer_identity()
    assert _option(command, "--certificate-oidc-issuer") == GITHUB_OIDC_ISSUER
    assert "--certificate-identity-regexp" not in command
    assert "--certificate-oidc-issuer-regexp" not in command


@pytest.mark.parametrize(("workflow", "job", "step"), VERIFY_STEPS)
def test_image_attestation_verification_binds_the_actual_reusable_signer(
    workflow: Path, job: str, step: str
) -> None:
    producer = _workflow(PRODUCER)
    reusable_ref = producer["jobs"]["build"]["uses"]
    assert reusable_ref == "./.github/workflows/reusable-build-and-sign.yml"
    builder_steps = _workflow(BUILDER)["jobs"]["build"]["steps"]
    attestation_steps = [
        item
        for item in builder_steps
        if item.get("name") == "Attest build provenance for the published digest"
    ]
    assert len(attestation_steps) == 1
    assert attestation_steps[0]["uses"].startswith("actions/attest-build-provenance@")

    command = _verify_command(workflow, job, step)
    assert command.count("--signer-workflow") == 1
    signer = command[command.index("--signer-workflow") + 1]
    assert signer == f"$GITHUB_REPOSITORY/{reusable_ref.removeprefix('./')}"


@pytest.mark.parametrize(("workflow", "job", "step"), VERIFY_STEPS)
def test_cosign_verification_binds_the_reusable_signer_certificate_identity(
    workflow: Path, job: str, step: str
) -> None:
    """Keyless certificates carry ``job_workflow_ref``, i.e. the reusable workflow.

    ``GITHUB_WORKFLOW_REF`` names the calling workflow, so verifying against it
    rejects every correctly signed image.
    """
    run = str(_step(workflow, job, step)["run"])
    assert "GITHUB_WORKFLOW_REF" not in run
    _assert_cosign_binds_signer(_command(workflow, job, step, "cosign verify"))


def test_cosign_signer_identity_contract_rejects_caller_workflow_identity() -> None:
    caller = [
        "cosign",
        "verify",
        "--certificate-identity",
        "https://github.com/${GITHUB_REPOSITORY}/.github/workflows/build-release-images.yml@refs/heads/main",
        "--certificate-oidc-issuer",
        GITHUB_OIDC_ISSUER,
        "ghcr.io/example/image@sha256:" + "0" * 64,
    ]
    with pytest.raises(AssertionError):
        _assert_cosign_binds_signer(caller)

    regexp = [
        "cosign",
        "verify",
        "--certificate-identity",
        _expected_signer_identity(),
        "--certificate-identity-regexp",
        ".*",
        "--certificate-oidc-issuer",
        GITHUB_OIDC_ISSUER,
        "ghcr.io/example/image@sha256:" + "0" * 64,
    ]
    with pytest.raises(AssertionError):
        _assert_cosign_binds_signer(regexp)
