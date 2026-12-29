"""Contract and hardening tests for Kubernetes, Helm, Caddy, and observability configs."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import yaml

from tests.helpers.comment_stripping import (
    _strip_hash_comment_line,
    strip_hash_comments,
)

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


def test_apply_raw_k8s_hardens_gateway_class_name_and_vault_url() -> None:
    script = _read("scripts/apply_raw_k8s.sh")
    assert "validate_dns_name()" in script
    assert "^https://[A-Za-z0-9][A-Za-z0-9.-]*" in script
    assert "validate_dns_name GATEWAY_CLASS_NAME" in script


_HELM_COMMENT_RE = re.compile(r"\{\{-?\s*/\*[\s\S]*?\*/\s*-?\}\}")
_HELM_ACTION_RE = re.compile(r"\{\{-?\s*(?P<body>.*?)\s*-?\}\}", re.DOTALL)
_HELM_FALSE_IF_RE = re.compile(r"if(?:\s+false|\s*\(\s*false\s*\))")
_HELM_ELSE_FALSE_IF_RE = re.compile(r"else\s+if(?:\s+false|\s*\(\s*false\s*\))")
_HELM_BLOCK_START_RE = re.compile(r"(?:if|with|range|define|block)(?:[\s(]|$)")
_HELM_ELSE_RE = re.compile(r"else(?:\s+if\b.*)?$", re.DOTALL)
_JWT_ISSUER_WIRING = (
    "- name: JWT_ISSUER\n"
    "              value: "
    '{{ required "global.jwtIssuer must be set" .Values.global.jwtIssuer | quote }}'
)


def _strip_disabled_helm_blocks(template: str) -> str:
    """Remove Helm branches gated by literal ``if false`` / ``else if false``."""
    parts: list[str] = []
    dead_stack: list[bool] = []
    cursor = 0
    for match in _HELM_ACTION_RE.finditer(template):
        line_start = template.rfind("\n", 0, match.start()) + 1
        line_prefix = template[line_start : match.start()]
        if line_prefix.lstrip().startswith("#") or len(
            _strip_hash_comment_line(line_prefix)
        ) < len(line_prefix):
            continue
        was_dead = any(dead_stack)
        if not was_dead:
            parts.append(template[cursor : match.start()])
        body = match.group("body").strip()
        if _HELM_FALSE_IF_RE.fullmatch(body):
            dead_stack.append(True)
        elif _HELM_BLOCK_START_RE.match(body):
            dead_stack.append(False)
        elif _HELM_ELSE_FALSE_IF_RE.fullmatch(body):
            if dead_stack:
                dead_stack[-1] = True
        elif _HELM_ELSE_RE.match(body):
            if dead_stack:
                dead_stack[-1] = False
        elif body == "end":
            if dead_stack:
                dead_stack.pop()
        if not was_dead and not any(dead_stack):
            parts.append(match.group(0))
        cursor = match.end()
    if not any(dead_stack):
        parts.append(template[cursor:])
    return "".join(parts)


def test_backend_and_ssr_frontend_take_the_jwt_issuer_from_one_value() -> None:
    for component in ("backend", "frontend"):
        template = _read(
            f"charts/university-ecosystem/templates/{component}-deployment.yaml"
        )
        active = strip_hash_comments(
            _strip_disabled_helm_blocks(_HELM_COMMENT_RE.sub("", template))
        )
        assert _JWT_ISSUER_WIRING in active, component


def test_strip_disabled_helm_blocks_handles_paren_false_and_comments() -> None:
    template = (
        "# {{- if false }}\n"
        f"            {_JWT_ISSUER_WIRING}\n"
        "{{- if(false) -}}\n"
        "            - name: DROPPED_PAREN_IF\n"
        "{{- end }}\n"
        "{{- if false }}\n"
        "            # {{- end }}\n"
        "            - name: DROPPED_AFTER_COMMENT\n"
        "{{- end }}\n"
        "{{- if .Values.enabled }}\n"
        "            - name: KEPT_LIVE\n"
        "{{- else if(false) -}}\n"
        "            - name: DROPPED_ELSE_IF\n"
        "{{- end }}\n"
    )
    active = strip_hash_comments(
        _strip_disabled_helm_blocks(_HELM_COMMENT_RE.sub("", template))
    )
    assert _JWT_ISSUER_WIRING in active
    assert "KEPT_LIVE" in active
    assert "DROPPED_PAREN_IF" not in active
    assert "DROPPED_AFTER_COMMENT" not in active
    assert "DROPPED_ELSE_IF" not in active


def test_api_gateway_and_ssr_frontend_take_the_jwt_audience_from_one_value() -> None:
    wiring = (
        "- name: JWT_AUDIENCE\n"
        "              value: "
        '{{ required "gateway.config.jwtAudience must be set" '
        ".Values.gateway.config.jwtAudience | quote }}"
    )
    for component in ("backend", "gateway", "frontend"):
        template = _read(
            f"charts/university-ecosystem/templates/{component}-deployment.yaml"
        )
        assert wiring in template, component

    for file_name in ("docker-compose.yml", "docker-compose.full.yml"):
        source = _read(file_name).replace("!override", "").replace("!reset", "")
        services = yaml.safe_load(source)["services"]
        for service in ("backend", "gateway", "frontend"):
            assert services[service]["environment"]["JWT_AUDIENCE"] == (
                "${JWT_AUDIENCE:-university-ecosystem-api}"
            ), (file_name, service)


def test_graceful_shutdown_and_frontend_pdb_without_adding_templates() -> None:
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
    # 31 before the in-chart Temporal server and its schema job.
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

    revocation_sts = _read("charts/revocation-store/templates/redis-statefulset.yaml")
    assert "timeoutSeconds: 3" in revocation_sts
