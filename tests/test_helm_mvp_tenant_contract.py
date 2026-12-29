"""Helm contract for the typed single-organization tenant value (ADR-053).

``backend.config.mvpTenantId`` renders ``MVP_TENANT_ID`` with the semantics Docker
Compose and the settings model already give it: an empty value means unset, and
any other value must be a UUID.
"""

from __future__ import annotations

import json
import re
import subprocess
from typing import Any
from uuid import UUID

import pytest
from pydantic import ValidationError

from app.core.config.app_gen import AppGeneralSettings
from tests.test_helm_staging_contract import (
    CHART,
    STAGING_VALUES,
    _render_staging,
    _values,
)

TENANT = "5b1f0c6e-3d84-4a27-9c52-7e0a41d6b3f8"
OTHER_TENANT = "a2c4e6f8-1b3d-4f57-8a9c-0d2e4f6a8b1c"
_POD_KINDS = {"Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob"}
# Production releases need a cluster issuer and SPIFFE mTLS on the internal hops.
_PRODUCTION_OVERRIDES = (
    "--set-string",
    "ingress.issuer.kind=ClusterIssuer",
    "--set-string",
    "ingress.issuer.name=letsencrypt-prod",
    "--set",
    "internalHttpMTLS.enabled=true",
)


def _render(environment: str, *extra: str) -> list[dict[str, Any]]:
    """Render the staging fixture as the given release environment."""
    overrides = _PRODUCTION_OVERRIDES if environment == "production" else ()
    return _render_staging(
        "--set-string",
        f"global.environment={environment}",
        *overrides,
        *extra,
        release_name=f"{environment}-mvp-tenant",
    )


def _pod_spec(resource: dict[str, Any]) -> dict[str, Any]:
    if resource["kind"] == "CronJob":
        return resource["spec"]["jobTemplate"]["spec"]["template"]["spec"]
    return resource["spec"]["template"]["spec"]


def _tenant_env(resources: list[dict[str, Any]]) -> dict[tuple[str, str], list[Any]]:
    """Map every workload that renders MVP_TENANT_ID to the values it renders."""
    found: dict[tuple[str, str], list[Any]] = {}
    for resource in resources:
        if resource["kind"] not in _POD_KINDS:
            continue
        metadata = resource["metadata"]
        component = metadata.get("labels", {}).get(
            "app.kubernetes.io/component", metadata["name"]
        )
        pod = _pod_spec(resource)
        for container in (*pod.get("initContainers", []), *pod["containers"]):
            values = [
                item.get("value")
                for item in container.get("env", [])
                if item.get("name") == "MVP_TENANT_ID"
            ]
            if values:
                found.setdefault((resource["kind"], component), []).extend(values)
    return found


def _tenant_schema() -> dict[str, Any]:
    schema = json.loads((CHART / "values.schema.json").read_text(encoding="utf-8"))
    return schema["properties"]["backend"]["properties"]["config"]["properties"][
        "mvpTenantId"
    ]


def test_mvp_tenant_is_unset_in_the_chart_defaults_and_staging() -> None:
    """Blank means unset, as in `.env.example`: no tenant is rendered anywhere."""
    assert _values(CHART / "values.yaml")["backend"]["config"]["mvpTenantId"] == ""
    assert "mvpTenantId" not in _values(STAGING_VALUES)["backend"]["config"]
    assert _tenant_env(_render_staging(release_name="mvp-tenant-unset")) == {}
    explicit_blank = _render(
        "production", "--set-string", "backend.config.mvpTenantId="
    )
    assert _tenant_env(explicit_blank) == {}


@pytest.mark.parametrize("environment", ["development", "staging", "production"])
def test_mvp_tenant_renders_on_the_backend_and_both_workers_only(
    environment: str,
) -> None:
    resources = _render(
        environment, "--set-string", f"backend.config.mvpTenantId={TENANT}"
    )
    assert _tenant_env(resources) == {
        ("Deployment", "backend"): [TENANT],
        ("Deployment", "outbox-worker"): [TENANT],
        ("Deployment", "notifications-worker"): [TENANT],
    }


def test_mvp_tenant_has_one_typed_source() -> None:
    # Inline workload env can neither shadow nor duplicate the typed chart value.
    inline = (
        "--set-string",
        f"backend.env.MVP_TENANT_ID={OTHER_TENANT}",
        "--set-string",
        f"outboxWorker.env.MVP_TENANT_ID={OTHER_TENANT}",
        "--set-string",
        f"notificationsWorker.env.MVP_TENANT_ID={OTHER_TENANT}",
    )
    typed = _render(
        "development", "--set-string", f"backend.config.mvpTenantId={TENANT}", *inline
    )
    assert _tenant_env(typed) == {
        ("Deployment", "backend"): [TENANT],
        ("Deployment", "outbox-worker"): [TENANT],
        ("Deployment", "notifications-worker"): [TENANT],
    }
    # The reserved name stays unrendered when the typed value is empty.
    assert _tenant_env(_render("development", *inline)) == {}


@pytest.mark.parametrize(
    "value",
    [
        "university",
        "not-a-uuid",
        "123",
        "0" * 31,
        "0" * 32,
        " ",
        TENANT[:-1],
        TENANT + "0",
    ],
)
def test_mvp_tenant_rejects_anything_that_is_not_a_uuid(value: str) -> None:
    with pytest.raises(subprocess.CalledProcessError) as rejected:
        _render("development", "--set-string", f"backend.config.mvpTenantId={value}")
    assert "mvpTenantId" in rejected.value.stderr


@pytest.mark.parametrize(
    "value", [TENANT, TENANT.upper(), "00000000-0000-0000-0000-000000000000"]
)
def test_mvp_tenant_accepts_a_canonical_uuid(value: str) -> None:
    resources = _render(
        "development", "--set-string", f"backend.config.mvpTenantId={value}"
    )
    assert _tenant_env(resources)[("Deployment", "backend")] == [value]


def test_mvp_tenant_schema_never_accepts_more_than_the_settings_model() -> None:
    """The chart is a validated subset of `MVP_TENANT_ID` in the settings model."""
    schema = _tenant_schema()
    assert schema["type"] == "string"
    pattern = re.compile(schema["pattern"])
    candidates = [
        "",
        TENANT,
        TENANT.upper(),
        TENANT.replace("-", ""),
        f"{{{TENANT}}}",
        f"urn:uuid:{TENANT}",
        " ",
        "\t\n",
        "university",
        "not-a-uuid",
        "123",
        "0" * 31,
        "0" * 32,
        TENANT[:-1],
        TENANT + "0",
        TENANT + "\n",
    ]
    for value in candidates:
        try:
            parsed = AppGeneralSettings(
                environment="testing", mvp_tenant_id=value
            ).mvp_tenant_id
        except ValidationError:
            # Everything the application refuses at startup is refused by the chart.
            assert pattern.fullmatch(value) is None, value
            continue
        if pattern.fullmatch(value) is not None:
            # An accepted value is blank (unset) or exactly the UUID that was given.
            assert parsed is None if value == "" else parsed == UUID(value), value
    # Blank means unset in both; a canonical UUID is accepted by both.
    assert pattern.fullmatch("") is not None
    assert pattern.fullmatch(TENANT) is not None
    assert pattern.fullmatch(TENANT.upper()) is not None
    blank = AppGeneralSettings(environment="testing", mvp_tenant_id="")
    assert blank.mvp_tenant_id is None


def test_configuration_reference_mvp_tenant_row_names_both_workers() -> None:
    lines = (
        (CHART.parents[1] / "CONFIGURATION.md").read_text(encoding="utf-8").splitlines()
    )
    (row,) = [line for line in lines if line.startswith("| `MVP_TENANT_ID` |")]

    assert (
        "The Helm chart renders it for the backend and both workers from "
        "`backend.config.mvpTenantId`"
    ) in row
    assert "for the backend and the outbox worker" not in row
