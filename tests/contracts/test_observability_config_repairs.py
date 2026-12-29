"""Contract tests for K8s alert selectors/guards, Loki ruler, and Grafana 13 panels."""

from __future__ import annotations

import json
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]


def _k8s_alert(name: str) -> dict:
    rules = yaml.safe_load(
        (ROOT / "k8s/monitoring/prometheus-rules.yaml").read_text(encoding="utf-8")
    )
    for group in rules["spec"]["groups"]:
        for rule in group["rules"]:
            if rule.get("alert") == name:
                return rule
    raise AssertionError(f"alert not found: {name}")


def test_k8s_ws_hub_memory_alert_uses_k8s_pod_labels_not_compose_job() -> None:
    expr = _k8s_alert("WebSocketHubMemHigh")["expr"]

    assert 'job="ws-hub"' not in expr
    assert 'namespace="university-ecosystem"' in expr
    assert 'pod=~".*-ws-hub-.*"' in expr


def test_k8s_db_pool_alerts_guard_against_zero_pool_size() -> None:
    import re

    saturation = _k8s_alert("DatabasePoolSaturation")["expr"]
    exhausted = _k8s_alert("DatabasePoolExhausted")["expr"]
    zero_guard = re.compile(r"\bdb_pool_size\s*>\s*0(?![.\d])")

    assert zero_guard.search(saturation)
    assert zero_guard.search(exhausted)


def test_grafana_dashboards_do_not_use_removed_legacy_graph_panel() -> None:
    for relative_path in (
        "docs/observability/grafana-dashboard.json",
        "docs/observability/ws-hub-dashboard.json",
    ):
        dashboard = json.loads((ROOT / relative_path).read_text(encoding="utf-8"))
        assert dashboard["panels"]
        assert all(panel["type"] != "graph" for panel in dashboard["panels"]), (
            relative_path
        )


def test_loki_config_has_no_dead_localhost_alertmanager_ruler() -> None:
    loki = yaml.safe_load(
        (ROOT / "infrastructure/observability/loki.yaml").read_text(encoding="utf-8")
    )
    ruler = loki.get("ruler") or {}

    assert "localhost:9093" not in str(ruler.get("alertmanager_url", ""))


def test_k8s_ws_hub_memory_alert_fires_with_headroom_below_limit() -> None:
    import re

    values = yaml.safe_load(
        (ROOT / "charts/university-ecosystem/values.yaml").read_text(encoding="utf-8")
    )
    raw_limit = str(values["wsHub"]["resources"]["limits"]["memory"])
    limit_match = re.fullmatch(r"(\d+)Mi", raw_limit)
    assert limit_match is not None, f"unexpected wsHub memory limit: {raw_limit}"
    limit_bytes = int(limit_match.group(1)) * 1024 * 1024

    rule = _k8s_alert("WebSocketHubMemHigh")
    threshold_match = re.search(r">\s*(\d+)\b", rule["expr"])
    assert threshold_match is not None, f"no byte threshold in: {rule['expr']}"
    threshold = int(threshold_match.group(1))

    assert 0 < threshold <= int(limit_bytes * 0.85)
    assert "512MB" not in rule["annotations"]["summary"]


def test_production_backup_runbook_documents_both_postgres_loopback_ports() -> None:
    import re

    base = yaml.safe_load((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
    infra = yaml.safe_load(
        (ROOT / "docker-compose.infra.yml")
        .read_text(encoding="utf-8")
        .replace("!override", "")
    )
    base_host_port = ":".join(
        str(base["services"]["postgres"]["ports"][0]).split(":")[:2]
    )
    infra_host_port = ":".join(
        str(infra["services"]["postgres"]["ports"][0]).split(":")[:2]
    )
    assert base_host_port == "127.0.0.1:15432"
    assert infra_host_port == "127.0.0.1:54321"

    runbook = (ROOT / "docs/runbooks/database-backup-restore.md").read_text(
        encoding="utf-8"
    )
    section_match = re.search(
        r"(?ms)^## Production Compose stack\n(.*?)(?=^## |\Z)", runbook
    )
    assert section_match is not None
    section = " ".join(section_match.group(1).split())

    assert "docker-compose.infra.yml" in section
    assert base_host_port in section
    assert infra_host_port in section
