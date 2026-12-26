"""Chart settings that break or widen a running release."""

from __future__ import annotations

import subprocess
from typing import Any

import pytest
import yaml

from tests.test_helm_network_egress_guards import _rendered
from tests.test_helm_staging_contract import ROOT, _render_staging

STATIC_DIR = "/app/app/static"
MTLS = ("--set", "internalHttpMTLS.enabled=true")


def _policy(resources: list[dict[str, Any]], suffix: str) -> dict[str, Any]:
    (found,) = [
        item
        for item in resources
        if item["kind"] == "NetworkPolicy" and item["metadata"]["name"].endswith(suffix)
    ]
    return found


def _backend_volumes(resources: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    (deployment,) = [
        item
        for item in resources
        if item["kind"] == "Deployment"
        and item["metadata"]["name"].endswith("-backend")
    ]
    spec = deployment["spec"]["template"]["spec"]
    (container,) = spec["containers"]
    volumes = {volume["name"]: volume for volume in spec["volumes"]}
    return {
        mount["mountPath"]: volumes[mount["name"]]
        for mount in container["volumeMounts"]
    }


def test_the_file_processor_port_is_fixed() -> None:
    # The service listens on 50051 whatever the chart says, and the gateway and
    # the NetworkPolicies dial it there.
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_staging("--set", "fileProcessor.service.port=50052")

    assert "fileProcessor" in error.value.stderr
    assert "50051" in error.value.stderr


def test_static_storage_has_a_writable_directory() -> None:
    mounts = _backend_volumes(
        _rendered("--set-string", "backend.config.storageBackend=static")
    )

    assert "emptyDir" in mounts[STATIC_DIR]


def test_object_storage_mounts_nothing_over_the_static_directory() -> None:
    assert STATIC_DIR not in _backend_volumes(_render_staging())


def test_the_backend_image_creates_the_static_directory() -> None:
    # The application creates it at import; the Helm root filesystem is read-only.
    dockerfile = (ROOT / "backend.Dockerfile").read_text(encoding="utf-8")

    assert f"RUN mkdir -p /app/cache {STATIC_DIR} " in dockerfile


@pytest.mark.parametrize("mtls", [(), MTLS], ids=["plain", "mtls"])
def test_every_database_rule_names_its_peer(mtls: tuple[str, ...]) -> None:
    open_ended = [
        item["metadata"]["name"]
        for item in _render_staging(*mtls)
        if item["kind"] == "NetworkPolicy"
        for rule in item["spec"].get("egress", [])
        if 5432 in [port["port"] for port in rule.get("ports", [])]
        and rule.get("to")
        != [{"podSelector": {"matchLabels": {"app.kubernetes.io/name": "postgresql"}}}]
    ]

    assert open_ended == []


def _ingress_controller_rules(resources: list[dict[str, Any]]) -> list[Any]:
    values = yaml.safe_load(
        (ROOT / "charts/university-ecosystem/values.yaml").read_text("utf-8")
    )
    controllers = [
        values["networkPolicy"]["ingressController"]["podSelector"],
        values["gatewayApi"]["networkPolicy"]["podSelector"],
    ]
    return [
        rule
        for rule in _policy(resources, "-backend-policy")["spec"]["ingress"]
        for peer in rule.get("from", [])
        if peer.get("podSelector", {}).get("matchLabels") in controllers
    ]


def test_without_mtls_the_edge_controller_reaches_the_backend() -> None:
    assert _ingress_controller_rules(_render_staging()) != []


def test_with_mtls_no_edge_controller_reaches_the_backend() -> None:
    # Its two public routes go to the gateway, and the listener refuses a caller
    # without a SPIFFE certificate.
    assert _ingress_controller_rules(_render_staging(*MTLS)) == []
