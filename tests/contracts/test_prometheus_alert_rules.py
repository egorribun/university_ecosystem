"""Exercise the alert-rule generator without running external tools."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import pytest
import yaml

from app.services.audit_chain_check import FAULTY_METRIC, METRIC
from scripts.quality import check_prometheus_alert_rules as alert_contract
from tests.test_helm_staging_contract import _render_staging

ROOT = Path(__file__).resolve().parents[2]


def test_prometheus_generator_preserves_actual_rule_groups() -> None:
    source = ROOT / "k8s/monitoring/prometheus-rules.yaml"
    manifest = yaml.safe_load(source.read_text(encoding="utf-8"))
    ws_hub_source = ROOT / "infrastructure/observability/alerts/ws-hub.yaml"
    ws_hub_rules = yaml.safe_load(ws_hub_source.read_text(encoding="utf-8"))

    backup = yaml.safe_load(
        (ROOT / "infrastructure/observability/alerts/backup.yaml").read_text(
            encoding="utf-8"
        )
    )
    audit = yaml.safe_load(
        (ROOT / "infrastructure/observability/alerts/audit-chain.yaml").read_text(
            encoding="utf-8"
        )
    )
    gateway = yaml.safe_load(
        (ROOT / "infrastructure/observability/alerts/gateway.yaml").read_text(
            encoding="utf-8"
        )
    )
    assert alert_contract.rules() == {
        "groups": [
            *manifest["spec"]["groups"],
            *backup["groups"],
            *ws_hub_rules["groups"],
            *audit["groups"],
            *gateway["groups"],
        ]
    }


def test_prometheus_generator_loads_every_deployed_alert_file() -> None:
    obs_dir = ROOT / "infrastructure/observability"
    config = yaml.safe_load((obs_dir / "prometheus.yml").read_text(encoding="utf-8"))
    matched: set[Path] = set()
    for pattern in config["rule_files"]:
        matched.update(obs_dir.glob(pattern))
    matched_names = {path.name for path in matched}
    assert {
        "gateway.yaml",
        "backup.yaml",
        "ws-hub.yaml",
        "audit-chain.yaml",
    } <= matched_names

    generated = alert_contract.rules()["groups"]
    assert isinstance(generated, list)
    generated_names = {group["name"] for group in generated}
    for path in sorted(matched):
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
        for group in data["groups"]:
            assert group["name"] in generated_names, (path.name, group["name"])


def _existing_prometheus_image() -> str:
    source = ROOT / "docker-compose.observability.yml"
    node = yaml.compose(
        source.read_text(encoding="utf-8"),
        Loader=yaml.SafeLoader,
    )
    for name in ("services", "prometheus", "image"):
        assert isinstance(node, yaml.MappingNode)
        assert node.tag == "tag:yaml.org,2002:map"
        matches = [
            value
            for key, value in node.value
            if isinstance(key, yaml.ScalarNode)
            and key.tag == "tag:yaml.org,2002:str"
            and key.value == name
        ]
        assert len(matches) == 1
        node = matches[0]

    assert isinstance(node, yaml.ScalarNode)
    assert node.tag == "tag:yaml.org,2002:str"
    return node.value


def test_prometheus_generator_uses_the_existing_compose_image() -> None:
    assert alert_contract.image() == _existing_prometheus_image()


@pytest.mark.parametrize(
    "reference",
    [
        "prom/prometheus:latest",
        "prom/prometheus:v3.15.0",
        "untrusted/prometheus:v3.15.0@sha256:" + "a" * 64,
        "prom/prometheus:v3.15.0@sha256:" + "a" * 63,
    ],
)
def test_prometheus_generator_image_cli_rejects_unpinned_or_wrong_sources(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    reference: str,
) -> None:
    (tmp_path / "docker-compose.observability.yml").write_text(
        yaml.safe_dump({"services": {"prometheus": {"image": reference}}}),
        encoding="utf-8",
    )
    monkeypatch.setattr(alert_contract, "ROOT", tmp_path)
    monkeypatch.setattr(sys, "argv", ["alert-contract", "image"])

    with pytest.raises(ValueError, match="immutable official Prometheus image"):
        alert_contract.main()

    assert capsys.readouterr().out == ""


def test_prometheus_generator_has_ten_actual_metric_boundary_cases() -> None:
    generated = alert_contract.fixture()
    assert generated["rule_files"] == ["rules.json"]
    assert generated["evaluation_interval"] == "30s"
    tests = generated["tests"]
    assert isinstance(tests, list)
    # The ten Kubernetes and ws-hub cases come first, then the Compose cases.
    assert tests[10:] == [
        *alert_contract.backup_cases(),
        *alert_contract.audit_cases(),
        *alert_contract.gateway_cases(),
    ]
    tests = tests[:10]
    by_name = {case["name"]: case for case in tests}
    assert len(by_name) == 10

    expected = {
        "OutboxStagnant": (
            [{"series": "outbox_pending_events_total", "values": "101+0x12"}],
            [{"series": "outbox_pending_events_total", "values": "100+0x12"}],
            "4m30s",
            "5m",
        ),
        "DatabasePoolSaturation": (
            [
                {"series": "db_pool_checkedout", "values": "9+0x12"},
                {"series": "db_pool_size", "values": "10+0x12"},
            ],
            [
                {"series": "db_pool_checkedout", "values": "8+0x12"},
                {"series": "db_pool_size", "values": "10+0x12"},
            ],
            "4m30s",
            "5m",
        ),
        "DatabasePoolExhausted": (
            [
                {"series": "db_pool_checkedout", "values": "10+0x12"},
                {"series": "db_pool_size", "values": "10+0x12"},
            ],
            [
                {"series": "db_pool_checkedout", "values": "9+0x12"},
                {"series": "db_pool_size", "values": "10+0x12"},
            ],
            "30s",
            "1m",
        ),
        "WsHubDown": (
            [{"series": 'up{job="ws-hub"}', "values": "0+0x12"}],
            [{"series": 'up{job="ws-hub"}', "values": "1+0x12"}],
            "30s",
            "1m",
        ),
        "WsHubBroadcastDrops": (
            [{"series": "ws_hub_broadcast_drops_total", "values": "0+1x12"}],
            [{"series": "ws_hub_broadcast_drops_total", "values": "5+0x12"}],
            "1m",
            "1m30s",
        ),
    }
    assert set(by_name) == {
        f"{alert}-{level}" for alert in expected for level in ("high", "low")
    }

    for alert, (high, low, pending_time, firing_time) in expected.items():
        for level, input_series in (("high", high), ("low", low)):
            case = by_name[f"{alert}-{level}"]
            assert case["interval"] == "30s"
            assert case["input_series"] == input_series
            checks = case["promql_expr_test"]
            if level == "high":
                expected_checks = [
                    (pending_time, "pending", 1),
                    (pending_time, "firing", 0),
                    (firing_time, "pending", 0),
                    (firing_time, "firing", 1),
                ]
            else:
                expected_checks = [
                    ("6m", "pending", 0),
                    ("6m", "firing", 0),
                ]

            assert len(checks) == len(expected_checks)
            for check, (time, state, value) in zip(
                checks, expected_checks, strict=True
            ):
                assert check == {
                    "expr": (
                        f'count(ALERTS{{alertname="{alert}",'
                        f'alertstate="{state}"}}) or vector(0)'
                    ),
                    "eval_time": time,
                    "exp_samples": [{"labels": "{}", "value": value}],
                }


def test_prometheus_image_cli_ignores_unrelated_compose_tags(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    reference = _existing_prometheus_image()
    (tmp_path / "docker-compose.observability.yml").write_text(
        "services:\n"
        "  unrelated:\n"
        "    ports: !override []\n"
        "  prometheus:\n"
        f"    image: {reference}\n"
        "    ports: !override []\n",
        encoding="utf-8",
    )
    monkeypatch.setattr(alert_contract, "ROOT", tmp_path)
    monkeypatch.setattr(sys, "argv", ["alert-contract", "image"])

    alert_contract.main()

    assert capsys.readouterr().out == f"{reference}\n"


@pytest.mark.parametrize(
    "document",
    [
        "services: {}\nservices: {}\n",
        "services:\n  prometheus: {}\n  prometheus: {}\n",
        "services:\n  prometheus:\n    image: $IMAGE\n    image: $IMAGE\n",
        "{}\n",
        "services: {}\n",
        "services:\n  prometheus: {}\n",
        "services: !override {}\n",
        "services:\n  prometheus: !override {}\n",
        "services:\n  prometheus:\n    image: !override $IMAGE\n",
        "services:\n  prometheus:\n    image: 123\n",
        "services:\n  prometheus:\n    image: {}\n",
        "services:\n  prometheus:\n    image: $IMAGE\n    123: ignored\n",
    ],
)
def test_prometheus_image_cli_rejects_ambiguous_or_nonstring_paths(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    document: str,
) -> None:
    reference = _existing_prometheus_image()
    (tmp_path / "docker-compose.observability.yml").write_text(
        document.replace("$IMAGE", reference),
        encoding="utf-8",
    )
    monkeypatch.setattr(alert_contract, "ROOT", tmp_path)
    monkeypatch.setattr(sys, "argv", ["alert-contract", "image"])

    with pytest.raises(ValueError, match="immutable official Prometheus image"):
        alert_contract.main()

    assert capsys.readouterr().out == ""


def test_the_backup_cases_cover_every_alert_with_a_firing_and_a_quiet_run() -> None:
    cases = {case["name"]: case for case in alert_contract.backup_cases()}
    assert set(cases) == {
        f"{alert}-{level}"
        for alert in ("BackupStale", "BackupFailed", "BackupMetricsMissing")
        for level in ("high", "low")
    } | {"BackupMetricsMissing-recreated"}
    for name, case in cases.items():
        firing = [
            check["exp_samples"][0]["value"]
            for check in case["promql_expr_test"]
            if 'alertstate="firing"' in check["expr"]
        ]
        assert firing[-1] == int(name.endswith("-high")), name


def test_the_audit_cases_cover_every_alert_with_a_firing_and_a_quiet_run() -> None:
    cases = {
        case["name"]: case
        for case in [*alert_contract.audit_cases(), *alert_contract.long_cases()]
        if case["name"].startswith("AuditChain")
    }
    rules = yaml.safe_load(
        (ROOT / "infrastructure/observability/alerts/audit-chain.yaml").read_text(
            encoding="utf-8"
        )
    )["groups"][0]["rules"]
    for rule in rules:
        assert {f"{rule['alert']}-high", f"{rule['alert']}-low"} <= set(cases)
        assert METRIC in rule["expr"] or FAULTY_METRIC in rule["expr"]
        assert rule["labels"]["severity"] == "critical"
        assert rule["annotations"]["runbook_url"].endswith(
            "/docs/runbooks/audit-chain.md"
        )
    for name, case in cases.items():
        firing = [
            check["exp_samples"][0]["value"]
            for check in case["promql_expr_test"]
            if 'alertstate="firing"' in check["expr"]
        ]
        assert firing[-1] == int(not name.endswith("-low")), name


def test_the_gateway_cases_cover_every_alert_with_a_firing_and_a_quiet_run() -> None:
    manifest = yaml.safe_load(
        (ROOT / "infrastructure/observability/alerts/gateway.yaml").read_text(
            encoding="utf-8"
        )
    )
    rules = [rule for group in manifest["groups"] for rule in group["rules"]]
    assert {rule["alert"] for rule in rules} == {
        "GatewayL1CacheEfficiencyLow",
        "EventImageCleanupRefused",
    }
    cases = {case["name"]: case for case in alert_contract.gateway_cases()}
    for rule in rules:
        assert {f"{rule['alert']}-high", f"{rule['alert']}-low"} <= set(cases)
    for name, case in cases.items():
        firing = [
            check["exp_samples"][0]["value"]
            for check in case["promql_expr_test"]
            if 'alertstate="firing"' in check["expr"]
        ]
        assert firing[-1] == int(name.endswith("-high")), name

    auth_go = (ROOT / "services/gateway/middleware/auth.go").read_text(encoding="utf-8")
    for metric in (
        "gateway_l1_cache_evictions_total",
        "gateway_l1_cache_hits_total",
        "gateway_l1_cache_misses_total",
    ):
        assert metric in auth_go, metric

    cleanup_py = (ROOT / "app/services/event_image_cleanup.py").read_text(
        encoding="utf-8"
    )
    assert 'get_periodic_task_metrics("event_image_cleanup")' in cleanup_py

    observability_py = (ROOT / "app/core/observability.py").read_text(encoding="utf-8")
    assert "_errors_total" in observability_py


def _seconds(duration: str) -> int:
    parts = re.findall(r"(\d+)([dhms])", duration)
    assert "".join(number + unit for number, unit in parts) == duration, duration
    units = {"d": 86400, "h": 3600, "m": 60, "s": 1}
    return sum(int(number) * units[unit] for number, unit in parts)


def test_the_long_cases_run_in_a_file_that_steps_once_an_hour(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(sys, "argv", ["alert-contract", "long-fixture"])

    alert_contract.main()

    assert json.loads(capsys.readouterr().out) == {
        "rule_files": ["rules.json"],
        "evaluation_interval": "1h",
        "tests": alert_contract.long_cases(),
    }


def test_a_promtool_run_evaluates_the_rules_only_a_few_thousand_times() -> None:
    """The cost of a run is how often every rule is evaluated: promtool steps each
    case from its start to its last check at the interval of its file, and the
    workflow stops it after 30 seconds. 75 000 rounds took that long."""
    rounds = 0
    for generated in (alert_contract.fixture(), alert_contract.long_fixture()):
        step = _seconds(generated["evaluation_interval"])
        for case in generated["tests"]:
            times = [_seconds(check["eval_time"]) for check in case["promql_expr_test"]]
            # Between two steps an expected 0 would pass without looking.
            assert all(time % step == 0 for time in times), case["name"]
            rounds += max(times) // step + 1
    assert rounds <= 3_000


def test_the_workflow_hands_both_generated_files_to_promtool() -> None:
    workflow = yaml.safe_load(
        (ROOT / ".github/workflows/contract-validation.yml").read_text(encoding="utf-8")
    )
    (script,) = [
        step["run"]
        for step in workflow["jobs"]["spectral-lint"]["steps"]
        if step.get("name") == "Verify Kubernetes alert-rule behavior"
    ]
    for command, file in (
        ("rules", "rules.json"),
        ("fixture", "tests.json"),
        ("long-fixture", "long-tests.json"),
    ):
        assert f'"$harness" {command} \\\n  > "$fixture_dir/{file}"' in script
    assert '"$image" test rules tests.json long-tests.json >' in script


def test_the_board_shows_both_metrics_of_the_audit_chain_check() -> None:
    dashboard = json.loads(
        (ROOT / "docs/observability/grafana-dashboard.json").read_text(encoding="utf-8")
    )
    titles = [panel["title"] for panel in dashboard["panels"]]
    panels = dashboard["panels"][titles.index("Audit chain") :]
    assert panels[0]["type"] == "row"
    expressions = [
        target["expr"] for panel in panels[1:] for target in panel["targets"]
    ]
    assert all(
        METRIC in expression or FAULTY_METRIC in expression
        for expression in expressions
    )
    for metric in (METRIC, FAULTY_METRIC):
        assert any(metric in expression for expression in expressions), metric


_GO_METRIC_NAME_RE = re.compile(r'Name:\s*"(ws_hub_[a-z0-9_]+)"')
_PROMQL_STRING_RE = re.compile(r'"(?:\\.|[^"\\])*"|\'(?:\\.|[^\'\\])*\'')
_PROMQL_LABELS_RE = re.compile(r"\{[^}]*\}")
_PROMQL_METRIC_RE = re.compile(
    r"\b(?:ws_hub_[a-z0-9_]+|go_[a-z0-9_]+|process_[a-z0-9_]+|up)\b"
)
_STANDARD_WS_HUB_METRICS = frozenset(
    {"up", "go_goroutines", "process_resident_memory_bytes"}
)


def _declared_ws_hub_metrics() -> set[str]:
    source = (ROOT / "services/ws-hub/pkg/hub/metrics.go").read_text(encoding="utf-8")
    return set(_GO_METRIC_NAME_RE.findall(source))


def _extract_promql_metrics(expr: str) -> set[str]:
    without_strings = _PROMQL_STRING_RE.sub("", expr)
    without_labels = _PROMQL_LABELS_RE.sub("", without_strings)
    return set(_PROMQL_METRIC_RE.findall(without_labels))


def _assert_ws_hub_metrics_declared(
    expressions: list[str], allowed_metrics: frozenset[str]
) -> None:
    referenced: set[str] = set()
    for expr in expressions:
        referenced.update(_extract_promql_metrics(expr))
    unknown = sorted(referenced - allowed_metrics)
    assert not unknown, f"undeclared ws-hub metrics referenced: {unknown}"


def test_ws_hub_alert_rules_are_factual_only() -> None:
    source = ROOT / "infrastructure/observability/alerts/ws-hub.yaml"
    manifest = yaml.safe_load(source.read_text(encoding="utf-8"))
    rules = [rule for group in manifest["groups"] for rule in group["rules"]]

    assert len(rules) == 2
    assert {rule["alert"] for rule in rules} == {
        "WsHubDown",
        "WsHubBroadcastDrops",
    }
    forbidden = ("latency", "memory", "rss", "heap", "goroutine")
    for rule in rules:
        fields = f"{rule['alert']} {rule['expr']}".lower()
        for term in forbidden:
            assert term not in fields, f"{rule['alert']} unexpectedly mentions {term}"


def test_ws_hub_alerts_and_dashboard_reference_only_declared_metrics() -> None:
    declared = _declared_ws_hub_metrics()
    assert declared
    allowed = frozenset(declared | _STANDARD_WS_HUB_METRICS)

    alert_manifest = yaml.safe_load(
        (ROOT / "infrastructure/observability/alerts/ws-hub.yaml").read_text(
            encoding="utf-8"
        )
    )
    alert_exprs = [
        rule["expr"] for group in alert_manifest["groups"] for rule in group["rules"]
    ]
    dashboard = json.loads(
        (ROOT / "docs/observability/ws-hub-dashboard.json").read_text(encoding="utf-8")
    )
    dashboard_exprs = [
        target["expr"] for panel in dashboard["panels"] for target in panel["targets"]
    ]

    _assert_ws_hub_metrics_declared(alert_exprs + dashboard_exprs, allowed)
    with pytest.raises(AssertionError, match="ws_hub_nonexistent_total"):
        _assert_ws_hub_metrics_declared(["ws_hub_nonexistent_total"], allowed)


def test_ws_hub_dashboard_json_structure() -> None:
    dashboard = json.loads(
        (ROOT / "docs/observability/ws-hub-dashboard.json").read_text(encoding="utf-8")
    )

    assert isinstance(dashboard.get("title"), str) and dashboard["title"].strip()
    assert dashboard.get("schemaVersion") == 39
    assert dashboard.get("version") == 1
    panels = dashboard.get("panels")
    assert isinstance(panels, list) and panels
    for panel in panels:
        assert panel.get("datasource") == "Prometheus"
        targets = panel.get("targets")
        assert isinstance(targets, list) and targets
        for target in targets:
            assert isinstance(target.get("expr"), str) and target["expr"].strip()


def test_k8s_container_memory_alert_uses_working_set_and_workload_containers() -> None:
    manifest = yaml.safe_load(
        (ROOT / "k8s/monitoring/prometheus-rules.yaml").read_text(encoding="utf-8")
    )
    rules = [rule for group in manifest["spec"]["groups"] for rule in group["rules"]]
    [rule] = [item for item in rules if item.get("alert") == "ContainerMemoryHigh"]
    expr = rule["expr"]

    assert "container_memory_working_set_bytes" in expr
    assert "container_memory_usage_bytes" not in expr

    numerator = re.search(r"container_memory_working_set_bytes\{([^}]*)\}", expr)
    denominator = re.search(
        r"container_spec_memory_limit_bytes\{([^}]*)\}\s*>\s*0\b", expr
    )
    assert numerator is not None
    assert denominator is not None
    for selector in (numerator.group(1), denominator.group(1)):
        assert 'container!=""' in selector
        assert 'container!="POD"' in selector


def test_k8s_outbox_and_db_pool_alerts_have_scraped_sources() -> None:
    manifest = yaml.safe_load(
        (ROOT / "k8s/monitoring/prometheus-rules.yaml").read_text(encoding="utf-8")
    )
    rules = {
        rule["alert"]: rule
        for group in manifest["spec"]["groups"]
        for rule in group["rules"]
    }

    assert "outbox_pending_events_total" in rules["OutboxStagnant"]["expr"]
    outbox_source = (ROOT / "app/workers/outbox.py").read_text(encoding="utf-8")
    assert re.search(
        r"OUTBOX_PENDING_EVENTS\s*=\s*_get_or_create_metric\(\s*"
        r'Gauge,\s*"outbox_pending_events_total"',
        outbox_source,
    )

    metrics_source = (ROOT / "app/core/metrics.py").read_text(encoding="utf-8")
    declared_db_pool = set(
        re.findall(
            r'_get_or_create_metric\(\s*Gauge,\s*"(db_pool_[a-z0-9_]+)"',
            metrics_source,
        )
    )
    assert {"db_pool_size", "db_pool_checkedout"} <= declared_db_pool
    for alert_name in ("DatabasePoolSaturation", "DatabasePoolExhausted"):
        referenced = set(
            re.findall(r"\bdb_pool_[a-z0-9_]+\b", rules[alert_name]["expr"])
        )
        assert referenced, alert_name
        assert referenced <= declared_db_pool, (alert_name, referenced)

    release = "alert-source-contract"
    resources = _render_staging(release_name=release)
    values = yaml.safe_load(
        (ROOT / "charts/university-ecosystem/values.yaml").read_text(encoding="utf-8")
    )
    selectors = values["networkPolicy"]["prometheus"]
    prometheus_peer = {
        "namespaceSelector": {"matchLabels": selectors["namespaceSelector"]},
        "podSelector": {"matchLabels": selectors["podSelector"]},
    }

    deployments = {
        item["metadata"]["labels"]["app.kubernetes.io/component"]: item
        for item in resources
        if item.get("kind") == "Deployment"
        and item["metadata"].get("labels", {}).get("app.kubernetes.io/component")
        in {"backend", "outbox-worker"}
    }
    policies = {
        item["metadata"]["name"]: item
        for item in resources
        if item.get("kind") == "NetworkPolicy"
    }

    for component, env_var in (
        ("outbox-worker", "OUTBOX_WORKER_METRICS_PORT"),
        ("backend", "BACKEND_METRICS_PORT"),
    ):
        deployment = deployments[component]
        (container,) = [
            entry
            for entry in deployment["spec"]["template"]["spec"]["containers"]
            if entry["name"] == component
        ]
        (metrics_port,) = [
            entry
            for entry in container.get("ports", [])
            if entry.get("name") == "metrics"
        ]
        port_number = metrics_port["containerPort"]
        annotations = deployment["spec"]["template"]["metadata"].get("annotations", {})
        assert annotations.get("prometheus.io/scrape") == "true"
        assert annotations.get("prometheus.io/path") == "/metrics"
        assert annotations.get("prometheus.io/port") == str(port_number)
        env = {entry["name"]: entry.get("value") for entry in container.get("env", [])}
        assert env.get(env_var) == str(port_number)

        policy = policies[f"{release}-{component}-policy"]
        matching_rules = [
            rule
            for rule in policy["spec"].get("ingress", [])
            if prometheus_peer in rule.get("from", [])
        ]
        assert matching_rules == [
            {
                "from": [prometheus_peer],
                "ports": [{"protocol": "TCP", "port": port_number}],
            }
        ]
        if component == "backend":
            assert port_number != 8000
            args = container["args"]
            worker_flags = [i for i, token in enumerate(args) if token == "--workers"]
            assert len(worker_flags) == 1
            assert args[worker_flags[0] + 1] == "1"
            for rule in policy["spec"].get("ingress", []):
                if any(
                    peer.get("namespaceSelector", {}).get("matchLabels")
                    == prometheus_peer["namespaceSelector"]["matchLabels"]
                    for peer in rule.get("from", [])
                ):
                    assert all(
                        port.get("port") != 8000 for port in rule.get("ports", [])
                    )
