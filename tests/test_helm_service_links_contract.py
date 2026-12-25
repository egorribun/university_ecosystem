"""Pods must not receive Kubernetes Service-link environment variables.

By default the kubelet injects ``<SERVICE>_SERVICE_HOST``, ``<SERVICE>_PORT`` and
``<SERVICE>_PORT_<n>_TCP*`` for every Service of the namespace into every pod. A
Service named ``flagd`` therefore produced ``FLAGD_PORT=tcp://10.x.x.x:8013``,
which collides with the application's own ``FLAGD_PORT`` setting and broke the
migration Job in a real kind run, because the Job does not set that variable
itself. Nothing in the repository reads a service-link variable; every
dependency is addressed through explicit configuration. Every pod template that
the chart renders, and every pod-bearing raw manifest that can be applied, must
therefore set ``enableServiceLinks: false``.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
import yaml

from tests.test_helm_network_egress_guards import _rendered
from tests.test_helm_staging_contract import (
    _helm,
    _render_revocation_store,
    _render_staging,
)
from tests.test_redis_metrics_networkpolicy import (
    _render_resources as _render_redis_compat,
)

ROOT = Path(__file__).resolve().parents[1]
CHARTS = ROOT / "charts"
K8S = ROOT / "k8s"
RELEASE = "service-links"
BACKUP_ARGS = ("--set", "backup.enabled=true")
STAGING_BACKUP_ARGS = (
    *BACKUP_ARGS,
    "--set-string",
    "backup.minioEndpoint=https://minio.staging.internal:443",
)
POD_KINDS = frozenset(
    {"Pod", "Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob"}
)
PROFILES = (
    "development",
    "development-with-backup",
    "staging",
    "staging-with-backup",
)
# The other first-party charts render their own pods outside the application chart.
STANDALONE_PROFILES = {
    "revocation-store": "-revocation-redis-master",
    "redis-compat": "-redis-master",
}
# Workloads each documented value set must render, so that an empty render can
# never satisfy the "every pod" assertions below.
CHART_WORKLOAD_SUFFIXES = frozenset(
    {
        "-backend",
        "-file-processor",
        "-frontend",
        "-gateway",
        "-outbox-worker",
        "-ws-hub",
        "-migrate",
        "-partition-maintenance",
        "-nats",
        "-redis-master",
    }
)
# Raw manifests that are applied to a cluster: the two release manifests that the
# apply wrapper allows, the flagd kustomize tree, the SPIRE bootstrap and the
# disposable chaos target.
RAW_POD_MANIFESTS = (
    "k8s/backend/deployment.yaml",
    "k8s/chaos/fixtures/live-chaos-target.yaml",
    "k8s/flagd/deployment.yaml",
    "k8s/frontend/deployment.yaml",
    "k8s/spire/spire-agent.yaml",
    "k8s/spire/spire-server.yaml",
)


def _pod_spec(resource: dict[str, Any]) -> dict[str, Any]:
    kind = resource["kind"]
    if kind == "Pod":
        return resource["spec"]
    if kind == "CronJob":
        return resource["spec"]["jobTemplate"]["spec"]["template"]["spec"]
    return resource["spec"]["template"]["spec"]


def _pod_specs(resources: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {
        f"{resource['kind']}/{resource['metadata']['name']}": _pod_spec(resource)
        for resource in resources
        if resource.get("kind") in POD_KINDS
    }


@pytest.fixture(scope="module")
def rendered_profiles(
    tmp_path_factory: pytest.TempPathFactory,
) -> dict[str, list[dict[str, Any]]]:
    _helm()
    return {
        "development": _rendered(release=RELEASE),
        "development-with-backup": _rendered(*BACKUP_ARGS, release=RELEASE),
        "staging": _render_staging(release_name=RELEASE),
        "staging-with-backup": _render_staging(
            *STAGING_BACKUP_ARGS, release_name=RELEASE
        ),
        "revocation-store": _render_revocation_store(release_name=RELEASE),
        "redis-compat": _render_redis_compat(tmp_path_factory.mktemp("redis-compat")),
    }


@pytest.mark.parametrize("profile", (*PROFILES, *STANDALONE_PROFILES))
def test_every_rendered_pod_template_disables_service_links(
    rendered_profiles: dict[str, list[dict[str, Any]]], profile: str
) -> None:
    pod_specs = _pod_specs(rendered_profiles[profile])

    assert pod_specs, profile
    enabled = sorted(
        name
        for name, pod_spec in pod_specs.items()
        if pod_spec.get("enableServiceLinks") is not False
    )
    assert enabled == [], (
        f"{profile}: pod templates that leave Service-link variables on: {enabled}"
    )


@pytest.mark.parametrize("profile", PROFILES)
def test_service_link_contract_sees_every_chart_workload(
    rendered_profiles: dict[str, list[dict[str, Any]]], profile: str
) -> None:
    names = [name.split("/", 1)[1] for name in _pod_specs(rendered_profiles[profile])]
    found = {
        suffix
        for suffix in CHART_WORKLOAD_SUFFIXES
        for name in names
        if name.endswith(suffix)
    }
    assert found == CHART_WORKLOAD_SUFFIXES, profile
    has_backup = any(name.endswith("-db-backup") for name in names)
    assert has_backup is profile.endswith("-with-backup")


@pytest.mark.parametrize("profile", sorted(STANDALONE_PROFILES))
def test_standalone_chart_renders_its_redis_pod(
    rendered_profiles: dict[str, list[dict[str, Any]]], profile: str
) -> None:
    names = [name for name in _pod_specs(rendered_profiles[profile])]
    assert [name.split("/", 1)[0] for name in names] == ["StatefulSet"], profile
    assert names[0].endswith(STANDALONE_PROFILES[profile]), profile


def test_every_pod_bearing_chart_template_sets_the_field() -> None:
    # Templates that render nothing in the documented value sets (for example a
    # disabled workload) are still held to the contract, in every first-party
    # chart under charts/.
    pod_kind = re.compile(
        r"^kind: (?:Pod|Deployment|StatefulSet|DaemonSet|Job|CronJob)\s*$",
        re.MULTILINE,
    )
    field = re.compile(r"^ +enableServiceLinks: false$", re.MULTILINE)
    charts = sorted(
        path for path in CHARTS.iterdir() if (path / "Chart.yaml").is_file()
    )
    assert [chart.name for chart in charts] == [
        "redis-compat",
        "revocation-store",
        "university-ecosystem",
    ]
    checked = []
    for chart in charts:
        for template in sorted((chart / "templates").glob("*.yaml")):
            text = template.read_text(encoding="utf-8")
            pod_kinds = len(pod_kind.findall(text))
            if not pod_kinds:
                continue
            checked.append(f"{chart.name}/{template.name}")
            assert len(field.findall(text)) == pod_kinds, checked[-1]
    assert checked == [
        "redis-compat/redis.yaml",
        "revocation-store/redis-statefulset.yaml",
        "university-ecosystem/backend-deployment.yaml",
        "university-ecosystem/backup-cronjob.yaml",
        "university-ecosystem/file-processor-deployment.yaml",
        "university-ecosystem/frontend-deployment.yaml",
        "university-ecosystem/gateway-deployment.yaml",
        "university-ecosystem/migration-job.yaml",
        "university-ecosystem/outbox-worker-deployment.yaml",
        "university-ecosystem/partition-maintenance-cronjob.yaml",
        "university-ecosystem/temporal-schema-job.yaml",
        "university-ecosystem/temporal-server.yaml",
        "university-ecosystem/ws-hub-deployment.yaml",
    ]


def _raw_manifest_resources(path: Path) -> list[dict[str, Any]]:
    documents = yaml.safe_load_all(path.read_text(encoding="utf-8"))
    return [item for item in documents if isinstance(item, dict) and "kind" in item]


@pytest.mark.parametrize("manifest", RAW_POD_MANIFESTS)
def test_raw_pod_manifests_disable_service_links(manifest: str) -> None:
    pod_specs = _pod_specs(_raw_manifest_resources(ROOT / manifest))

    assert pod_specs, manifest
    for name, pod_spec in pod_specs.items():
        assert pod_spec.get("enableServiceLinks") is False, f"{manifest}: {name}"


def test_no_raw_manifest_outside_the_policy_fixtures_leaves_service_links_on() -> None:
    # Kyverno policy fixtures are deliberately minimal admission inputs and are
    # never applied; every other pod-bearing manifest under k8s/ is held to the
    # contract, so a new workload cannot skip it.
    fixtures = K8S / "kyverno" / "tests"
    carriers: list[str] = []
    for path in sorted(K8S.rglob("*.yaml")):
        if fixtures in path.parents or path.name == "kustomization.yaml":
            continue
        pod_specs = _pod_specs(_raw_manifest_resources(path))
        if not pod_specs:
            continue
        carriers.append(path.relative_to(ROOT).as_posix())
        for name, pod_spec in pod_specs.items():
            assert pod_spec.get("enableServiceLinks") is False, f"{path.name}: {name}"
    assert carriers == list(RAW_POD_MANIFESTS)
