"""Contract and hardening tests for Kubernetes, Helm, Caddy, and observability configs."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parents[1]
CHART_TEMPLATES = ROOT / "charts" / "university-ecosystem" / "templates"


def _read(relative_path: str) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


def _load_yaml_docs(relative_path: str) -> list[dict[str, Any]]:
    return [
        doc for doc in yaml.safe_load_all(_read(relative_path)) if isinstance(doc, dict)
    ]


def test_nats_network_policy_scopes_dns_and_splits_ports() -> None:
    content = _read("charts/university-ecosystem/templates/nats-networkpolicy.yaml")
    assert ".Values.networkPolicy.dns.namespaceSelector" in content
    assert ".Values.networkPolicy.dns.podSelector" in content
    assert ".Values.networkPolicy.prometheus.namespaceSelector" in content
    assert ".Values.networkPolicy.prometheus.podSelector" in content
    assert "port: 4222" in content
    assert "port: 6222" in content
    assert "port: 8222" in content
    # Client pods must not be combined into the cluster/monitoring port stanza.
    client_block = content.split("port: 6222", maxsplit=1)[0]
    assert "nats-client" in client_block
    assert "port: 8222" not in client_block


def test_network_policies_scope_prometheus_and_ingress_pod_selectors() -> None:
    helm_np = _read("charts/university-ecosystem/templates/network-policy.yaml")
    assert helm_np.count(".Values.networkPolicy.prometheus.podSelector") >= 3

    backend_docs = _load_yaml_docs("k8s/backend/network-policy.yaml")
    backend_ingress = backend_docs[0]["spec"]["ingress"]
    prometheus_rules = [
        rule
        for rule in backend_ingress
        if any(
            (peer.get("namespaceSelector") or {})
            .get("matchLabels", {})
            .get("kubernetes.io/metadata.name")
            == "monitoring"
            for peer in rule.get("from", [])
        )
    ]
    assert prometheus_rules
    assert any("podSelector" in peer for peer in prometheus_rules[0]["from"])

    frontend_docs = _load_yaml_docs("k8s/frontend/network-policy.yaml")
    frontend_ingress = frontend_docs[0]["spec"]["ingress"]
    ingress_peers = frontend_ingress[0]["from"]
    assert any("podSelector" in peer for peer in ingress_peers)


def test_apply_raw_k8s_hardens_dns_vault_url_and_latest_check() -> None:
    script = _read("scripts/apply_raw_k8s.sh")
    assert "validate_dns_name()" in script
    assert "^https://[A-Za-z0-9][A-Za-z0-9.-]*" in script
    assert "grep -Eiq" in script
    assert "validate_dns_name GATEWAY_CLASS_NAME" in script
    assert (
        "for name in CERT_MANAGER_ISSUER_NAME FRONTEND_HOST API_HOST TLS_SECRET_NAME"
        in script
    )


def test_graceful_shutdown_and_frontend_pdb_without_adding_templates() -> None:
    backend_k8s = _load_yaml_docs("k8s/backend/deployment.yaml")[0]
    frontend_k8s = _load_yaml_docs("k8s/frontend/deployment.yaml")[0]
    assert (
        backend_k8s["spec"]["template"]["spec"]["terminationGracePeriodSeconds"] >= 40
    )
    assert (
        frontend_k8s["spec"]["template"]["spec"]["terminationGracePeriodSeconds"] >= 45
    )

    backend_tpl = _read("charts/university-ecosystem/templates/backend-deployment.yaml")
    frontend_tpl = _read(
        "charts/university-ecosystem/templates/frontend-deployment.yaml"
    )
    outbox_tpl = _read(
        "charts/university-ecosystem/templates/outbox-worker-deployment.yaml"
    )
    assert "terminationGracePeriodSeconds: 40" in backend_tpl
    assert "preStop:" in backend_tpl
    assert "terminationGracePeriodSeconds: 45" in frontend_tpl
    assert "preStop:" in frontend_tpl
    assert "terminationGracePeriodSeconds: 30" in outbox_tpl

    pdb_tpl = _read("charts/university-ecosystem/templates/pdb.yaml")
    assert "app.kubernetes.io/component: frontend" in pdb_tpl

    yaml_templates = sorted(CHART_TEMPLATES.glob("*.yaml"))
    # 31 workload templates and the two of the in-chart Temporal server.
    assert len(yaml_templates) == 33


def test_helm_rbac_maps_camelcase_values_and_assigns_job_service_accounts() -> None:
    rbac = _read("charts/university-ecosystem/templates/rbac.yaml")
    for key in (
        "wsHub",
        "fileProcessor",
        "outboxWorker",
        "partitionMaintenance",
    ):
        assert f'"{key}"' in rbac
    assert "rules: []" in rbac
    assert '"partition-maintenance"' in rbac

    # migration-job is a Helm pre-install/pre-upgrade hook that runs before
    # regular chart ServiceAccounts exist, so it intentionally omits
    # serviceAccountName while setting automountServiceAccountToken: false.
    migration_job = _read("charts/university-ecosystem/templates/migration-job.yaml")
    partition_job = _read(
        "charts/university-ecosystem/templates/partition-maintenance-cronjob.yaml"
    )
    assert "serviceAccountName:" not in migration_job
    assert "automountServiceAccountToken: false" in migration_job
    assert (
        "serviceAccountName: {{ .Release.Name }}-partition-maintenance" in partition_job
    )


def test_helm_dev_secrets_support_both_s3_and_minio_backends() -> None:
    secrets_tpl = _read("charts/university-ecosystem/templates/secrets.yaml")
    assert (
        'has .Values.backend.config.storageBackend (list "s3" "minio")' in secrets_tpl
    )


def test_caddy_dockerfile_declares_explicit_numeric_uid_and_gid() -> None:
    dockerfile = _read("services/caddy/Dockerfile")
    assert "addgroup -S -g 101 caddy" in dockerfile
    assert "adduser -S -D -H -u 100 -G caddy caddy" in dockerfile
    assert "USER 100:101" in dockerfile


def test_prometheus_and_gateway_alert_rules_use_valid_queries_and_runbooks() -> None:
    prom_docs = _load_yaml_docs("k8s/monitoring/prometheus-rules.yaml")
    rules = [
        rule
        for group in prom_docs[0]["spec"]["groups"]
        for rule in group.get("rules", [])
    ]
    by_alert = {rule["alert"]: rule for rule in rules if "alert" in rule}
    assert (
        'grpc_server_handling_seconds_bucket{job="spicedb"}'
        in by_alert["SpiceDBLatencyHigh"]["expr"]
    )
    assert (
        "rate(redis_evicted_keys_total[5m])" in by_alert["ValkeyEvictionSpike"]["expr"]
    )

    gateway_alerts = _read("infrastructure/observability/alerts/gateway.yaml")
    assert "GATEWAY_L1_CACHE_MAX_SIZE" not in gateway_alerts
    assert "https://github.com/university-ecosystem/" not in gateway_alerts


def test_loki_retention_and_grafana_tempo_loki_mapping() -> None:
    loki = _load_yaml_docs("infrastructure/observability/loki.yaml")[0]
    assert loki["compactor"]["retention_enabled"] is True
    assert loki["compactor"]["delete_request_store"] == "filesystem"

    datasources = _load_yaml_docs(
        "infrastructure/observability/grafana/provisioning/datasources/datasources.yaml"
    )[0]["datasources"]
    tempo = next(ds for ds in datasources if ds.get("uid") == "tempo")
    traces_to_logs = tempo["jsonData"]["tracesToLogs"]
    assert "compose_service" in traces_to_logs["tags"]
    assert {"key": "service.name", "value": "compose_service"} in traces_to_logs[
        "mappedTags"
    ]


def test_chaos_manifests_target_university_ecosystem_namespace_and_helm_labels() -> (
    None
):
    chaos_names = (
        "gateway-backend-disconnect.yaml",
        "nats-chaos.yaml",
        "network-delay.yaml",
        "network-loss.yaml",
        "pod-failure.yaml",
        "redis-chaos.yaml",
    )
    for name in chaos_names:
        path = ROOT / "k8s" / "chaos" / name
        docs = [
            doc
            for doc in yaml.safe_load_all(path.read_text(encoding="utf-8"))
            if isinstance(doc, dict)
        ]
        assert docs, path.name
        for doc in docs:
            assert doc["metadata"]["namespace"] == "university-ecosystem", path.name
            selector = doc["spec"]["selector"]
            assert "university-ecosystem" in selector["namespaces"], path.name
            labels = selector["labelSelectors"]
            assert (
                "app.kubernetes.io/component" in labels
                or "app.kubernetes.io/name" in labels
            ), path.name


def test_spire_and_flagd_manifests_hardening() -> None:
    spire_agent = _load_yaml_docs("k8s/spire/spire-agent.yaml")
    daemonset = next(d for d in spire_agent if d.get("kind") == "DaemonSet")
    pod_spec = daemonset["spec"]["template"]["spec"]
    init_container = pod_spec["initContainers"][0]
    assert init_container["imagePullPolicy"] == "Always"
    assert init_container["resources"]["requests"]
    assert init_container["resources"]["limits"]
    assert pod_spec["containers"][0]["imagePullPolicy"] == "Always"

    spire_server = _load_yaml_docs("k8s/spire/spire-server.yaml")
    statefulset = next(d for d in spire_server if d.get("kind") == "StatefulSet")
    assert (
        statefulset["spec"]["template"]["spec"]["containers"][0]["imagePullPolicy"]
        == "Always"
    )

    flagd = _load_yaml_docs("k8s/flagd/deployment.yaml")[0]
    spread = flagd["spec"]["template"]["spec"]["topologySpreadConstraints"][0]
    assert spread["whenUnsatisfiable"] == "ScheduleAnyway"


def test_start_docker_core_services_and_hygiene_fixes() -> None:
    launcher = _read("start-docker.ps1")
    assert '"postgres-roles-init"' in launcher
    assert '"docker-log-proxy"' in launcher
    assert '"partition-maintenance"' in launcher
    assert '"temporal-jwks-ca"' in launcher
    assert "$($script:LiveAcceptanceCoreClosure.Count)" in launcher

    external_secret = _read("k8s/backend/external-secret.yaml")
    assert "every 1 minute" in external_secret

    outbox_hpa = _read("k8s/outbox-worker/hpa.yaml")
    assert "prometheus-adapter-rule.yaml" not in outbox_hpa

    revocation_sts = _read("charts/revocation-store/templates/redis-statefulset.yaml")
    assert "timeoutSeconds: 3" in revocation_sts
