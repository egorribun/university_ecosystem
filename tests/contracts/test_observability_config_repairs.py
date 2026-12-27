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
