"""Contract checks for Prometheus alert rules."""

from __future__ import annotations

from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[2]
PROMETHEUS_RULES_PATH = REPO_ROOT / "k8s" / "monitoring" / "prometheus-rules.yaml"


def _collect_alert_names() -> set[str]:
    documents = yaml.safe_load_all(PROMETHEUS_RULES_PATH.read_text(encoding="utf-8"))
    alert_names: set[str] = set()
    for document in documents:
        if not isinstance(document, dict):
            continue
        spec = document.get("spec")
        if not isinstance(spec, dict):
            continue
        groups = spec.get("groups")
        if not isinstance(groups, list):
            continue
        for group in groups:
            if not isinstance(group, dict):
                continue
            rules = group.get("rules")
            if not isinstance(rules, list):
                continue
            for rule in rules:
                if isinstance(rule, dict) and isinstance(rule.get("alert"), str):
                    alert_names.add(rule["alert"])
    return alert_names


def test_spicedb_latency_alert_is_removed_while_live_alerts_remain() -> None:
    alert_names = _collect_alert_names()

    assert "SpiceDBLatencyHigh" not in alert_names
    assert "OutboxStagnant" in alert_names
    assert "ValkeyEvictionSpike" in alert_names
