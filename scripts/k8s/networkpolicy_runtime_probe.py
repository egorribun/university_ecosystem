"""Runtime NetworkPolicy probes.

Run only against a disposable kind cluster created by
scripts/k8s/networkpolicy_runtime_proof.sh. The script:

1. renders the real university-ecosystem and revocation-store NetworkPolicies
   with the same staging-contract arguments the render tests use, for two
   releases (probe-a, probe-b), each in its own namespace;
2. deploys the revocation Redis StatefulSet from the store chart with a generated
   password Secret, and stand-in pods that carry the rendered pod-template labels
   of the file-processor, backend, ws-hub and backup (CronJob) workloads, plus
   Temporal and NATS stand-ins, a host-network link-local listener, unrelated,
   monitoring, Prometheus-labelled and ingress-labelled sources;
3. proves every probe target is reachable before any policy is applied
   (baseline), applies the rendered policies, then runs the probe matrix with a
   same-destination control before and after every denied attempt;
4. runs the application-level checks (authenticated Redis PING, and RS256 JWKS
   acceptance across rotation) in the same enforced cluster;
5. writes a JSON receipt and exits non-zero on any mismatch or inconclusive row.

Optional real-workload phases record their results alongside the stand-in
matrix. The receipt's not_run list states what remains unproven.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib
import json
import re
import sys
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import yaml
from networkpolicy_runtime_app import (
    all_passed,
    jwks_rotation_checks,
    new_redis_password,
    redis_checks,
    redis_ping,
)
from networkpolicy_runtime_kube import (
    Pod,
    apply_objects,
    create_pod,
    cronjob_template_labels,
    find,
    helm_template,
    kubectl,
    kubectl_json,
    pod_template_labels,
    probe_connection,
)
from networkpolicy_runtime_rows import (
    BACKEND_METRICS_PORT,
    BACKEND_PORT,
    LINK_LOCAL_ADDRESS,
    LINK_LOCAL_PORT,
    NATS_PORT,
    OUTBOX_METRICS_PORT,
    PUBLIC_HTTPS_TARGET,
    REDIS_PORT,
    ROWS,
    TEMPORAL_PORT,
    WS_METRICS_PORT,
    WS_PUBLIC_PORT,
    Execute,
    evaluate_rows,
    make_executor,
    measure_baseline,
)
from networkpolicy_runtime_standins import service, stand_in_pod

ROOT = Path(__file__).resolve().parents[2]
BACKEND_DOCKERFILE = ROOT / "backend.Dockerfile"
# The runtime stage of the backend image is the base for every stand-in pod.
RUNTIME_FROM = re.compile(
    r"^FROM (python:\S+@sha256:[0-9a-f]{64}) AS runtime[ \t]*\r?$", re.MULTILINE
)
RELEASES = ("probe-a", "probe-b")
UNRELATED_NS = "probe-unrelated"
MONITORING_NS = "monitoring"
INGRESS_NS = "ingress-nginx"
REDIS_AUTH_OBJECT_NAME = "revocation-redis-credentials"
REDIS_CREDENTIAL_ITEM_REF = "revocation-redis-password"
EXPORTER_INIT = "redis-exporter-password-file"
EXPORTER_CONTAINER = "metrics"
EXPORTER_VOLUME = "redis-exporter-auth"
RECEIPT_SCHEMA = "aud169-188-189-aud438-kind-networkpolicy-receipt/v3"
BACKUP_CRONJOB = "db-backup"
BACKUP_STAND_IN_ENDPOINT = "https://backup-target.probe.invalid:443"
BACKUP_FIXTURE_ENDPOINT = "https://198.18.42.10:443"

Rendered = dict[str, tuple[list[dict[str, Any]], list[dict[str, Any]]]]


def runtime_base_image() -> str:
    """Return the backend runtime stage's digest-pinned Python image, fail closed."""
    text = BACKEND_DOCKERFILE.read_text(encoding="utf-8")
    matches = RUNTIME_FROM.findall(text)
    if len(matches) != 1:
        raise SystemExit(
            f"backend.Dockerfile must have exactly one python runtime FROM, found {len(matches)}"
        )
    return matches[0]


def load_render_contracts() -> tuple[Any, Any]:
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    app = importlib.import_module("tests.test_helm_staging_contract")
    store = importlib.import_module("tests.test_revocation_store_security_contract")
    return app, store


def real_redis_digest(store_contract: Any) -> str:
    """Return the store chart's pinned Redis digest, not the test placeholder."""
    values = yaml.safe_load(Path(store_contract.VALUES).read_text(encoding="utf-8"))
    digest: str = values["redis"]["image"]["digest"]
    return digest


def strip_metrics_exporter(store: list[dict[str, Any]]) -> None:
    """Remove the exporter sidecar and its password-file init from the rendered StatefulSet.

    The chart requires that init to use the private backend image, which kind cannot
    pull. The Redis server, the redis-auth-acl init that installs the password, the
    password Secret and the master Service are left exactly as rendered.
    """
    statefulsets = [r for r in store if r.get("kind") == "StatefulSet"]
    if len(statefulsets) != 1:
        raise SystemExit("expected exactly one revocation Redis StatefulSet")
    spec = statefulsets[0]["spec"]["template"]["spec"]
    spec["initContainers"] = [
        c for c in spec.get("initContainers", []) if c["name"] != EXPORTER_INIT
    ]
    spec["containers"] = [
        c for c in spec["containers"] if c["name"] != EXPORTER_CONTAINER
    ]
    spec["volumes"] = [v for v in spec["volumes"] if v["name"] != EXPORTER_VOLUME]
    if [c["name"] for c in spec["containers"]] != ["redis"]:
        raise SystemExit("revocation Redis pod must keep exactly the redis container")
    if "redis-auth-acl" not in [c["name"] for c in spec["initContainers"]]:
        raise SystemExit("revocation Redis pod lost its redis-auth-acl init container")


def render_app(
    release: str, app_contract: Any, backup_endpoint: str, extra: list[str]
) -> list[dict[str, Any]]:
    return helm_template(
        release,
        app_contract.CHART,
        app_contract.STAGING_VALUES,
        [
            *app_contract._resolved_staging_args("192.0.2.0/24"),
            "--set-string",
            f"fullnameOverride={release}",
            "--set",
            "backup.enabled=true",
            "--set-string",
            f"backup.minioEndpoint={backup_endpoint}",
            *extra,
        ],
        release,
    )


def render_release(
    release: str,
    app_contract: Any,
    store_contract: Any,
    *,
    backup_endpoint: str = BACKUP_STAND_IN_ENDPOINT,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    app = render_app(release, app_contract, BACKUP_STAND_IN_ENDPOINT, [])
    if backup_endpoint != BACKUP_STAND_IN_ENDPOINT:
        # The file processor also consumes the normal application Secret.
        # Only the backup CronJob uses these separate fixture references.
        backup_name = f"{release}-{BACKUP_CRONJOB}"
        cronjob = find(app, "CronJob", backup_name)
        backup = render_app(
            release,
            app_contract,
            backup_endpoint,
            [
                "--show-only",
                "templates/backup-cronjob.yaml",
                "--set-string",
                "applicationSecrets.existingSecret=netpol-backup-s3",
                "--set-string",
                "connections.existingSecret=netpol-backup-source",
            ],
        )
        app[app.index(cronjob)] = find(backup, "CronJob", backup_name)
    store = helm_template(
        f"{release}-bootstrap",
        store_contract.CHART,
        store_contract.VALUES,
        [
            *store_contract._resolved_args(release),
            "--set-string",
            f"redis.image.digest={real_redis_digest(store_contract)}",
        ],
        release,
    )
    strip_metrics_exporter(store)
    return app, store


def assert_rendered_ports(
    app: list[dict[str, Any]], store: list[dict[str, Any]], release: str
) -> None:
    """Fail closed if the rendered chart no longer matches the probe ports."""
    ws_policy = find(app, "NetworkPolicy", f"{release}-ws-hub-policy")
    ws_ports = {
        port["port"]
        for rule in ws_policy["spec"]["ingress"]
        for port in rule.get("ports", [])
    }
    if not {WS_PUBLIC_PORT, WS_METRICS_PORT} <= ws_ports:
        raise SystemExit(
            f"rendered ws-hub ingress ports {sorted(ws_ports)} differ from probe ports"
        )
    backend_policy = find(app, "NetworkPolicy", f"{release}-backend-policy")
    backend_ports = {
        port["port"]
        for rule in backend_policy["spec"]["ingress"]
        for port in rule.get("ports", [])
    }
    if not {BACKEND_PORT, BACKEND_METRICS_PORT} <= backend_ports:
        raise SystemExit(
            f"rendered backend ingress ports {sorted(backend_ports)} differ from probe ports"
        )
    backend_deployment = find(app, "Deployment", f"{release}-backend")
    backend_container = next(
        (
            c
            for c in backend_deployment["spec"]["template"]["spec"]["containers"]
            if c["name"] == "backend"
        ),
        {},
    )
    backend_container_ports = {
        port["containerPort"] for port in backend_container.get("ports", [])
    }
    if BACKEND_METRICS_PORT not in backend_container_ports:
        raise SystemExit(
            f"rendered backend container ports {sorted(backend_container_ports)} differ from probe ports"
        )
    outbox_policy = find(app, "NetworkPolicy", f"{release}-outbox-worker-policy")
    outbox_ports = {
        port["port"]
        for rule in outbox_policy["spec"]["ingress"]
        for port in rule.get("ports", [])
    }
    if OUTBOX_METRICS_PORT not in outbox_ports:
        raise SystemExit(
            f"rendered outbox-worker ingress ports {sorted(outbox_ports)} differ from probe ports"
        )
    outbox_deployment = find(app, "Deployment", f"{release}-outbox-worker")
    outbox_container = next(
        (
            c
            for c in outbox_deployment["spec"]["template"]["spec"]["containers"]
            if c["name"] == "outbox-worker"
        ),
        {},
    )
    outbox_container_ports = {
        port["containerPort"] for port in outbox_container.get("ports", [])
    }
    if OUTBOX_METRICS_PORT not in outbox_container_ports:
        raise SystemExit(
            f"rendered outbox-worker container ports {sorted(outbox_container_ports)} differ from probe ports"
        )
    # The backup workload is rendered with backup.enabled=true; its policy must
    # select the CronJob pod template and admit TCP/443 only as public egress.
    find(app, "CronJob", f"{release}-{BACKUP_CRONJOB}")
    backup_policy = find(app, "NetworkPolicy", f"{release}-backup-policy")
    if (
        backup_policy["spec"]["podSelector"]["matchLabels"].get(
            "app.kubernetes.io/component"
        )
        != "backup"
    ):
        raise SystemExit("rendered backup policy does not select the backup component")
    backup_public = [
        port
        for rule in backup_policy["spec"]["egress"]
        for port in rule.get("ports", [])
        if port.get("port") == 443
    ]
    if not backup_public:
        raise SystemExit("rendered backup policy lacks the TCP/443 public egress rule")
    find(store, "StatefulSet", f"{release}-revocation-redis-master")
    find(store, "Service", f"{release}-revocation-redis-master")


def render_all(*, backup_endpoint: str = BACKUP_STAND_IN_ENDPOINT) -> Rendered:
    app_contract, store_contract = load_render_contracts()
    rendered: Rendered = {}
    for release in RELEASES:
        endpoint = backup_endpoint if release == "probe-a" else BACKUP_STAND_IN_ENDPOINT
        app, store = render_release(
            release, app_contract, store_contract, backup_endpoint=endpoint
        )
        assert_rendered_ports(app, store, release)
        rendered[release] = (app, store)
    return rendered


def namespace_objects() -> list[dict[str, Any]]:
    names = [*RELEASES, UNRELATED_NS, MONITORING_NS, INGRESS_NS]
    return [
        {
            "apiVersion": "v1",
            "kind": "Namespace",
            "metadata": {
                "name": name,
                "labels": {
                    "probe-run": "aud169-188-189",
                    "kubernetes.io/metadata.name": name,
                },
            },
        }
        for name in names
    ]


def credential_secret(namespace: str, password: str) -> dict[str, Any]:
    # The value is passed through the API only; it is never printed or recorded.
    return {
        "apiVersion": "v1",
        "kind": "Secret",
        "metadata": {"name": REDIS_AUTH_OBJECT_NAME, "namespace": namespace},
        "type": "Opaque",
        "stringData": {REDIS_CREDENTIAL_ITEM_REF: password},
    }


def apply_store_workloads(release: str, store: list[dict[str, Any]]) -> None:
    """Apply the real revocation Redis workloads, without their NetworkPolicies."""
    workloads = [r for r in store if r.get("kind") != "NetworkPolicy"]
    apply_objects(workloads)
    kubectl(
        "-n",
        release,
        "rollout",
        "status",
        f"statefulset/{release}-revocation-redis-master",
        "--timeout=300s",
    )


def standin_objects(
    rendered: Rendered, base_image: str
) -> tuple[list[dict[str, Any]], dict[str, Pod]]:
    objects: list[dict[str, Any]] = []
    specs: dict[str, Pod] = {}

    def add_pod(
        key: str,
        namespace: str,
        name: str,
        labels: dict[str, str],
        *,
        host_network: bool = False,
        **listen: str,
    ) -> None:
        objects.append(
            stand_in_pod(
                namespace,
                name,
                {**labels, "probe-role": key},
                base_image,
                listen.get("tcp", ""),
                listen.get("udp", ""),
                host_network=host_network,
            )
        )
        specs[key] = Pod(namespace, name)

    for release in RELEASES:
        app, _store = rendered[release]
        short = release.split("-")[-1]
        add_pod(
            f"{short}-fp",
            release,
            f"{release}-file-processor",
            pod_template_labels(app, "Deployment", f"{release}-file-processor"),
        )
        add_pod(
            f"{short}-backend",
            release,
            f"{release}-backend",
            pod_template_labels(app, "Deployment", f"{release}-backend"),
            tcp=f"{BACKEND_PORT},{BACKEND_METRICS_PORT}",
        )
        add_pod(
            f"{short}-ws",
            release,
            f"{release}-ws-hub",
            pod_template_labels(app, "Deployment", f"{release}-ws-hub"),
            tcp=f"{WS_PUBLIC_PORT},{WS_METRICS_PORT}",
        )
        objects.append(
            service(
                release,
                f"{short}-backend-svc",
                {"probe-role": f"{short}-backend"},
                BACKEND_PORT,
            )
        )
    # Other chart workloads in probe-a: each is selected by the release default-deny,
    # so its public egress is governed by the rendered policy and not by the namespace.
    app_a, _store_a = rendered["probe-a"]
    for component in ("gateway", "frontend", "outbox-worker"):
        add_pod(
            f"a-{component.split('-')[0]}",
            "probe-a",
            f"probe-a-{component}-stand-in",
            pod_template_labels(app_a, "Deployment", f"probe-a-{component}"),
            tcp=str(OUTBOX_METRICS_PORT) if component == "outbox-worker" else "",
        )
    # Backup CronJob pod template labels (backup.enabled=true in every release).
    add_pod(
        "a-backup",
        "probe-a",
        "probe-a-backup-stand-in",
        cronjob_template_labels(app_a, f"probe-a-{BACKUP_CRONJOB}"),
    )
    # Temporal and NATS stand-ins: the file-processor egresses to Temporal only,
    # and the NATS one proves that it has no way to NATS. Labels are the chart's
    # app.kubernetes.io/name selectors only, so no release default-deny applies.
    add_pod(
        "a-temporal",
        "probe-a",
        "temporal-0",
        {"app.kubernetes.io/name": "temporal"},
        tcp=str(TEMPORAL_PORT),
    )
    add_pod(
        "a-nats",
        "probe-a",
        "nats-0",
        {"app.kubernetes.io/name": "nats"},
        tcp=str(NATS_PORT),
    )
    add_pod("unrelated", UNRELATED_NS, "untrusted-source", {"app": "untrusted"})
    add_pod(
        "decoy",
        UNRELATED_NS,
        "decoy-listener",
        {"app": "decoy"},
        tcp="80,443,53",
        udp="53",
    )
    objects.append(service(UNRELATED_NS, "decoy-443-svc", {"probe-role": "decoy"}, 443))
    # Same selector labels as the release dependencies, but in an unselected namespace.
    add_pod(
        "decoy-temporal",
        UNRELATED_NS,
        "decoy-temporal-0",
        {"app.kubernetes.io/name": "temporal"},
        tcp=str(TEMPORAL_PORT),
    )
    add_pod(
        "decoy-nats",
        UNRELATED_NS,
        "decoy-nats-0",
        {"app.kubernetes.io/name": "nats"},
        tcp=str(NATS_PORT),
    )
    # Host-network listener on the kind node at LINK_LOCAL_ADDRESS:LINK_LOCAL_PORT.
    # Host-network traffic is not subject to pod NetworkPolicy, so it is the
    # same-destination control for every denied link-local attempt.
    add_pod(
        "linklocal",
        UNRELATED_NS,
        "host-linklocal",
        {"app": "host-linklocal"},
        host_network=True,
        tcp=str(LINK_LOCAL_PORT),
    )
    add_pod(
        "prometheus",
        MONITORING_NS,
        "prometheus-0",
        {"app.kubernetes.io/name": "prometheus"},
    )
    add_pod("monitoring-other", MONITORING_NS, "other-0", {"app": "other"})
    add_pod(
        "ingress",
        INGRESS_NS,
        "ingress-controller",
        {"app.kubernetes.io/name": "ingress-nginx"},
    )
    return objects, specs


def wait_ready(namespace: str) -> None:
    kubectl(
        "-n",
        namespace,
        "wait",
        "--for=condition=Ready",
        "pod",
        "--all",
        "--timeout=300s",
    )


def resolve_pod(pod: Pod) -> None:
    info = kubectl_json("-n", pod.namespace, "get", "pod", pod.name, "-o", "json")
    uid = info["metadata"]["uid"]
    if pod.created is not None and (
        (pod.created.namespace, pod.created.name) != (pod.namespace, pod.name)
        or pod.created.uid != uid
    ):
        raise ValueError("created fixture identity changed")
    pod.ip = info["status"]["podIP"]
    pod.uid = uid


def cluster_ip(namespace: str, name: str) -> str:
    address: str = kubectl_json("-n", namespace, "get", "service", name, "-o", "json")[
        "spec"
    ]["clusterIP"]
    return address


def build_targets(pods: dict[str, Pod], kube_dns_ip: str) -> dict[str, tuple[str, int]]:
    redis_service = {
        release: cluster_ip(release, f"{release}-revocation-redis-master")
        for release in RELEASES
    }
    return {
        "a-backend-pod": (pods["a-backend"].ip, BACKEND_PORT),
        "b-backend-pod": (pods["b-backend"].ip, BACKEND_PORT),
        "a-backend-svc": (cluster_ip("probe-a", "a-backend-svc"), BACKEND_PORT),
        "a-backend-metrics": (pods["a-backend"].ip, BACKEND_METRICS_PORT),
        "a-outbox-metrics": (pods["a-outbox"].ip, OUTBOX_METRICS_PORT),
        "a-redis-pod": (pods["a-redis"].ip, REDIS_PORT),
        "b-redis-pod": (pods["b-redis"].ip, REDIS_PORT),
        "a-redis-svc": (redis_service["probe-a"], REDIS_PORT),
        "a-ws-public": (pods["a-ws"].ip, WS_PUBLIC_PORT),
        "a-ws-metrics": (pods["a-ws"].ip, WS_METRICS_PORT),
        "a-temporal-pod": (pods["a-temporal"].ip, TEMPORAL_PORT),
        "a-nats-pod": (pods["a-nats"].ip, NATS_PORT),
        "decoy-temporal-pod": (pods["decoy-temporal"].ip, TEMPORAL_PORT),
        "decoy-nats-pod": (pods["decoy-nats"].ip, NATS_PORT),
        "decoy-pod-443": (pods["decoy"].ip, 443),
        "decoy-pod-80": (pods["decoy"].ip, 80),
        "decoy-pod-53": (pods["decoy"].ip, 53),
        "decoy-svc-443": (cluster_ip(UNRELATED_NS, "decoy-443-svc"), 443),
        "link-local-443": (LINK_LOCAL_ADDRESS, LINK_LOCAL_PORT),
        "kube-dns-udp": (kube_dns_ip, 53),
        "kube-dns-tcp": (kube_dns_ip, 53),
        "public-https": (PUBLIC_HTTPS_TARGET, 443),
    }


def set_up_cluster(
    base_image: str,
    rendered: Rendered,
    passwords: dict[str, str],
    *,
    own_ws: bool = False,
) -> dict[str, Pod]:
    apply_objects(namespace_objects())
    for release in RELEASES:
        apply_objects([credential_secret(release, passwords[release])])
        apply_store_workloads(release, rendered[release][1])
    objects, pods = standin_objects(rendered, base_image)
    if own_ws:
        target = pods["a-ws"]
        matches = [
            obj
            for obj in objects
            if obj.get("kind") == "Pod"
            and obj.get("metadata", {}).get("namespace") == "probe-a"
            and obj.get("metadata", {}).get("name") == "probe-a-ws-hub"
        ]
        if (
            (target.namespace, target.name) != ("probe-a", "probe-a-ws-hub")
            or len(matches) != 1
            or matches[0].get("metadata", {}).get("labels", {}).get("probe-role")
            != "a-ws"
        ):
            raise ValueError("ambiguous ws-hub fixture")
        fixture = matches[0]
        target.created = create_pod(fixture)
        objects = [obj for obj in objects if obj is not fixture]
    apply_objects(objects)
    for namespace in [*RELEASES, UNRELATED_NS, MONITORING_NS, INGRESS_NS]:
        wait_ready(namespace)
    for release in RELEASES:
        pods[release.split("-")[-1] + "-redis"] = Pod(
            release, f"{release}-revocation-redis-master-0"
        )
    for pod in pods.values():
        resolve_pod(pod)
    return pods


def apply_policies(rendered: Rendered) -> list[dict[str, Any]]:
    applied: list[dict[str, Any]] = []
    for release in RELEASES:
        app, store = rendered[release]
        for policy in [r for r in app + store if r.get("kind") == "NetworkPolicy"]:
            policy["metadata"]["namespace"] = release
            applied.append(policy)
    apply_objects(applied)
    time.sleep(10)  # Calico programs policy asynchronously; this fixed wait is bounded.
    return applied


def policy_summary(applied: list[dict[str, Any]]) -> list[dict[str, str]]:
    return [
        {
            "namespace": policy["metadata"]["namespace"],
            "name": policy["metadata"]["name"],
            "spec_sha256": hashlib.sha256(
                json.dumps(policy["spec"], sort_keys=True).encode()
            ).hexdigest(),
        }
        for policy in applied
    ]


def resolver_status(
    pods: dict[str, Pod], kube_dns_ip: str, kubernetes_ip: str, execute: Execute
) -> dict[str, Any]:
    dns_observed = execute("a-fp", "kube-dns-udp", "dns-udp", "")
    resolver = probe_connection(pods["a-fp"], "tcp", kube_dns_ip, 53)
    resolv = kubectl(
        "-n", "probe-a", "exec", pods["a-fp"].name, "--", "cat", "/etc/resolv.conf"
    ).stdout
    nameservers = [
        line.split()[1] for line in resolv.splitlines() if line.startswith("nameserver")
    ]
    ok = (
        nameservers == [kube_dns_ip]
        and resolver.get("result") == "connected"
        and dns_observed.get("result") == "dns-answer"
        and kubernetes_ip in dns_observed.get("answers", [])
    )
    return {
        "nameservers": nameservers,
        "expected": kube_dns_ip,
        "verdict": "pass" if ok else "fail",
    }


def not_run_items() -> list[dict[str, str]]:
    return [
        {
            "finding": "AUD-188",
            "check": "file-processor process JWKS refresher and gRPC ProcessFile acceptance",
            "reason": (
                "the file-processor cannot reach its serving state in kind: "
                "cmd/file-processor/main.go requires Temporal at startup. "
                "The stand-in consumer verifies the same RS256 and JWKS contract, "
                "without the refresher"
            ),
        },
        {
            "finding": "AUD-169",
            "check": "revoked and unrevoked token pair through the file-processor",
            "reason": "requires the file-processor process",
        },
        {
            "finding": "AUD-189",
            "check": "backup job image behaviour",
            "reason": (
                "the backup CronJob's real pg_dump and rclone images are not run; the "
                "backup policy is proven through a stand-in pod with the CronJob's pod-template "
                "labels, so the probes show policy enforcement, not the dump or upload"
            ),
        },
        {
            "finding": "AUD-438",
            "check": "metrics exposition content",
            "reason": (
                "the stand-in metrics listener answers any GET with HTTP 200; the policy "
                "rows prove reachability on /metrics, not the ws-hub metrics payload"
            ),
        },
        {
            "finding": "AUD-438",
            "check": "actual ws-hub restricted peers",
            "reason": (
                "the policy matrix tests restricted peers against stand-in targets, "
                "not actual ws-hub replicas"
            ),
        },
        {
            "finding": "AUD-438",
            "check": "actual Prometheus server",
            "reason": "a source-bound scrape by an actual Prometheus server is not yet established",
        },
        {
            "finding": "AUD-438",
            "check": "actual ingress controller and public HTTP route",
            "reason": (
                "the ingress-labelled source is a Python stand-in; the existing "
                "matrix does not exercise an ingress controller or its public route"
            ),
        },
    ]


def run_app_checks(
    pods: dict[str, Pod],
    passwords: dict[str, str],
    redis_ips: dict[str, str],
) -> dict[str, Any]:
    def live_control() -> dict[str, Any]:
        return redis_ping(pods["a-fp"], redis_ips["probe-a"], passwords["probe-a"])

    redis_result = redis_checks(
        pods["a-fp"],
        pods["unrelated"],
        redis_ips["probe-a"],
        passwords["probe-a"],
        live_control,
    )
    jwks_result = jwks_rotation_checks(
        pods["a-fp"],
        pods["a-backend"],
        f"http://{pods['a-backend'].ip}:{BACKEND_PORT}/.well-known/jwks.json",
    )
    return {
        "AUD-169": {
            "checks": redis_result,
            "verdict": "pass" if all_passed(redis_result) else "fail",
        },
        "AUD-188": {
            "checks": jwks_result,
            "verdict": "pass" if all_passed(jwks_result) else "fail",
        },
    }


def backup_fixture_files(ca_file: Path, credentials_file: Path) -> tuple[str, str, str]:
    for path, maximum in ((ca_file, 64 * 1024), (credentials_file, 1024)):
        if (
            path.is_symlink()
            or not path.is_file()
            or not 0 < path.stat().st_size <= maximum
        ):
            raise ValueError("invalid backup fixture input file")
    ca_certificate = ca_file.read_text(encoding="ascii")
    credentials = re.fullmatch(
        r"AWS_ACCESS_KEY_ID=([0-9a-f]{16,128})\n"
        r"AWS_SECRET_ACCESS_KEY=([0-9a-f]{16,128})\n",
        credentials_file.read_text(encoding="ascii"),
    )
    if credentials is None:
        raise ValueError("invalid backup fixture credentials file")
    return ca_certificate, credentials[1], credentials[2]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--receipt", required=True, type=Path)
    parser.add_argument("--kubernetes-version", required=True)
    parser.add_argument("--node-image", required=True)
    parser.add_argument("--calico-sha256", required=True)
    parser.add_argument("--real-processor-image")
    parser.add_argument("--diagnostic-image")
    parser.add_argument("--source-sha")
    parser.add_argument("--real-ws-image")
    parser.add_argument("--backup-endpoint", choices=[BACKUP_FIXTURE_ENDPOINT])
    parser.add_argument("--backup-ca-file", type=Path)
    parser.add_argument("--backup-credentials-file", type=Path)
    args = parser.parse_args()
    if any(
        (args.real_processor_image, args.diagnostic_image, args.source_sha)
    ) and not all((args.real_processor_image, args.diagnostic_image, args.source_sha)):
        parser.error(
            "all source-bound real-processor image arguments are required together"
        )
    real_ws_image = getattr(args, "real_ws_image", None)
    if real_ws_image and not all(
        (args.real_processor_image, args.diagnostic_image, args.source_sha)
    ):
        parser.error("real ws-hub requires the source-bound real-processor phase")
    backup_endpoint = getattr(args, "backup_endpoint", None)
    backup_ca_file = getattr(args, "backup_ca_file", None)
    backup_credentials_file = getattr(args, "backup_credentials_file", None)
    backup_fixture = None
    if any((backup_endpoint, backup_ca_file, backup_credentials_file)):
        if not all(
            (backup_endpoint, backup_ca_file, backup_credentials_file, args.source_sha)
        ):
            parser.error(
                "real backup requires its endpoint, CA, credentials and source SHA"
            )
        if not re.fullmatch(r"[0-9a-f]{40}", args.source_sha):
            parser.error("real backup requires a full source SHA")
        try:
            backup_fixture = backup_fixture_files(
                backup_ca_file, backup_credentials_file
            )
        except (OSError, ValueError):
            parser.error("invalid real backup fixture input")

    started = datetime.now(UTC).isoformat()
    base_image = runtime_base_image()
    rendered = (
        render_all(backup_endpoint=backup_endpoint) if backup_endpoint else render_all()
    )
    passwords = {release: new_redis_password() for release in RELEASES}
    if real_ws_image:
        pods = set_up_cluster(base_image, rendered, passwords, own_ws=True)
    else:
        pods = set_up_cluster(base_image, rendered, passwords)

    kube_dns_ip = cluster_ip("kube-system", "kube-dns")
    kubernetes_ip = cluster_ip("default", "kubernetes")
    targets = build_targets(pods, kube_dns_ip)
    execute = make_executor(pods, targets)
    rows_baseline = measure_baseline(ROWS, execute, kubernetes_ip)
    redis_ip = {"probe-a": pods["a-redis"].ip, "probe-b": pods["b-redis"].ip}
    app_baseline = redis_ping(pods["a-fp"], redis_ip["probe-a"], passwords["probe-a"])

    applied = apply_policies(rendered)
    results = evaluate_rows(ROWS, rows_baseline, execute, kubernetes_ip)
    resolver = resolver_status(pods, kube_dns_ip, kubernetes_ip, execute)
    app_level = run_app_checks(pods, passwords, redis_ip)

    rows_pass = all(entry["verdict"] == "pass" for entry in results)
    app_pass = all(section["verdict"] == "pass" for section in app_level.values())
    baseline_pass = app_baseline.get("result") == "redis-pong"
    all_pass = (
        rows_pass and app_pass and baseline_pass and resolver["verdict"] == "pass"
    )
    # Original40 rows/baselines remain independent and unmodified. Real process
    # setup cannot overwrite their measured observations or turn failure to pass.
    matrix_pass = all_pass
    real_processor = {
        "verdict": "not_run",
        "reason": "real-process images not provided",
    }
    remaining = not_run_items()
    receipt = {
        "schema": RECEIPT_SCHEMA,
        "source_sha": args.source_sha,
        "started_utc": started,
        "finished_utc": datetime.now(UTC).isoformat(),
        "cluster": {
            "kubernetes": args.kubernetes_version,
            "node_image": args.node_image,
            "cni": "calico",
            "calico_manifest_sha256": args.calico_sha256,
            "ip_family": "ipv4",
            "stand_in_image": base_image,
            "workloads": (
                "revocation Redis from the store chart (metrics init on the Python base image); "
                "file-processor, backend and ws-hub are stand-in pods with rendered labels"
            ),
        },
        "redis": {
            "credential_secret": f"{REDIS_AUTH_OBJECT_NAME}/{REDIS_CREDENTIAL_ITEM_REF}",
            "credential_value": "generated per run and not recorded",
            "baseline_authenticated_ping": app_baseline.get("result"),
        },
        "resolver": resolver,
        "kubernetes_service_answer": kubernetes_ip,
        "pods": {
            key: {"namespace": p.namespace, "name": p.name, "ip": p.ip, "uid": p.uid}
            for key, p in pods.items()
        },
        "policies": policy_summary(applied),
        "probes": results,
        "app_level": app_level,
        "not_run": remaining,
        "matrix_verdict": "pass" if matrix_pass else "fail",
        "real_processor": real_processor,
        "real_ws_hub": {
            "verdict": "not_run",
            "reason": (
                "awaiting successful real-processor phase"
                if real_ws_image
                else "real ws-hub image not provided"
            ),
        },
        "verdict": "pass" if all_pass else "fail",
    }

    def persist_receipt() -> None:
        args.receipt.parent.mkdir(parents=True, exist_ok=True)
        temporary = args.receipt.with_suffix(".tmp")
        temporary.write_text(
            json.dumps(receipt, indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
        temporary.replace(args.receipt)

    if args.real_processor_image:
        # Persist completed matrix evidence before long startup/refresh waits.
        # An interrupted real phase leaves an explicitly non-positive receipt.
        receipt["matrix_finished_utc"] = receipt["finished_utc"]
        receipt["finished_utc"] = None
        receipt["real_processor"] = {
            "verdict": "in_progress",
            "scope": "probe-a both replicas; real probe-b not_run",
        }
        receipt["verdict"] = "inconclusive"
        persist_receipt()
        from networkpolicy_runtime_real_fp import actual_processor_phase

        real_processor = actual_processor_phase(
            ROOT,
            rendered,
            pods,
            passwords,
            python_image=base_image,
            processor_image=args.real_processor_image,
            diagnostic_image=args.diagnostic_image,
            source_sha=args.source_sha,
        )
        all_pass = matrix_pass and real_processor["verdict"] == "pass"
        receipt["real_processor"] = real_processor
        if real_processor["verdict"] == "pass":
            receipt["not_run"] = [
                item
                for item in remaining
                if item["finding"] not in {"AUD-169", "AUD-188"}
            ]
        if real_ws_image and real_processor["verdict"] == "pass":
            receipt["real_ws_hub"] = {
                "verdict": "in_progress",
                "scope": "authorized positive scrape only",
            }
            persist_receipt()
            from networkpolicy_runtime_real_ws import (
                actual_ws_phase,
                valid_prometheus_proof,
            )

            real_ws = actual_ws_phase(
                ROOT,
                rendered,
                pods,
                passwords,
                python_image=base_image,
                image=real_ws_image,
                source_sha=args.source_sha,
            )
            receipt["real_ws_hub"] = real_ws
            python_scrape = real_ws.get("python_scrape")
            if (
                isinstance(python_scrape, dict)
                and python_scrape.get("verdict") == "pass"
            ):
                receipt["not_run"] = [
                    item
                    for item in receipt["not_run"]
                    if item["check"] != "metrics exposition content"
                ]
            prometheus = real_ws.get("prometheus")
            actual_prometheus_pass = real_ws[
                "verdict"
            ] == "pass" and valid_prometheus_proof(
                prometheus, real_ws.get("replicas"), projected=True
            )
            if real_ws["verdict"] == "pass" and not actual_prometheus_pass:
                real_ws = {
                    **real_ws,
                    "verdict": "inconclusive",
                    "stage": "real-prometheus",
                }
                receipt["real_ws_hub"] = real_ws
            all_pass = all_pass and actual_prometheus_pass
            if actual_prometheus_pass:
                receipt["not_run"] = [
                    item
                    for item in receipt["not_run"]
                    if item["check"] != "actual Prometheus server"
                ]
            restricted = real_ws.get("restricted_scrapes")
            if (
                real_ws["verdict"] == "pass"
                and isinstance(restricted, list)
                and restricted
                and all(check.get("verdict") == "pass" for check in restricted)
            ):
                receipt["not_run"] = [
                    item
                    for item in receipt["not_run"]
                    if item["check"] != "actual ws-hub restricted peers"
                ]
        elif real_ws_image:
            receipt["real_ws_hub"] = {
                "verdict": "not_run",
                "reason": "real-processor phase did not pass",
            }
        receipt["finished_utc"] = datetime.now(UTC).isoformat()
        receipt["verdict"] = "pass" if all_pass else "fail"
    if backup_fixture is not None:
        real_backup = {
            "verdict": "not_run",
            "reason": "the original matrix did not pass",
        }
        if matrix_pass:
            receipt["finished_utc"] = None
            receipt["verdict"] = "inconclusive"
            receipt["real_backup"] = {"verdict": "in_progress"}
            persist_receipt()
            from networkpolicy_runtime_backup_phase import run_backup_phase

            ca_certificate, access_key, secret_key = backup_fixture
            real_backup = run_backup_phase(
                find(rendered["probe-a"][0], "CronJob", f"probe-a-{BACKUP_CRONJOB}"),
                ca_certificate=ca_certificate,
                access_key=access_key,
                secret_key=secret_key,
            )
            all_pass = all_pass and real_backup["verdict"] == "pass"
            if "backup_job" in real_backup:
                receipt["not_run"] = [
                    item
                    for item in receipt["not_run"]
                    if item["check"] != "backup job image behaviour"
                ]
        receipt["real_backup"] = {**real_backup, "fixture_endpoint": backup_endpoint}
        receipt["finished_utc"] = datetime.now(UTC).isoformat()
        receipt["verdict"] = "pass" if all_pass else "fail"
    persist_receipt()
    failed = [r["probe_id"] for r in results if r["verdict"] != "pass"]
    print(
        f"probes={len(results)} failed_or_inconclusive={len(failed)} verdict={receipt['verdict']}"
    )
    for probe_id in failed:
        print(f"  not pass: {probe_id}")
    return 0 if all_pass else 1


if __name__ == "__main__":
    sys.exit(main())
