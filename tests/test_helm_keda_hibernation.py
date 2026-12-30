"""Helm render contract for off-peak scale-to-zero of hibernated workloads."""

from __future__ import annotations

import ast
import re
import subprocess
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
    if workload_key == "fileProcessor":
        assert not any(
            item.get("kind") == "ScaledObject"
            and item["metadata"]["name"].endswith("-file-processor")
            for item in active_resources
        )
        return
    active_scaled = _scaled_object(active_resources, suffix)
    expected_min = _values(CHART / "values.yaml")["keda"][workload_key]["minReplicas"]
    assert active_scaled["spec"]["minReplicaCount"] == expected_min


def test_nats_jetstream_triggers_use_global_account_host_port_and_no_invalid_auth() -> (
    None
):
    """INFRA-014: KEDA nats-jetstream triggers use account=$G, bare host:port, and no natsToken."""

    _helm()
    resources = _render_staging("--set", "keda.enabled=true")
    assert not any(
        item.get("kind") == "ScaledObject"
        and item["metadata"]["name"].endswith("-file-processor")
        for item in resources
    )
    for suffix in ("-backend",):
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


_MUTMUT_FUNCTION_SUFFIX = re.compile(r"__mutmut_(?:\d+|orig)$")
_DURABLE_CONSUMER_NAME = re.compile(r"^python-[a-z0-9_-]+$")


def _collect_pull_subscribe_durables(node: ast.AST) -> list[str]:
    results: list[str] = []
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if _MUTMUT_FUNCTION_SUFFIX.search(child.name):
                continue
            results.extend(_collect_in_body(child.body))
            continue
        if isinstance(child, ast.ClassDef):
            results.extend(_collect_in_body(child.body))
            continue
        if isinstance(child, ast.Call):
            is_pull_subscribe = (
                isinstance(child.func, ast.Name) and child.func.id == "pull_subscribe"
            ) or (
                isinstance(child.func, ast.Attribute)
                and child.func.attr == "pull_subscribe"
            )
            if is_pull_subscribe:
                for kw in child.keywords:
                    if (
                        kw.arg == "durable"
                        and isinstance(kw.value, ast.Constant)
                        and isinstance(kw.value.value, str)
                        and _DURABLE_CONSUMER_NAME.fullmatch(kw.value.value)
                    ):
                        results.append(kw.value.value)
        results.extend(_collect_pull_subscribe_durables(child))
    return results


def _collect_in_body(stmts: list[ast.stmt]) -> list[str]:
    results: list[str] = []
    covered_funcs: set[str] = set()
    orig_funcs: list[ast.FunctionDef | ast.AsyncFunctionDef] = []
    for stmt in stmts:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if stmt.name.endswith("__mutmut_orig"):
                orig_funcs.append(stmt)
                continue
            if _MUTMUT_FUNCTION_SUFFIX.search(stmt.name):
                continue
            found = _collect_in_body(stmt.body)
            if found:
                covered_funcs.add(stmt.name)
                results.extend(found)
            continue
        if isinstance(stmt, ast.ClassDef):
            results.extend(_collect_in_body(stmt.body))
            continue
        results.extend(_collect_pull_subscribe_durables(stmt))
    for orig in orig_funcs:
        if _orig_base_name(orig.name) not in covered_funcs:
            results.extend(_collect_in_body(orig.body))
    return results


def _is_mutmut_instrumented(source: str) -> bool:
    return "mutmut.mutation.trampoline" in source or "__mutmut_orig" in source


def _orig_base_name(name: str) -> str:
    prefix = name.removesuffix("__mutmut_orig")
    if "\u01c1" in prefix:
        return prefix.rsplit("\u01c1", 1)[-1]
    return prefix.removeprefix("x__")


def _broker_durable_consumers(source: str) -> list[str]:
    return _collect_in_body(ast.parse(source).body)


def test_backend_scaler_reads_the_durable_the_broker_creates() -> None:
    broker = (ROOT / "app" / "core" / "nats_broker.py").read_text(encoding="utf-8")
    (durable,) = _broker_durable_consumers(broker)

    backend = _scaled_object(_render_staging("--set", "keda.enabled=true"), "-backend")
    consumers = [
        trigger["metadata"]["consumer"]
        for trigger in backend["spec"]["triggers"]
        if trigger["type"] == "nats-jetstream"
    ]

    assert consumers == [durable]


def test_broker_durable_extraction_ignores_mutmut_siblings() -> None:
    instrumented = """\
from mutmut.mutation.trampoline import wrap_in_trampoline as _mutmut_mutated, MutantDict


async def listen(js):
    return await js.pull_subscribe(subject="s.>", durable="python-worker")


async def x__listen__mutmut_orig(js):
    return await js.pull_subscribe(subject="s.>", durable="python-worker")


async def x__listen__mutmut_1(js):
    return await js.pull_subscribe(subject="s.>", durable="python-worker")
"""
    assert _broker_durable_consumers(instrumented) == ["python-worker"]

    trampoline_only = """\
from mutmut.mutation.trampoline import wrap_in_trampoline as _mutmut_mutated


async def listen(js):
    return _mutmut_mutated(x__listen__mutmut_orig, {})


async def x__listen__mutmut_orig(js):
    return await js.pull_subscribe(subject="s.>", durable="python-worker")


async def x__listen__mutmut_1(js):
    return await js.pull_subscribe(subject="s.>", durable="python-worker")
"""
    assert _broker_durable_consumers(trampoline_only) == ["python-worker"]

    mixed = """\
from mutmut.mutation.trampoline import wrap_in_trampoline as _mutmut_mutated


async def first(js):
    return await js.pull_subscribe(subject="first.>", durable="python-first")


async def second(js):
    return _mutmut_mutated(x__second__mutmut_orig, {})


async def x__second__mutmut_orig(js):
    return await js.pull_subscribe(subject="second.>", durable="python-second")


async def x__second__mutmut_1(js):
    return await js.pull_subscribe(subject="second.>", durable="python-second")
"""
    assert _broker_durable_consumers(mixed) == ["python-first", "python-second"]

    uninstrumented = """\
async def listen(js):
    await js.pull_subscribe(subject="first.>", durable="python-first")
    await js.pull_subscribe(subject="second.>", durable="python-second")
"""
    assert _broker_durable_consumers(uninstrumented) == [
        "python-first",
        "python-second",
    ]

    broker = (ROOT / "app" / "core" / "nats_broker.py").read_text(encoding="utf-8")
    if _is_mutmut_instrumented(broker):
        mutated = broker
    else:
        from mutmut.mutation.file_mutation import mutate_file_contents

        mutated = mutate_file_contents("app/core/nats_broker.py", broker).code
    assert _broker_durable_consumers(mutated) == ["python-worker"]


@pytest.mark.parametrize("disabled", ["outboxWorker", "fileProcessor"])
def test_no_scaler_targets_a_workload_that_is_not_rendered(disabled: str) -> None:
    resources = _render_staging(
        "--set", "keda.enabled=true", "--set", f"{disabled}.enabled=false"
    )
    deployments = {
        item["metadata"]["name"]
        for item in resources
        if item.get("kind") == "Deployment"
    }

    targets = {
        item["spec"]["scaleTargetRef"]["name"]
        for item in resources
        if item.get("kind") == "ScaledObject"
    }

    assert targets
    assert targets <= deployments


def _ingress_on(resources: list[dict[str, Any]], app: str) -> list[dict[str, Any]]:
    """Every ingress rule of the NetworkPolicies that select the given store."""
    return [
        rule
        for item in resources
        if item.get("kind") == "NetworkPolicy"
        and item["spec"]["podSelector"]
        .get("matchLabels", {})
        .get("app.kubernetes.io/name")
        == app
        for rule in item["spec"].get("ingress", [])
    ]


def _operator_rules(rules: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    operator = {
        "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "keda"}},
        "podSelector": {"matchLabels": {"app": "keda-operator"}},
    }
    return [rule["ports"] for rule in rules if operator in rule.get("from", [])]


def test_backend_scaler_has_no_dead_redis_queue_trigger_or_auth() -> None:
    resources = _render_staging("--set", "keda.enabled=true")
    backend = _scaled_object(resources, "-backend")
    triggers = backend["spec"]["triggers"]

    assert all(trigger["type"] != "redis" for trigger in triggers)
    assert all(
        trigger.get("metadata", {}).get("listName") != "backend_tasks"
        for trigger in triggers
    )
    auth_names = [
        item["metadata"]["name"]
        for item in resources
        if item.get("kind") == "TriggerAuthentication"
    ]
    assert not any(name.endswith("-trigger-auth-redis") for name in auth_names)
    assert any(name.endswith("-trigger-auth-postgresql") for name in auth_names)
    keda = _values(CHART / "values.yaml")["keda"]
    assert not {"redisAuth", "natsAuth"} & set(keda)
    assert "redisQueue" not in keda["backend"]


def test_hibernated_backend_without_queue_scaler_renders_hibernation_scaled_object() -> (
    None
):
    _helm()
    values = _values(CHART / "values.yaml")["hibernation"]
    schedule = values["schedules"]["offPeak"]
    backend_values = values["workloads"]["backend"]
    resources = _render_staging(
        *HIBERNATION_OVERRIDES,
        "--set",
        "keda.backend.enabled=false",
        "--set",
        "backend.autoscaling.enabled=false",
    )

    deployment = next(
        item
        for item in resources
        if item.get("kind") == "Deployment"
        and item.get("metadata", {})
        .get("labels", {})
        .get("app.kubernetes.io/component")
        == "backend"
    )
    scaled_object = _scaled_object(resources, "-backend-hibernation")
    spec = scaled_object["spec"]
    assert spec["scaleTargetRef"]["name"] == deployment["metadata"]["name"]
    assert spec["minReplicaCount"] == 0
    assert spec["maxReplicaCount"] == backend_values["maxReplicasDay"]

    off_peak, daytime = spec["triggers"]
    assert off_peak["type"] == "cron"
    assert off_peak["metadata"] == {
        "timezone": schedule["timezone"],
        "start": schedule["start"],
        "end": schedule["end"],
        "desiredReplicas": "0",
    }
    assert daytime["type"] == "cron"
    assert daytime["metadata"] == {
        "timezone": schedule["timezone"],
        "start": schedule["end"],
        "end": schedule["start"],
        "desiredReplicas": str(backend_values["minReplicasDay"]),
    }

    scaled_names = [
        item["metadata"]["name"]
        for item in resources
        if item.get("kind") == "ScaledObject"
    ]
    assert not any(name.endswith("-backend") for name in scaled_names)


@pytest.mark.parametrize(
    ("cpu", "memory"),
    [
        pytest.param(65, None, id="cpu-only"),
        pytest.param(None, 75, id="memory-only"),
        pytest.param(65, 75, id="cpu-and-memory"),
    ],
)
def test_hibernated_backend_with_autoscaling_renders_resource_triggers_and_max_replicas(
    cpu: int | None, memory: int | None
) -> None:
    _helm()
    cpu_arg = "null" if cpu is None else str(cpu)
    memory_arg = "null" if memory is None else str(memory)
    resources = _render_staging(
        *HIBERNATION_OVERRIDES,
        "--set",
        "keda.backend.enabled=false",
        "--set",
        "backend.autoscaling.enabled=true",
        "--set",
        "backend.autoscaling.maxReplicas=12",
        "--set",
        f"backend.autoscaling.targetCPUUtilizationPercentage={cpu_arg}",
        "--set",
        f"backend.autoscaling.targetMemoryUtilizationPercentage={memory_arg}",
    )

    spec = _scaled_object(resources, "-backend-hibernation")["spec"]
    assert spec["maxReplicaCount"] == 12
    triggers = spec["triggers"]
    expected_resources: dict[str, dict[str, Any]] = {}
    if cpu is not None:
        expected_resources["cpu"] = {
            "type": "cpu",
            "metricType": "Utilization",
            "metadata": {"value": str(cpu)},
        }
    if memory is not None:
        expected_resources["memory"] = {
            "type": "memory",
            "metricType": "Utilization",
            "metadata": {"value": str(memory)},
        }
    assert len(triggers) == 2 + len(expected_resources)
    assert sum(1 for trigger in triggers if trigger["type"] == "cron") == 2
    resource_triggers = {
        trigger["type"]: trigger
        for trigger in triggers
        if trigger["type"] in {"cpu", "memory"}
    }
    assert resource_triggers == expected_resources


def test_hibernated_backend_with_autoscaling_requires_a_resource_target() -> None:
    _helm()
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_staging(
            *HIBERNATION_OVERRIDES,
            "--set",
            "keda.backend.enabled=false",
            "--set",
            "backend.autoscaling.enabled=true",
            "--set",
            "backend.autoscaling.targetCPUUtilizationPercentage=null",
            "--set",
            "backend.autoscaling.targetMemoryUtilizationPercentage=null",
        )

    assert "backend.autoscaling needs a CPU or a memory target" in error.value.stderr


@pytest.mark.parametrize(
    ("workload", "trigger"),
    [
        ("backend", "natsJetstream"),
        ("outboxWorker", "postgresql"),
    ],
)
def test_a_backend_scaler_without_a_trigger_is_refused(
    workload: str, trigger: str
) -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_staging(
            "--set",
            "keda.enabled=true",
            "--set",
            f"keda.{workload}.{trigger}.enabled=false",
        )

    assert f"keda.{workload} has no trigger" in error.value.stderr


@pytest.mark.parametrize(
    ("workload", "trigger", "suffix"),
    [
        ("backend", "natsJetstream", "-backend"),
        ("outboxWorker", "postgresql", "-outbox-worker"),
    ],
)
def test_a_hibernated_backend_scales_on_its_schedule_alone(
    workload: str, trigger: str, suffix: str
) -> None:
    resources = _render_staging(
        *HIBERNATION_OVERRIDES,
        "--set",
        f"keda.{workload}.{trigger}.enabled=false",
    )

    triggers = _scaled_object(resources, suffix)["spec"]["triggers"]
    assert [item["type"] for item in triggers] == ["cron", "cron"]


def test_a_hibernated_file_processor_scales_on_its_schedule_alone() -> None:
    resources = _render_staging(*HIBERNATION_OVERRIDES)

    triggers = _scaled_object(resources, "-file-processor")["spec"]["triggers"]
    assert [item["type"] for item in triggers] == ["cron", "cron"]


@pytest.mark.parametrize(
    ("extra", "scaled"),
    [
        pytest.param(("--set", "keda.enabled=true"), False, id="keda-only"),
        pytest.param(
            (
                *HIBERNATION_OVERRIDES,
                "--set",
                "hibernation.workloads.fileProcessor.enabled=false",
            ),
            False,
            id="workload-not-hibernated",
        ),
        pytest.param(
            (*HIBERNATION_OVERRIDES, "--set", "keda.fileProcessor.enabled=false"),
            False,
            id="scaler-off",
        ),
        pytest.param(HIBERNATION_OVERRIDES, True, id="hibernated"),
    ],
)
def test_the_file_processor_gives_up_its_replica_count_only_to_a_scaler(
    extra: tuple[str, ...], scaled: bool
) -> None:
    resources = _render_staging(*extra)

    deployment = next(
        item
        for item in resources
        if item.get("kind") == "Deployment"
        and item["metadata"]["name"].endswith("-file-processor")
    )
    has_scaler = any(
        item.get("kind") == "ScaledObject"
        and item["spec"]["scaleTargetRef"]["name"] == deployment["metadata"]["name"]
        for item in resources
    )
    assert has_scaler is scaled
    replicas = _values(CHART / "values.yaml")["fileProcessor"]["replicaCount"]
    assert deployment["spec"].get("replicas") == (None if scaled else replicas)


def test_the_keda_operator_reaches_only_the_ports_its_scalers_read() -> None:
    resources = _render_staging("--set", "keda.enabled=true")

    assert _operator_rules(_ingress_on(resources, "nats")) == [
        [{"protocol": "TCP", "port": 8222}]
    ]
    assert _operator_rules(_ingress_on(resources, "redis")) == []


@pytest.mark.parametrize(
    "extra",
    [
        (),
        (
            "--set",
            "keda.enabled=true",
            "--set",
            "keda.backend.enabled=false",
            "--set",
            "keda.fileProcessor.enabled=false",
        ),
        (
            "--set",
            "keda.enabled=true",
            "--set",
            "keda.backend.enabled=false",
            "--set",
            "keda.fileProcessor.enabled=true",
        ),
    ],
    ids=["keda-off", "no-queue-scaler", "only-file-processor-enabled"],
)
def test_nothing_is_opened_for_keda_without_a_queue_scaler(
    extra: tuple[str, ...],
) -> None:
    resources = _render_staging(*extra)

    for app in ("nats", "redis"):
        assert _operator_rules(_ingress_on(resources, app)) == []


def test_the_keda_operator_peer_must_be_named() -> None:
    with pytest.raises(subprocess.CalledProcessError) as error:
        _render_staging(
            "--set",
            "keda.enabled=true",
            "--set-json",
            "keda.operator.podSelector=null",
        )

    assert "keda.operator" in error.value.stderr


def test_a_disabled_outbox_worker_leaves_nothing_to_scale_it() -> None:
    _helm()
    resources = _render_staging(
        "--set", "keda.enabled=true", "--set", "outboxWorker.enabled=false"
    )

    orphans = [
        f"{item['kind']}/{item['metadata']['name']}"
        for item in resources
        if item.get("kind") in {"ScaledObject", "TriggerAuthentication"}
        and item["metadata"]["name"].endswith(
            ("-outbox-worker", "-trigger-auth-postgresql")
        )
    ]
    assert orphans == []


def test_hibernation_values_omit_unused_max_replicas_day_for_event_workloads() -> None:
    workloads = _values(CHART / "values.yaml")["hibernation"]["workloads"]
    assert "maxReplicasDay" not in workloads["fileProcessor"]
    assert "maxReplicasDay" not in workloads["outboxWorker"]
    assert workloads["backend"]["maxReplicasDay"] == 16
