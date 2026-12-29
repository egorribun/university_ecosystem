"""Contract and hardening tests for Kubernetes, Helm, Caddy, and observability configs."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import pytest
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


def test_apply_raw_k8s_hardens_gateway_class_name_and_vault_url() -> None:
    script = _read("scripts/apply_raw_k8s.sh")
    assert "validate_dns_name()" in script
    assert "^https://[A-Za-z0-9][A-Za-z0-9.-]*" in script
    assert "validate_dns_name GATEWAY_CLASS_NAME" in script


_HELM_COMMENT_RE = re.compile(r"\{\{-?\s*/\*[\s\S]*?\*/\s*-?\}\}")
_HELM_ACTION_RE = re.compile(r"\{\{-?\s*(.*?)\s*-?\}\}")
_FALSE_COND_RE = re.compile(r"""^(?:false|nil|0|""|''|not\s+true)$""")
_TRUE_COND_RE = re.compile(r"""^(?:true|not\s+false)$""")
_JWT_ISSUER_VALUE = (
    'value: {{ required "global.jwtIssuer must be set" '
    ".Values.global.jwtIssuer | quote }}"
)


def _strip_helm_comments(text: str) -> str:
    return _HELM_COMMENT_RE.sub(lambda match: "\n" * match.group(0).count("\n"), text)


def _strip_yaml_comments(text: str) -> str:
    cleaned_lines: list[str] = []
    for line in text.splitlines():
        in_quote: str | None = None
        escaped = False
        in_helm = False
        cut = len(line)
        i = 0
        while i < len(line):
            if in_helm:
                if line.startswith("}}", i):
                    in_helm = False
                    i += 2
                    continue
                i += 1
                continue
            if in_quote is not None:
                ch = line[i]
                if escaped:
                    escaped = False
                elif ch == "\\" and in_quote == '"':
                    escaped = True
                elif ch == in_quote:
                    in_quote = None
                i += 1
                continue
            if line.startswith("{{", i):
                in_helm = True
                i += 2
                continue
            ch = line[i]
            if ch in {'"', "'"}:
                in_quote = ch
            elif ch == "#" and (i == 0 or line[i - 1].isspace()):
                cut = i
                break
            i += 1
        cleaned_lines.append(line[:cut].rstrip())
    return "\n".join(cleaned_lines)


def _eval_helm_cond(cond: str) -> bool | None:
    stripped = cond.strip()
    if _FALSE_COND_RE.match(stripped):
        return False
    if _TRUE_COND_RE.match(stripped):
        return True
    return None


def _apply_helm_action(action: str, control_stack: list[bool | None]) -> None:
    expr = action.strip()
    if expr.startswith("if "):
        control_stack.append(_eval_helm_cond(expr[3:]))
    elif expr.startswith("else if "):
        if control_stack:
            control_stack[-1] = _eval_helm_cond(expr[8:])
    elif expr == "else":
        if control_stack and control_stack[-1] is not None:
            control_stack[-1] = not control_stack[-1]
    elif expr == "end":
        if control_stack:
            control_stack.pop()
    elif expr.startswith(("range ", "with ", "block ", "define ")):
        control_stack.append(None)


def _assert_container_env_jwt_issuer(template: str, component: str) -> None:
    cleaned = _strip_yaml_comments(_strip_helm_comments(template))
    control_stack: list[bool | None] = []
    containers_indent: int | None = None
    container_indent: int | None = None
    current_container: str | None = None
    env_indent: int | None = None
    pending_jwt_issuer_indent: int | None = None
    active_matches = 0

    for line in cleaned.splitlines():
        actions = list(_HELM_ACTION_RE.finditer(line))
        yaml_only = _HELM_ACTION_RE.sub("", line).strip()
        if not yaml_only:
            for match in actions:
                _apply_helm_action(match.group(1), control_stack)
            continue

        first_yaml_pos = 0
        idx = 0
        while idx < len(line):
            if line[idx].isspace():
                idx += 1
                continue
            action_at = next((m for m in actions if m.start() == idx), None)
            if action_at is not None:
                idx = action_at.end()
                continue
            first_yaml_pos = idx
            break

        for match in actions:
            if match.end() <= first_yaml_pos:
                _apply_helm_action(match.group(1), control_stack)

        is_disabled = False in control_stack
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()

        if (
            pending_jwt_issuer_indent is not None
            and indent <= pending_jwt_issuer_indent
        ):
            pending_jwt_issuer_indent = None

        if not is_disabled:
            if (
                containers_indent is not None
                and indent <= containers_indent
                and not stripped.startswith("-")
            ):
                containers_indent = None
                container_indent = None
                current_container = None
                env_indent = None
            if container_indent is not None and indent <= container_indent:
                if not stripped.startswith("- name: "):
                    container_indent = None
                    current_container = None
                env_indent = None
            if env_indent is not None and indent <= env_indent:
                env_indent = None

            if stripped == "containers:":
                containers_indent = indent
                container_indent = None
                current_container = None
                env_indent = None
            elif (
                containers_indent is not None
                and indent > containers_indent
                and stripped.startswith("- name: ")
                and (container_indent is None or indent == container_indent)
            ):
                container_indent = indent
                current_container = stripped.removeprefix("- name: ").strip()
                env_indent = None
            elif (
                current_container == component
                and container_indent is not None
                and indent > container_indent
                and stripped == "env:"
            ):
                env_indent = indent
            elif (
                current_container == component
                and env_indent is not None
                and indent > env_indent
            ):
                if (
                    pending_jwt_issuer_indent is not None
                    and indent > pending_jwt_issuer_indent
                    and stripped == _JWT_ISSUER_VALUE
                ):
                    active_matches += 1
                    pending_jwt_issuer_indent = None
                elif stripped == "- name: JWT_ISSUER":
                    pending_jwt_issuer_indent = indent

        for match in actions:
            if match.start() >= first_yaml_pos:
                _apply_helm_action(match.group(1), control_stack)

    assert active_matches == 1, (
        f"Expected 1 active JWT_ISSUER wiring in {component} container env, "
        f"got {active_matches}"
    )


def test_backend_and_ssr_frontend_take_the_jwt_issuer_from_one_value() -> None:
    for component in ("backend", "frontend"):
        template = _read(
            f"charts/university-ecosystem/templates/{component}-deployment.yaml"
        )
        _assert_container_env_jwt_issuer(template, component)


def test_jwt_issuer_check_rejects_commented_and_disabled_wiring() -> None:
    yaml_commented = (
        "      containers:\n"
        "        - name: frontend\n"
        "          env:\n"
        "            # - name: JWT_ISSUER\n"
        f"            #   {_JWT_ISSUER_VALUE}\n"
    )
    helm_commented = (
        "      containers:\n"
        "        - name: frontend\n"
        "          env:\n"
        "            {{- /*\n"
        "            - name: JWT_ISSUER\n"
        f"              {_JWT_ISSUER_VALUE}\n"
        "            */ -}}\n"
    )
    if_false_guarded = (
        "      containers:\n"
        "        - name: frontend\n"
        "          env:\n"
        "            {{- if false -}}\n"
        "            - name: JWT_ISSUER\n"
        f"              {_JWT_ISSUER_VALUE}\n"
        "            {{- end -}}\n"
    )
    for sample in (yaml_commented, helm_commented, if_false_guarded):
        with pytest.raises(AssertionError):
            _assert_container_env_jwt_issuer(sample, "frontend")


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
