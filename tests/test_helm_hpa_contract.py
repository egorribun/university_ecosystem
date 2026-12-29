"""Helm HPA contract tests covering backend, frontend, gateway, and ws-hub."""

from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from tests.test_helm_staging_contract import (
    CHART,
    STAGING_VALUES,
    _helm,
    _render_staging,
    _values,
)

HPA_SPECS = (
    ("backend", "backend", "hpa.yaml"),
    ("frontend", "frontend", "frontend-hpa.yaml"),
    ("gateway", "gateway", "gateway-hpa.yaml"),
    ("wsHub", "ws-hub", "ws-hub-hpa.yaml"),
)

_MEMORY_GUARD_PATTERN = re.compile(
    r"^[ \t]*\{\{-?\s*if\s+\.Values\.wsHub\.autoscaling\."
    r"targetMemoryUtilizationPercentage\s*-?\}\}\r?\n"
    r"(?P<body>(?:.*\r?\n)*?)"
    r"^[ \t]*\{\{-?\s*end\s*-?\}\}\r?\n?",
    re.MULTILINE,
)


def _render_contract(
    *extra: str,
    release_name: str = "staging-contract",
    chart_path: Path = CHART,
) -> list[dict[str, Any]]:
    _helm()
    return _render_staging(
        *extra,
        release_name=release_name,
        chart_path=chart_path,
    )


def _find_hpa(resources: list[dict[str, Any]], component: str) -> dict[str, Any] | None:
    return next(
        (
            resource
            for resource in resources
            if resource.get("kind") == "HorizontalPodAutoscaler"
            and resource.get("metadata", {})
            .get("labels", {})
            .get("app.kubernetes.io/component")
            == component
        ),
        None,
    )


def _find_deployment(
    resources: list[dict[str, Any]], component: str
) -> dict[str, Any] | None:
    return next(
        (
            resource
            for resource in resources
            if resource.get("kind") == "Deployment"
            and resource.get("metadata", {})
            .get("labels", {})
            .get("app.kubernetes.io/component")
            == component
        ),
        None,
    )


def _find_scaled_object(
    resources: list[dict[str, Any]], name_suffix: str
) -> dict[str, Any] | None:
    return next(
        (
            resource
            for resource in resources
            if resource.get("kind") == "ScaledObject"
            and resource.get("metadata", {}).get("name", "").endswith(name_suffix)
        ),
        None,
    )


def _merged_autoscaling(values_key: str) -> dict[str, Any]:
    base_values = _values(CHART / "values.yaml")
    staging_values = _values(STAGING_VALUES)
    base_cfg = dict(base_values[values_key]["autoscaling"])
    staging_cfg = staging_values.get(values_key, {}).get("autoscaling", {})
    return {**base_cfg, **staging_cfg}


def _is_positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value > 0


def test_all_four_hpas_render_with_namespace_targets_requests_and_no_replicas() -> None:
    resources = _render_contract(
        "--set",
        "backend.autoscaling.enabled=true",
        "--set",
        "frontend.autoscaling.enabled=true",
        "--set",
        "gateway.autoscaling.enabled=true",
        "--set",
        "wsHub.enabled=true",
        "--set",
        "wsHub.autoscaling.enabled=true",
        release_name="hpa-contract",
    )

    for values_key, component, _template in HPA_SPECS:
        expected = _merged_autoscaling(values_key)
        hpa = _find_hpa(resources, component)
        assert hpa is not None, f"missing HPA for {component}"
        deployment = _find_deployment(resources, component)
        assert deployment is not None, f"missing Deployment for {component}"

        assert hpa["apiVersion"] == "autoscaling/v2"
        assert hpa["kind"] == "HorizontalPodAutoscaler"
        assert hpa["metadata"].get("namespace") == "university-ecosystem", (
            f"{component} HPA must define metadata.namespace"
        )
        assert hpa["spec"]["scaleTargetRef"] == {
            "apiVersion": "apps/v1",
            "kind": "Deployment",
            "name": deployment["metadata"]["name"],
        }
        assert hpa["spec"]["minReplicas"] == expected["minReplicas"]
        assert hpa["spec"]["maxReplicas"] == expected["maxReplicas"]

        metrics = {
            metric["resource"]["name"]: metric["resource"]["target"]
            for metric in hpa["spec"]["metrics"]
            if metric.get("type") == "Resource"
        }
        for field, resource_name in (
            ("targetCPUUtilizationPercentage", "cpu"),
            ("targetMemoryUtilizationPercentage", "memory"),
        ):
            expected_target = expected.get(field)
            if expected_target is not None:
                assert metrics[resource_name] == {
                    "type": "Utilization",
                    "averageUtilization": expected_target,
                }

        assert "replicas" not in deployment["spec"]
        main_container = next(
            container
            for container in deployment["spec"]["template"]["spec"]["containers"]
            if container["name"] == component
        )
        requests = main_container["resources"]["requests"]
        assert requests.get("cpu")
        assert requests.get("memory")


@pytest.mark.parametrize(
    ("metric_field", "resource_name"),
    [
        ("targetCPUUtilizationPercentage", "cpu"),
        ("targetMemoryUtilizationPercentage", "memory"),
    ],
)
@pytest.mark.parametrize(("values_key", "component", "_template"), HPA_SPECS)
def test_hpa_omits_null_cpu_or_memory_metric_cleanly(
    values_key: str,
    component: str,
    _template: str,
    metric_field: str,
    resource_name: str,
) -> None:
    extra = [
        "--set",
        f"{values_key}.autoscaling.enabled=true",
        "--set",
        f"{values_key}.autoscaling.{metric_field}=null",
    ]
    if values_key == "wsHub":
        extra.extend(("--set", "wsHub.enabled=true"))

    resources = _render_contract(*extra, release_name="hpa-null-contract")
    hpa = _find_hpa(resources, component)
    assert hpa is not None, f"missing HPA for {component}"

    metrics = hpa["spec"]["metrics"]
    assert isinstance(metrics, list) and metrics
    present_resources: dict[str, int] = {}
    for metric in metrics:
        assert metric.get("type") == "Resource"
        res = metric["resource"]
        name = res["name"]
        utilization = res["target"].get("averageUtilization")
        assert _is_positive_int(utilization), (
            f"{component} HPA metric {name!r} has invalid "
            f"averageUtilization: {utilization!r}"
        )
        present_resources[name] = utilization

    assert resource_name not in present_resources
    other_resource = "memory" if resource_name == "cpu" else "cpu"
    assert other_resource in present_resources
    assert present_resources[other_resource] > 0


def test_keda_and_disabled_wshub_suppress_conflicting_hpas() -> None:
    backend_resources = _render_contract(
        "--set",
        "backend.autoscaling.enabled=true",
        "--set",
        "keda.enabled=true",
        "--set",
        "keda.backend.enabled=true",
        release_name="hpa-keda-backend",
    )
    assert _find_hpa(backend_resources, "backend") is None
    assert _find_scaled_object(backend_resources, "-backend") is not None
    backend_deployment = _find_deployment(backend_resources, "backend")
    assert backend_deployment is not None
    assert "replicas" not in backend_deployment["spec"]

    hibernation_resources = _render_contract(
        "--set",
        "frontend.autoscaling.enabled=true",
        "--set",
        "gateway.autoscaling.enabled=true",
        "--set",
        "keda.enabled=true",
        "--set",
        "hibernation.enabled=true",
        release_name="hpa-keda-hibernation",
    )
    for component in ("frontend", "gateway"):
        assert _find_hpa(hibernation_resources, component) is None
        assert (
            _find_scaled_object(hibernation_resources, f"-{component}-hibernation")
            is not None
        )
        deployment = _find_deployment(hibernation_resources, component)
        assert deployment is not None
        assert "replicas" not in deployment["spec"]

    # validate-config.yaml rejects wsHub.enabled=false in staging/production;
    # switch to development to exercise the template guard in isolation.
    disabled_wshub_resources = _render_contract(
        "--set-string",
        "global.environment=development",
        "--set",
        "wsHub.enabled=false",
        "--set",
        "wsHub.autoscaling.enabled=true",
        release_name="hpa-wshub-disabled",
    )
    assert _find_hpa(disabled_wshub_resources, "ws-hub") is None
    assert _find_deployment(disabled_wshub_resources, "ws-hub") is None


def test_hibernated_backend_without_queue_scaler_suppresses_native_hpa() -> None:
    expected = _merged_autoscaling("backend")
    resources = _render_contract(
        "--set",
        "backend.autoscaling.enabled=true",
        "--set",
        "keda.enabled=true",
        "--set",
        "keda.backend.enabled=false",
        "--set",
        "hibernation.enabled=true",
        release_name="hpa-keda-backend-hibernation",
    )
    assert _find_hpa(resources, "backend") is None
    scaled_object = _find_scaled_object(resources, "-backend-hibernation")
    assert scaled_object is not None
    spec = scaled_object["spec"]
    assert spec["maxReplicaCount"] == expected["maxReplicas"]
    triggers = spec["triggers"]
    assert len(triggers) == 4
    assert sum(1 for trigger in triggers if trigger["type"] == "cron") == 2
    resource_triggers = {
        trigger["type"]: trigger
        for trigger in triggers
        if trigger["type"] in {"cpu", "memory"}
    }
    assert resource_triggers == {
        "cpu": {
            "type": "cpu",
            "metricType": "Utilization",
            "metadata": {
                "value": str(expected["targetCPUUtilizationPercentage"]),
            },
        },
        "memory": {
            "type": "memory",
            "metricType": "Utilization",
            "metadata": {
                "value": str(expected["targetMemoryUtilizationPercentage"]),
            },
        },
    }
    backend_deployment = _find_deployment(resources, "backend")
    assert backend_deployment is not None
    assert "replicas" not in backend_deployment["spec"]


def test_removing_hpa_template_guards_breaks_exclusivity_or_null_handling(
    tmp_path: Path,
) -> None:
    _helm()

    exclusivity_cases = (
        (
            "backend",
            "hpa.yaml",
            "{{- if and .Values.backend.autoscaling.enabled "
            "(not (and .Values.keda.enabled (or .Values.keda.backend.enabled "
            "(and .Values.hibernation.enabled "
            ".Values.hibernation.workloads.backend.enabled)))) -}}",
            "{{- if .Values.backend.autoscaling.enabled -}}",
            "-backend",
            (
                "--set",
                "backend.autoscaling.enabled=true",
                "--set",
                "keda.enabled=true",
                "--set",
                "keda.backend.enabled=true",
            ),
        ),
        (
            "frontend",
            "frontend-hpa.yaml",
            "{{- if and .Values.frontend.autoscaling.enabled "
            "(not (and .Values.keda.enabled .Values.hibernation.enabled "
            ".Values.hibernation.workloads.frontend.enabled)) -}}",
            "{{- if .Values.frontend.autoscaling.enabled -}}",
            "-frontend-hibernation",
            (
                "--set",
                "frontend.autoscaling.enabled=true",
                "--set",
                "keda.enabled=true",
                "--set",
                "hibernation.enabled=true",
            ),
        ),
        (
            "gateway",
            "gateway-hpa.yaml",
            "{{- if and .Values.gateway.autoscaling.enabled "
            "(not (and .Values.keda.enabled .Values.hibernation.enabled "
            ".Values.hibernation.workloads.gateway.enabled)) -}}",
            "{{- if .Values.gateway.autoscaling.enabled -}}",
            "-gateway-hibernation",
            (
                "--set",
                "gateway.autoscaling.enabled=true",
                "--set",
                "keda.enabled=true",
                "--set",
                "hibernation.enabled=true",
            ),
        ),
    )

    for (
        component,
        template_name,
        original_guard,
        unguarded,
        scaled_object_suffix,
        helm_args,
    ) in exclusivity_cases:
        copy_dir = tmp_path / f"chart-{component}"
        shutil.copytree(CHART, copy_dir)
        template_path = copy_dir / "templates" / template_name
        content = template_path.read_text(encoding="utf-8")
        assert original_guard in content, f"{template_name} missing expected guard"
        template_path.write_text(
            content.replace(original_guard, unguarded, 1),
            encoding="utf-8",
        )
        resources = _render_contract(
            *helm_args,
            release_name=f"hpa-guard-{component}",
            chart_path=copy_dir,
        )
        assert _find_hpa(resources, component) is not None
        assert _find_scaled_object(resources, scaled_object_suffix) is not None

    ws_hub_copy = tmp_path / "chart-ws-hub"
    shutil.copytree(CHART, ws_hub_copy)
    ws_hub_template = ws_hub_copy / "templates" / "ws-hub-hpa.yaml"
    ws_hub_content = ws_hub_template.read_text(encoding="utf-8")
    memory_match = _MEMORY_GUARD_PATTERN.search(ws_hub_content)
    assert memory_match is not None, (
        "ws-hub-hpa.yaml is missing the targetMemoryUtilizationPercentage metric guard"
    )
    assert "name: memory" in memory_match.group("body")
    ws_hub_template.write_text(
        ws_hub_content[: memory_match.start()]
        + memory_match.group("body")
        + ws_hub_content[memory_match.end() :],
        encoding="utf-8",
    )
    ws_hub_resources = _render_contract(
        "--set",
        "wsHub.enabled=true",
        "--set",
        "wsHub.autoscaling.enabled=true",
        "--set",
        "wsHub.autoscaling.targetMemoryUtilizationPercentage=null",
        release_name="hpa-guard-wshub",
        chart_path=ws_hub_copy,
    )
    ws_hub_hpa = _find_hpa(ws_hub_resources, "ws-hub")
    assert ws_hub_hpa is not None
    memory_metric = next(
        metric
        for metric in ws_hub_hpa["spec"]["metrics"]
        if metric.get("type") == "Resource"
        and metric.get("resource", {}).get("name") == "memory"
    )
    assert not _is_positive_int(
        memory_metric["resource"]["target"].get("averageUtilization")
    )


@pytest.mark.parametrize(("values_key", "component", "_template"), HPA_SPECS)
def test_hpa_without_any_target_is_refused(
    values_key: str, component: str, _template: str
) -> None:
    """An empty metric list would get Kubernetes' default CPU target instead."""
    extra = [
        "--set",
        f"{values_key}.autoscaling.enabled=true",
        "--set",
        f"{values_key}.autoscaling.targetCPUUtilizationPercentage=null",
        "--set",
        f"{values_key}.autoscaling.targetMemoryUtilizationPercentage=null",
    ]
    if values_key == "wsHub":
        extra.extend(("--set", "wsHub.enabled=true"))

    with pytest.raises(subprocess.CalledProcessError) as refused:
        _render_contract(*extra, release_name="hpa-no-target")

    assert f"{values_key}.autoscaling needs a CPU or a memory target" in (
        refused.value.stderr
    ), component
