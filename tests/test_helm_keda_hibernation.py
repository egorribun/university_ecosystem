"""Helm render contract for off-peak scale-to-zero of hibernated workloads (AUD-088)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from tests.test_helm_staging_contract import _helm, _render_staging, _values

ROOT = Path(__file__).resolve().parents[1]
CHART = ROOT / "charts" / "university-ecosystem"
HIBERNATION_OVERRIDES = (
    "--set",
    "keda.enabled=true",
    "--set",
    "hibernation.enabled=true",
)


def _scaled_object(resources: list[dict[str, Any]], suffix: str) -> dict[str, Any]:
    return next(
        item
        for item in resources
        if item.get("kind") == "ScaledObject"
        and item["metadata"]["name"].endswith(suffix)
    )


@pytest.mark.parametrize("workload", ["frontend", "gateway"])
def test_hibernated_workload_scales_to_zero_off_peak_and_keeps_daytime_floor(
    workload: str,
) -> None:
    _helm()
    values = _values(CHART / "values.yaml")["hibernation"]
    schedule = values["schedules"]["offPeak"]
    workload_values = values["workloads"][workload]
    resources = _render_staging(*HIBERNATION_OVERRIDES)

    scaled_object = _scaled_object(resources, f"-{workload}-hibernation")
    spec = scaled_object["spec"]
    # A non-zero floor makes the off-peak desiredReplicas of 0 unreachable.
    assert spec["minReplicaCount"] == 0
    assert spec["maxReplicaCount"] == workload_values["maxReplicasDay"]

    off_peak, daytime = spec["triggers"]
    assert off_peak["type"] == "cron"
    assert off_peak["metadata"] == {
        "timezone": schedule["timezone"],
        "start": schedule["start"],
        "end": schedule["end"],
        "desiredReplicas": str(schedule["desiredReplicas"]),
    }
    # The daytime window is the complement of the off-peak window, so the
    # day floor still applies whenever the off-peak trigger is inactive.
    assert daytime["type"] == "cron"
    assert daytime["metadata"] == {
        "timezone": schedule["timezone"],
        "start": schedule["end"],
        "end": schedule["start"],
        "desiredReplicas": str(workload_values["minReplicasDay"]),
    }


def test_hibernation_disabled_renders_no_frontend_or_gateway_scaled_objects() -> None:
    _helm()
    resources = _render_staging("--set", "keda.enabled=true")

    names = {
        item["metadata"]["name"]
        for item in resources
        if item.get("kind") == "ScaledObject"
    }
    assert not any(
        name.endswith(("-frontend-hibernation", "-gateway-hibernation"))
        for name in names
    )


@pytest.mark.parametrize(
    ("suffix", "workload_key"),
    [
        ("-outbox-worker", "outboxWorker"),
        ("-file-processor", "fileProcessor"),
        ("-backend", "backend"),
    ],
)
def test_event_driven_hibernated_workloads_can_scale_to_zero_and_restore_daytime_floor(
    suffix: str, workload_key: str
) -> None:
    """INFRA-013: hibernated event-driven ScaledObjects use minReplicaCount=0 + daytime cron."""
    _helm()
    values = _values(CHART / "values.yaml")["hibernation"]
    schedule = values["schedules"]["offPeak"]
    workload_values = values["workloads"][workload_key]

    hibernated_resources = _render_staging(*HIBERNATION_OVERRIDES)
    scaled = _scaled_object(hibernated_resources, suffix)
    spec = scaled["spec"]
    assert spec["minReplicaCount"] == 0

    cron_triggers = [t["metadata"] for t in spec["triggers"] if t["type"] == "cron"]
    assert {
        "timezone": schedule["timezone"],
        "start": schedule["start"],
        "end": schedule["end"],
        "desiredReplicas": str(schedule["desiredReplicas"]),
    } in cron_triggers
    assert {
        "timezone": schedule["timezone"],
        "start": schedule["end"],
        "end": schedule["start"],
        "desiredReplicas": str(workload_values["minReplicasDay"]),
    } in cron_triggers

    active_resources = _render_staging("--set", "keda.enabled=true")
    active_scaled = _scaled_object(active_resources, suffix)
    expected_min = _values(CHART / "values.yaml")["keda"][workload_key]["minReplicas"]
    assert active_scaled["spec"]["minReplicaCount"] == expected_min


def test_nats_jetstream_triggers_use_global_account_host_port_and_no_invalid_auth() -> (
    None
):
    """INFRA-014: KEDA nats-jetstream triggers use account=$G, bare host:port, and no natsToken."""
    import yaml

    _helm()
    resources = _render_staging("--set", "keda.enabled=true")
    for suffix in ("-file-processor", "-backend"):
        scaled = _scaled_object(resources, suffix)
        nats_triggers = [
            t for t in scaled["spec"]["triggers"] if t["type"] == "nats-jetstream"
        ]
        assert len(nats_triggers) == 1
        trigger = nats_triggers[0]
        metadata = trigger["metadata"]
        assert metadata["account"] == "$G"
        assert not metadata["natsServerMonitoringEndpoint"].startswith(
            ("http://", "https://")
        )
        assert metadata["natsServerMonitoringEndpoint"].endswith(":8222")
        assert metadata["useHttps"] == "false"
        assert "authenticationRef" not in trigger

    trigger_auths = [
        item for item in resources if item.get("kind") == "TriggerAuthentication"
    ]
    assert all(
        ref.get("parameter") != "natsToken"
        for auth in trigger_auths
        for ref in auth.get("spec", {}).get("secretTargetRef", [])
    )

    standalone_docs = [
        doc
        for doc in yaml.safe_load_all(
            (ROOT / "k8s" / "outbox-worker" / "scaledobject.yaml").read_text(
                encoding="utf-8"
            )
        )
        if doc
    ]
    assert not any(
        doc.get("kind") == "TriggerAuthentication" for doc in standalone_docs
    )
    standalone = next(
        doc for doc in standalone_docs if doc.get("kind") == "ScaledObject"
    )
    trigger = standalone["spec"]["triggers"][0]
    assert trigger["type"] == "nats-jetstream"
    assert trigger["metadata"]["account"] == "$G"
    assert (
        trigger["metadata"]["natsServerMonitoringEndpoint"]
        == "nats.university-ecosystem.svc.cluster.local:8222"
    )
    assert trigger["metadata"]["useHttps"] == "false"
    assert "authenticationRef" not in trigger
