"""The Helm chart can name the single organization (ADR-053) for the API and worker."""

from __future__ import annotations

import subprocess

import pytest

from tests.test_mfa_helm_contract import (
    _base_args,
    _deployment_env,
    _render,
)

TENANT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
_EXISTING_SECRET = ("--set", "applicationSecrets.existingSecret=eso-application-secret")


@pytest.mark.parametrize("component", ["backend", "outbox-worker"])
def test_configured_tenant_reaches_the_api_and_the_outbox_worker(
    component: str,
) -> None:
    resources = _render(
        *_EXISTING_SECRET, "--set-string", f"backend.config.mvpTenantID={TENANT_ID}"
    )

    assert _deployment_env(resources, component)["MVP_TENANT_ID"]["value"] == TENANT_ID


@pytest.mark.parametrize("component", ["backend", "outbox-worker"])
def test_unset_tenant_renders_no_variable(component: str) -> None:
    resources = _render(*_EXISTING_SECRET)

    assert "MVP_TENANT_ID" not in _deployment_env(resources, component)


@pytest.mark.parametrize(
    ("value_path", "component"),
    [("backend.env", "backend"), ("outboxWorker.env", "outbox-worker")],
)
def test_free_form_env_cannot_duplicate_the_tenant_variable(
    value_path: str, component: str
) -> None:
    # `_deployment_env` fails when a container lists a variable twice.
    resources = _render(
        *_EXISTING_SECRET,
        "--set-string",
        f"backend.config.mvpTenantID={TENANT_ID}",
        "--set-string",
        f"{value_path}.MVP_TENANT_ID=injected",
    )

    assert _deployment_env(resources, component)["MVP_TENANT_ID"]["value"] == TENANT_ID


def test_schema_rejects_a_tenant_value_that_is_not_a_uuid() -> None:
    result = subprocess.run(  # noqa: S603 - fixed Helm contract command
        [
            *_base_args(),
            *_EXISTING_SECRET,
            "--set-string",
            "backend.config.mvpTenantID=campus",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )

    assert result.returncode != 0
    assert "mvpTenantID" in result.stderr
