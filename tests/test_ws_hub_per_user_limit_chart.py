"""Contract tests for the ws-hub per-user connection limit chart env."""

from __future__ import annotations

import json
import shutil
from collections.abc import Mapping, Sequence
from pathlib import Path

from tests.test_helm_staging_contract import CHART, _render_staging


def _ws_hub_max_connections_env(
    resources: Sequence[Mapping[str, object]],
) -> list[dict[str, object]]:
    """Return the per-user connection limit env entries from ws-hub."""
    deployments: list[Mapping[str, object]] = []
    for resource in resources:
        if resource.get("kind") != "Deployment":
            continue
        metadata = resource.get("metadata")
        if isinstance(metadata, Mapping) and str(metadata.get("name", "")).endswith(
            "-ws-hub"
        ):
            deployments.append(resource)
    assert len(deployments) == 1

    spec = deployments[0]["spec"]
    assert isinstance(spec, Mapping)
    template = spec["template"]
    assert isinstance(template, Mapping)
    pod_spec = template["spec"]
    assert isinstance(pod_spec, Mapping)
    containers = pod_spec["containers"]
    assert isinstance(containers, list)

    ws_hub_container = next(
        container
        for container in containers
        if isinstance(container, Mapping) and container.get("name") == "ws-hub"
    )
    env = ws_hub_container["env"]
    assert isinstance(env, list)
    env_entries: list[dict[str, object]] = []
    for item in env:
        if (
            isinstance(item, Mapping)
            and item.get("name") == "WS_HUB_MAX_CONNECTIONS_PER_USER"
        ):
            assert all(isinstance(key, str) for key in item)
            env_entries.append(dict(item))
    return env_entries


def test_staging_ws_hub_sets_max_connections_per_user_env() -> None:
    """Staging ws-hub deployment sets the per-user connection limit env var."""
    resources = _render_staging(release_name="ws-hub-per-user-limit-contract")
    deployments = [
        resource
        for resource in resources
        if resource.get("kind") == "Deployment"
        and str(resource.get("metadata", {}).get("name", "")).endswith("-ws-hub")
    ]
    assert len(deployments) == 1

    containers = deployments[0]["spec"]["template"]["spec"]["containers"]
    ws_hub_container = next(
        container for container in containers if container.get("name") == "ws-hub"
    )
    env_entries = [
        item
        for item in ws_hub_container["env"]
        if item.get("name") == "WS_HUB_MAX_CONNECTIONS_PER_USER"
    ]
    assert env_entries == [
        {
            "name": "WS_HUB_MAX_CONNECTIONS_PER_USER",
            "value": "20",
        }
    ]


def test_ws_hub_preserves_zero_and_explicit_max_connections_per_user(
    tmp_path: Path,
) -> None:
    """Chart preserves zero and explicit positive per-user connection limits."""
    temp_chart = tmp_path / "university-ecosystem"
    shutil.copytree(CHART, temp_chart)

    schema_path = temp_chart / "values.schema.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    schema["properties"]["wsHub"]["properties"]["config"]["properties"][
        "maxConnectionsPerUser"
    ] = {"type": "integer", "minimum": 0}
    schema_path.write_text(json.dumps(schema), encoding="utf-8")

    zero_resources = _render_staging(
        "--set",
        "wsHub.config.maxConnectionsPerUser=0",
        release_name="ws-hub-limit-zero",
        chart_path=temp_chart,
    )
    assert _ws_hub_max_connections_env(zero_resources) == [
        {
            "name": "WS_HUB_MAX_CONNECTIONS_PER_USER",
            "value": "0",
        }
    ]

    explicit_resources = _render_staging(
        "--set",
        "wsHub.config.maxConnectionsPerUser=7",
        release_name="ws-hub-limit-seven",
        chart_path=temp_chart,
    )
    assert _ws_hub_max_connections_env(explicit_resources) == [
        {
            "name": "WS_HUB_MAX_CONNECTIONS_PER_USER",
            "value": "7",
        }
    ]
