"""Helm render contracts for backend and outbox-worker metrics listeners."""

from __future__ import annotations

import ipaddress
import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
import yaml

from tests.test_helm_network_egress_guards import _render as _render_dev
from tests.test_helm_staging_contract import _render_staging

ROOT = Path(__file__).resolve().parents[1]
VALUES_PATH = ROOT / "charts" / "university-ecosystem" / "values.yaml"
STAGING_VALUES_PATH = ROOT / "charts" / "university-ecosystem" / "values-staging.yaml"
RELEASE = "metrics-contract"
DEFAULT_BACKEND_METRICS_PORT = 9104
DEFAULT_OUTBOX_METRICS_PORT = 9105
CUSTOM_BACKEND_METRICS_PORT = 9114
CUSTOM_OUTBOX_METRICS_PORT = 9115
BACKEND_SERVICE_PORT = 8000
EXPECTED_ALL_INTERFACES_HOST = str(ipaddress.IPv4Address(0))


def _values_yaml() -> dict[str, Any]:
    data = yaml.safe_load(VALUES_PATH.read_text(encoding="utf-8"))
    assert isinstance(data, dict)
    return data


def _dev_result(*extra: str) -> subprocess.CompletedProcess[str]:
    return _render_dev("--set", "fileProcessor.enabled=false", *extra, release=RELEASE)


def _render(environment: str, *extra: str) -> list[dict[str, Any]]:
    if environment == "staging":
        return _render_staging(*extra, release_name=RELEASE)
    result = _dev_result(*extra)
    assert result.returncode == 0, result.stderr
    return [
        item for item in yaml.safe_load_all(result.stdout) if isinstance(item, dict)
    ]


def _deployment(resources: list[dict[str, Any]], component: str) -> dict[str, Any]:
    matches = [
        item
        for item in resources
        if item.get("kind") == "Deployment"
        and item["metadata"].get("labels", {}).get("app.kubernetes.io/component")
        == component
    ]
    assert len(matches) == 1, component
    return matches[0]


def _hpa(resources: list[dict[str, Any]], component: str) -> dict[str, Any]:
    matches = [
        item
        for item in resources
        if item.get("kind") == "HorizontalPodAutoscaler"
        and item["metadata"].get("labels", {}).get("app.kubernetes.io/component")
        == component
    ]
    assert len(matches) == 1, component
    return matches[0]


def _container(deployment: dict[str, Any], name: str) -> dict[str, Any]:
    matches = [
        item
        for item in deployment["spec"]["template"]["spec"]["containers"]
        if item["name"] == name
    ]
    assert len(matches) == 1, name
    return matches[0]


def _policy(resources: list[dict[str, Any]], component: str) -> dict[str, Any]:
    name = f"{RELEASE}-{component}-policy"
    matches = [
        item
        for item in resources
        if item.get("kind") == "NetworkPolicy" and item["metadata"]["name"] == name
    ]
    assert len(matches) == 1, name
    return matches[0]


def _env(container: dict[str, Any]) -> dict[str, Any]:
    entries = container.get("env", [])
    names = [entry["name"] for entry in entries]
    assert len(names) == len(set(names)), "duplicate environment names"
    return {entry["name"]: entry.get("value") for entry in entries}


def _prometheus_peer(selectors: dict[str, dict[str, str]]) -> dict[str, Any]:
    return {
        "namespaceSelector": {"matchLabels": selectors["namespaceSelector"]},
        "podSelector": {"matchLabels": selectors["podSelector"]},
    }


def _matching_ingress_rules(
    policy: dict[str, Any], peer: dict[str, Any]
) -> list[dict[str, Any]]:
    return [
        rule
        for rule in policy["spec"].get("ingress", [])
        if peer in rule.get("from", [])
    ]


def _assert_no_service_exposes_ports(
    resources: list[dict[str, Any]], ports: set[int]
) -> None:
    for item in resources:
        if item.get("kind") != "Service":
            continue
        for entry in item.get("spec", {}).get("ports", []):
            assert entry.get("port") not in ports, item["metadata"]["name"]
            assert entry.get("targetPort") not in ports, item["metadata"]["name"]


def _assert_metrics_port_and_annotations(
    deployment: dict[str, Any], container: dict[str, Any], port: int
) -> None:
    metrics_ports = [
        entry for entry in container.get("ports", []) if entry.get("name") == "metrics"
    ]
    assert len(metrics_ports) == 1
    assert metrics_ports[0]["containerPort"] == port
    assert metrics_ports[0].get("protocol", "TCP") == "TCP"

    annotations = deployment["spec"]["template"]["metadata"].get("annotations", {})
    assert annotations.get("prometheus.io/scrape") == "true"
    assert annotations.get("prometheus.io/port") == str(port)
    assert annotations.get("prometheus.io/path") == "/metrics"


def _assert_single_gunicorn_worker(container: dict[str, Any]) -> None:
    args = container["args"]
    worker_flags = [index for index, token in enumerate(args) if token == "--workers"]
    assert len(worker_flags) == 1
    assert args[worker_flags[0] + 1] == "1"


def _assert_prometheus_policies(
    resources: list[dict[str, Any]],
    peer: dict[str, Any],
    backend_port: int,
    outbox_port: int,
) -> None:
    backend_policy = _policy(resources, "backend")
    assert _matching_ingress_rules(backend_policy, peer) == [
        {"from": [peer], "ports": [{"protocol": "TCP", "port": backend_port}]}
    ]
    namespace_labels = peer["namespaceSelector"]["matchLabels"]
    for rule in backend_policy["spec"].get("ingress", []):
        admits_prometheus_namespace = any(
            entry.get("namespaceSelector", {}).get("matchLabels") == namespace_labels
            for entry in rule.get("from", [])
        )
        if admits_prometheus_namespace:
            assert all(
                port.get("port") != BACKEND_SERVICE_PORT
                for port in rule.get("ports", [])
            )

    outbox_policy = _policy(resources, "outbox-worker")
    assert outbox_policy["spec"]["ingress"] == [
        {"from": [peer], "ports": [{"protocol": "TCP", "port": outbox_port}]}
    ]


@pytest.mark.parametrize("environment", ["staging", "development"])
def test_default_metrics_listeners_and_policies(environment: str) -> None:
    resources = _render(environment)
    expected_peer = _prometheus_peer(_values_yaml()["networkPolicy"]["prometheus"])

    backend = _deployment(resources, "backend")
    backend_container = _container(backend, "backend")
    _assert_metrics_port_and_annotations(
        backend, backend_container, DEFAULT_BACKEND_METRICS_PORT
    )
    backend_env = _env(backend_container)
    assert backend_env["BACKEND_METRICS_HOST"] == EXPECTED_ALL_INTERFACES_HOST
    assert backend_env["BACKEND_METRICS_PORT"] == str(DEFAULT_BACKEND_METRICS_PORT)
    _assert_single_gunicorn_worker(backend_container)

    outbox = _deployment(resources, "outbox-worker")
    outbox_container = _container(outbox, "outbox-worker")
    _assert_metrics_port_and_annotations(
        outbox, outbox_container, DEFAULT_OUTBOX_METRICS_PORT
    )
    outbox_env = _env(outbox_container)
    assert outbox_env["OUTBOX_WORKER_METRICS_HOST"] == EXPECTED_ALL_INTERFACES_HOST
    assert outbox_env["OUTBOX_WORKER_METRICS_PORT"] == str(DEFAULT_OUTBOX_METRICS_PORT)

    _assert_no_service_exposes_ports(
        resources, {DEFAULT_BACKEND_METRICS_PORT, DEFAULT_OUTBOX_METRICS_PORT}
    )
    _assert_prometheus_policies(
        resources,
        expected_peer,
        DEFAULT_BACKEND_METRICS_PORT,
        DEFAULT_OUTBOX_METRICS_PORT,
    )


@pytest.mark.parametrize("environment", ["staging", "development"])
def test_custom_metrics_ports_update_workloads_and_policies(environment: str) -> None:
    resources = _render(
        environment,
        "--set",
        f"backend.metrics.port={CUSTOM_BACKEND_METRICS_PORT}",
        "--set",
        f"outboxWorker.metrics.port={CUSTOM_OUTBOX_METRICS_PORT}",
    )
    expected_peer = _prometheus_peer(_values_yaml()["networkPolicy"]["prometheus"])

    backend = _deployment(resources, "backend")
    backend_container = _container(backend, "backend")
    _assert_metrics_port_and_annotations(
        backend, backend_container, CUSTOM_BACKEND_METRICS_PORT
    )
    backend_env = _env(backend_container)
    assert backend_env["BACKEND_METRICS_HOST"] == EXPECTED_ALL_INTERFACES_HOST
    assert backend_env["BACKEND_METRICS_PORT"] == str(CUSTOM_BACKEND_METRICS_PORT)

    outbox = _deployment(resources, "outbox-worker")
    outbox_container = _container(outbox, "outbox-worker")
    _assert_metrics_port_and_annotations(
        outbox, outbox_container, CUSTOM_OUTBOX_METRICS_PORT
    )
    outbox_env = _env(outbox_container)
    assert outbox_env["OUTBOX_WORKER_METRICS_HOST"] == EXPECTED_ALL_INTERFACES_HOST
    assert outbox_env["OUTBOX_WORKER_METRICS_PORT"] == str(CUSTOM_OUTBOX_METRICS_PORT)

    _assert_no_service_exposes_ports(
        resources, {CUSTOM_BACKEND_METRICS_PORT, CUSTOM_OUTBOX_METRICS_PORT}
    )
    _assert_prometheus_policies(
        resources,
        expected_peer,
        CUSTOM_BACKEND_METRICS_PORT,
        CUSTOM_OUTBOX_METRICS_PORT,
    )


@pytest.mark.parametrize("environment", ["staging", "development"])
def test_null_metrics_ports_disable_listeners_and_policies(environment: str) -> None:
    resources = _render(
        environment,
        "--set",
        "backend.metrics.port=null",
        "--set",
        "outboxWorker.metrics.port=null",
    )
    expected_peer = _prometheus_peer(_values_yaml()["networkPolicy"]["prometheus"])
    namespace_labels = expected_peer["namespaceSelector"]["matchLabels"]

    for component, env_prefix in (
        ("backend", "BACKEND_METRICS_"),
        ("outbox-worker", "OUTBOX_WORKER_METRICS_"),
    ):
        deployment = _deployment(resources, component)
        container = _container(deployment, component)
        assert not [
            entry
            for entry in container.get("ports", [])
            if entry.get("name") == "metrics"
        ]
        annotations = deployment["spec"]["template"]["metadata"].get("annotations", {})
        assert not any(key.startswith("prometheus.io/") for key in annotations)
        assert not any(key.startswith(env_prefix) for key in _env(container))

    backend_policy = _policy(resources, "backend")
    assert _matching_ingress_rules(backend_policy, expected_peer) == []
    assert not any(
        entry.get("namespaceSelector", {}).get("matchLabels") == namespace_labels
        for rule in backend_policy["spec"].get("ingress", [])
        for entry in rule.get("from", [])
    )

    outbox_policy = _policy(resources, "outbox-worker")
    assert outbox_policy["spec"]["ingress"] == []


def test_values_metrics_sections_have_no_enabled_toggle() -> None:
    values = _values_yaml()
    for section in ("backend", "outboxWorker"):
        metrics = values[section]["metrics"]
        assert isinstance(metrics, dict)
        assert "enabled" not in metrics


def test_custom_prometheus_selectors_propagate_to_policies() -> None:
    custom_selectors = {
        "namespaceSelector": {
            "kubernetes.io/metadata.name": "observability",
            "team": "platform",
        },
        "podSelector": {
            "app.kubernetes.io/name": "metrics-agent",
            "role": "scraper",
        },
    }
    resources = _render(
        "development",
        "--set-json",
        "networkPolicy.prometheus.namespaceSelector="
        f"{json.dumps(custom_selectors['namespaceSelector'])}",
        "--set-json",
        "networkPolicy.prometheus.podSelector="
        f"{json.dumps(custom_selectors['podSelector'])}",
    )
    default_peer = _prometheus_peer(_values_yaml()["networkPolicy"]["prometheus"])
    custom_peer = _prometheus_peer(custom_selectors)

    _assert_prometheus_policies(
        resources,
        custom_peer,
        DEFAULT_BACKEND_METRICS_PORT,
        DEFAULT_OUTBOX_METRICS_PORT,
    )
    assert _matching_ingress_rules(_policy(resources, "backend"), default_peer) == []
    assert (
        _matching_ingress_rules(_policy(resources, "outbox-worker"), default_peer) == []
    )


@pytest.mark.parametrize(
    "unset_override",
    [
        (
            r"networkPolicy.prometheus.namespaceSelector"
            r".kubernetes\.io/metadata\.name=null"
        ),
        r"networkPolicy.prometheus.podSelector.app\.kubernetes\.io/name=null",
    ],
    ids=["namespaceSelector", "podSelector"],
)
def test_empty_prometheus_selector_fails_render(unset_override: str) -> None:
    result = _dev_result("--set", unset_override)
    assert result.returncode != 0
    assert "prometheus" in result.stderr.lower()


@pytest.mark.parametrize(
    ("value_path", "port"),
    [
        ("backend.metrics.port", BACKEND_SERVICE_PORT),
        ("backend.metrics.port", -1),
        ("backend.metrics.port", 65536),
        ("outboxWorker.metrics.port", 0),
        ("outboxWorker.metrics.port", -1),
    ],
)
def test_invalid_metrics_port_fails_render(value_path: str, port: int) -> None:
    result = _dev_result("--set", f"{value_path}={port}")
    assert result.returncode != 0
    assert "port" in result.stderr.lower()


@pytest.mark.parametrize(
    ("value_path", "env_name"),
    [
        ("backend.env", "BACKEND_METRICS_HOST"),
        ("backend.env", "BACKEND_METRICS_PORT"),
        ("outboxWorker.env", "OUTBOX_WORKER_METRICS_HOST"),
        ("outboxWorker.env", "OUTBOX_WORKER_METRICS_PORT"),
    ],
)
def test_reserved_metrics_env_override_fails_render(
    value_path: str, env_name: str
) -> None:
    result = _dev_result("--set-string", f"{value_path}.{env_name}=untrusted")
    assert result.returncode != 0
    assert env_name in result.stderr


def test_backend_single_worker_capacity_preserves_total_processes_and_resources() -> (
    None
):
    expected_resources = {
        "requests": {"cpu": "125m", "memory": "384Mi"},
        "limits": {"cpu": "1000m", "memory": "768Mi"},
    }

    values = _values_yaml()
    backend_values = values["backend"]
    assert backend_values["replicaCount"] == 4
    assert backend_values["resources"] == expected_resources
    assert backend_values["autoscaling"]["minReplicas"] == 4
    assert backend_values["autoscaling"]["maxReplicas"] == 16
    assert values["keda"]["backend"]["minReplicas"] == 4
    assert values["keda"]["backend"]["maxReplicas"] == 16
    hibernation_backend = values["hibernation"]["workloads"]["backend"]
    assert hibernation_backend["minReplicasDay"] == 4
    assert hibernation_backend["maxReplicasDay"] == 16

    staging_values = yaml.safe_load(STAGING_VALUES_PATH.read_text(encoding="utf-8"))
    assert isinstance(staging_values, dict)
    assert staging_values["backend"]["autoscaling"]["minReplicas"] == 4
    assert staging_values["backend"]["autoscaling"]["maxReplicas"] == 12

    staging_resources = _render("staging")
    staging_backend = _deployment(staging_resources, "backend")
    staging_container = _container(staging_backend, "backend")
    _assert_single_gunicorn_worker(staging_container)
    assert staging_container["resources"] == expected_resources

    staging_hpa = _hpa(staging_resources, "backend")
    assert staging_hpa["spec"]["minReplicas"] == 4
    assert staging_hpa["spec"]["maxReplicas"] == 12

    development_resources = _render("development")
    development_backend = _deployment(development_resources, "backend")
    assert development_backend["spec"]["replicas"] == 4


def test_empty_prometheus_selectors_allowed_when_all_prometheus_listeners_disabled() -> (
    None
):
    disabled_listeners = (
        "--set",
        "backend.metrics.port=null",
        "--set",
        "outboxWorker.metrics.port=null",
        "--set",
        "wsHub.enabled=false",
        "--set",
        "notificationsWorker.enabled=false",
        "--set",
        "nats.config.monitor.enabled=false",
        "--set",
        "temporal.server.enabled=false",
    )
    empty_namespace = (
        r"networkPolicy.prometheus.namespaceSelector"
        r".kubernetes\.io/metadata\.name=null"
    )
    empty_pod = r"networkPolicy.prometheus.podSelector.app\.kubernetes\.io/name=null"
    result = _dev_result(
        *disabled_listeners,
        "--set",
        empty_namespace,
        "--set",
        empty_pod,
    )
    assert result.returncode == 0, result.stderr

    resources = [
        item for item in yaml.safe_load_all(result.stdout) if isinstance(item, dict)
    ]
    for item in resources:
        if item.get("kind") != "NetworkPolicy":
            continue
        for rule in item.get("spec", {}).get("ingress") or []:
            for peer in rule.get("from") or []:
                for selector_key in ("namespaceSelector", "podSelector"):
                    if selector_key in peer:
                        match_labels = peer[selector_key].get("matchLabels")
                        assert isinstance(match_labels, dict) and match_labels

    gateway_policy = _policy(resources, "gateway")
    for rule in gateway_policy["spec"].get("ingress") or []:
        assert all(port.get("port") != 9102 for port in rule.get("ports") or [])
    gateway_annotations = _deployment(resources, "gateway")["spec"]["template"][
        "metadata"
    ].get("annotations", {})
    assert not any(key.startswith("prometheus.io/") for key in gateway_annotations)

    default_gateway_annotations = _deployment(_render("development"), "gateway")[
        "spec"
    ]["template"]["metadata"].get("annotations", {})
    assert default_gateway_annotations.get("prometheus.io/scrape") == "true"
    assert default_gateway_annotations.get("prometheus.io/port") == "9102"
    assert default_gateway_annotations.get("prometheus.io/path") == "/metrics"

    file_processor_policy = _policy(resources, "file-processor")
    for rule in file_processor_policy["spec"].get("ingress") or []:
        assert all(port.get("port") != 8080 for port in rule.get("ports") or [])

    for label, unset_override in (
        ("namespaceSelector", empty_namespace),
        ("podSelector", empty_pod),
    ):
        single_result = _dev_result(*disabled_listeners, "--set", unset_override)
        assert single_result.returncode == 0, f"{label}: {single_result.stderr}"
        single_resources = [
            item
            for item in yaml.safe_load_all(single_result.stdout)
            if isinstance(item, dict)
        ]
        single_gateway_annotations = _deployment(single_resources, "gateway")["spec"][
            "template"
        ]["metadata"].get("annotations", {})
        for key in ("prometheus.io/scrape", "prometheus.io/port", "prometheus.io/path"):
            assert key not in single_gateway_annotations, label
