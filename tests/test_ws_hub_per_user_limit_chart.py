"""Contract tests for the ws-hub per-user connection limit chart env."""

from __future__ import annotations

from tests.test_helm_staging_contract import _render_staging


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
