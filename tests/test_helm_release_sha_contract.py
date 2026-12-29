"""Preserve the canonical 40-hex release contract at the Helm template gate.

Schema bypass below is test-only boundary isolation, not a deployment mode.
SHA-256 Git release support is not part of the current release contract.
"""

from __future__ import annotations

import shutil
import subprocess
from typing import Any

import pytest

from tests.test_helm_staging_contract import (
    _component_resource,
    _render_staging,
)

RELEASE_SHA = "0123456789abcdef" * 2 + "01234567"


@pytest.fixture(params=["staging", "production"])
def release_environment(request: pytest.FixtureRequest) -> str:
    return str(request.param)


@pytest.fixture(params=[False, True], ids=["ordinary-schema", "template-only"])
def isolate_template(request: pytest.FixtureRequest) -> bool:
    return bool(request.param)


def _render_release(
    environment: str,
    image_tag: str,
    *,
    isolate_template: bool,
) -> list[dict[str, Any]]:
    assert shutil.which("helm") is not None, "Actual Helm rendering is required"
    args = [
        "--set-string",
        f"global.environment={environment}",
        "--set-string",
        f"global.imageTag={image_tag}",
    ]
    if environment == "production":
        args.extend(
            (
                "--set-string",
                "ingress.issuer.kind=ClusterIssuer",
                "--set-string",
                "ingress.issuer.name=letsencrypt-prod",
                # Production requires SPIFFE mTLS on internal backend hops.
                "--set",
                "internalHttpMTLS.enabled=true",
            )
        )
    if isolate_template:
        # Exercise the independent template guard without the schema masking it.
        args.append("--skip-schema-validation")
    return _render_staging(*args, release_name="release-sha-contract")


def test_release_renders_matching_40_hex_identity(
    release_environment: str, isolate_template: bool
) -> None:
    resources = _render_release(
        release_environment,
        RELEASE_SHA,
        isolate_template=isolate_template,
    )
    backend = _component_resource(resources, "Deployment", "backend")
    pod = backend["spec"]["template"]

    assert pod["metadata"]["annotations"]["university-ecosystem.io/source-sha"] == (
        RELEASE_SHA
    )


@pytest.mark.parametrize(
    "release_sha",
    [
        pytest.param("a" * 64, id="unsupported-64-hex"),
        pytest.param("mutable-tag", id="malformed"),
    ],
)
def test_release_rejects_unsupported_sha_at_each_validation_boundary(
    release_environment: str, isolate_template: bool, release_sha: str
) -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_release(
            release_environment,
            release_sha,
            isolate_template=isolate_template,
        )

    assert error.value.returncode == 1
    assert "global.imageTag must be" in error.value.stderr


def test_release_rejects_unresolved_placeholder(
    release_environment: str, isolate_template: bool
) -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_release(
            release_environment,
            "REQUIRED_GIT_SHA",
            isolate_template=isolate_template,
        )

    assert error.value.returncode == 1
    assert "unresolved REQUIRED_ marker" in error.value.stderr
