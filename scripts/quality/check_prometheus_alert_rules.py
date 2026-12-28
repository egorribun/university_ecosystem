"""Generate behavioral fixtures for the shipped Kubernetes and Compose alert rules."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
# The alert rules of the Compose backups, loaded by the Compose Prometheus.
BACKUP_RULES = "infrastructure/observability/alerts/backup.yaml"
# The alert rules of the realtime hub, loaded by the same Prometheus.
WS_HUB_RULES = "infrastructure/observability/alerts/ws-hub.yaml"
# The alert rules of the nightly audit chain check, loaded by the same Prometheus.
AUDIT_RULES = "infrastructure/observability/alerts/audit-chain.yaml"


def image() -> str:
    node = yaml.compose(
        (ROOT / "docker-compose.observability.yml").read_text(encoding="utf-8"),
        Loader=yaml.SafeLoader,
    )
    message = "Expected the existing immutable official Prometheus image"
    for name in ("services", "prometheus", "image"):
        if not isinstance(node, yaml.MappingNode):
            raise ValueError(message)
        if node.tag != "tag:yaml.org,2002:map":
            raise ValueError(message)

        children = {}
        for key, value in node.value:
            if not isinstance(key, yaml.ScalarNode):
                raise ValueError(message)
            if key.tag != "tag:yaml.org,2002:str" or key.value in children:
                raise ValueError(message)
            children[key.value] = value

        if name not in children:
            raise ValueError(message)
        node = children[name]

    if not isinstance(node, yaml.ScalarNode):
        raise ValueError(message)
    if node.tag != "tag:yaml.org,2002:str" or not re.fullmatch(
        r"prom/prometheus:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}", node.value
    ):
        raise ValueError(message)
    return node.value


def rules() -> dict[str, object]:
    manifest = yaml.safe_load(
        (ROOT / "k8s/monitoring/prometheus-rules.yaml").read_text(encoding="utf-8")
    )
    k8s_groups = manifest["spec"]["groups"]
    if not isinstance(k8s_groups, list) or not k8s_groups:
        raise ValueError("Expected nonempty Kubernetes alert groups")
    backup = yaml.safe_load((ROOT / BACKUP_RULES).read_text(encoding="utf-8"))
    if not isinstance(backup["groups"], list) or not backup["groups"]:
        raise ValueError("Expected nonempty backup alert groups")
    ws_hub = yaml.safe_load((ROOT / WS_HUB_RULES).read_text(encoding="utf-8"))
    if not isinstance(ws_hub["groups"], list) or not ws_hub["groups"]:
        raise ValueError("Expected nonempty ws-hub alert groups")
    audit = yaml.safe_load((ROOT / AUDIT_RULES).read_text(encoding="utf-8"))
    if not isinstance(audit["groups"], list) or not audit["groups"]:
        raise ValueError("Expected nonempty audit chain alert groups")
    return {
        "groups": [
            *k8s_groups,
            *backup["groups"],
            *ws_hub["groups"],
            *audit["groups"],
        ]
    }


def state_check(alert: str, state: str, time: str, expected: int) -> dict[str, object]:
    return {
        "expr": (
            f'count(ALERTS{{alertname="{alert}",alertstate="{state}"}}) or vector(0)'
        ),
        "eval_time": time,
        "exp_samples": [{"labels": "{}", "value": expected}],
    }


def backup_cases() -> list[dict[str, object]]:
    """Stale and failed parts fire, and so do metrics that disappear for good."""
    target = 'instance="10.0.0.2:9103",job="backup-agent"'
    age = f'ue_backup_last_success_age_seconds{{{target},part="files"}}'
    result = f'ue_backup_last_result{{{target},part="files"}}'
    limit = f"ue_backup_max_age_seconds{{{target}}}"
    # The same service after it was recreated with another address.
    recreated = 'ue_backup_max_age_seconds{instance="10.0.0.3:9103",job="backup-agent"}'

    def case(
        name: str, series: dict[str, str], checks: list[tuple[str, str, int]]
    ) -> dict[str, object]:
        alert = name.rsplit("-", 1)[0]
        return {
            "name": name,
            "interval": "30s",
            "input_series": [
                {"series": key, "values": values} for key, values in series.items()
            ],
            "promql_expr_test": [
                state_check(alert, state, time, expected)
                for time, state, expected in checks
            ],
        }

    steady = {limit: "46800+0x120"}
    return [
        case(
            "BackupStale-high",
            {**steady, age: "46900+0x120"},
            [("4m30s", "pending", 1), ("4m30s", "firing", 0), ("5m", "firing", 1)],
        ),
        case(
            "BackupStale-low",
            {**steady, age: "46700+0x120"},
            [("10m", "pending", 0), ("10m", "firing", 0)],
        ),
        case(
            "BackupFailed-high",
            {result: "0+0x60"},
            [("14m30s", "pending", 1), ("14m30s", "firing", 0), ("15m", "firing", 1)],
        ),
        case(
            "BackupFailed-low",
            # One failed attempt that the retry repairs within ten minutes.
            {result: "1+0x10 0+0x19 1+0x40"},
            [("10m", "pending", 1), ("10m", "firing", 0), ("30m", "firing", 0)],
        ),
        case(
            "BackupMetricsMissing-high",
            # Served for five minutes, then gone for good: still firing days later.
            {limit: "46800+0x10 stale"},
            [
                ("30m", "pending", 1),
                ("30m", "firing", 0),
                ("50m", "firing", 1),
                ("3d1h", "firing", 1),
            ],
        ),
        case(
            "BackupMetricsMissing-recreated",
            {limit: "46800+0x10 stale", recreated: "_x11 46800+0x110"},
            [("50m", "pending", 0), ("50m", "firing", 0)],
        ),
        case(
            "BackupMetricsMissing-low",
            steady,
            [("50m", "pending", 0), ("50m", "firing", 0)],
        ),
    ]


def audit_cases() -> list[dict[str, object]]:
    """Damage fires until a later intact check; more damage and no check fire too."""
    worker = 'instance="notifications-worker:9101",job="notifications-worker"'
    metric = "ue_audit_chain_check_timestamp_seconds"
    intact = f'{metric}{{{worker},result="intact"}}'
    damaged = f'{metric}{{{worker},result="damaged"}}'
    faulty = f'ue_audit_chain_faulty_chains{{{worker},part="records"}}'
    # The value is the time of the check, so here it is the time of its series.
    old_then_gone = "60+0x4 stale"
    newer_later = "_x5 120+0x20"

    def case(
        name: str,
        series: dict[str, str],
        checks: list[tuple[str, str, int]],
        interval: str = "30s",
    ) -> dict[str, object]:
        alert = name.split("-", 1)[0]
        return {
            "name": name,
            "interval": interval,
            "input_series": [
                {"series": key, "values": values} for key, values in series.items()
            ],
            "promql_expr_test": [
                state_check(alert, state, time, expected)
                for time, state, expected in checks
            ],
        }

    return [
        case(
            "AuditChainDamaged-high",
            {intact: old_then_gone, damaged: newer_later},
            [("5m", "firing", 1)],
        ),
        # The worker restarted and has not finished its check yet.
        case(
            "AuditChainDamaged-restarted",
            {damaged: old_then_gone},
            [("30m", "firing", 1), ("6d", "firing", 1)],
        ),
        case(
            "AuditChainDamaged-low",
            {damaged: old_then_gone, intact: newer_later},
            [("5m", "firing", 0)],
        ),
        # Days later the newer intact check still counts.
        case(
            "AuditChainDamaged-repaired-low",
            {damaged: old_then_gone, intact: "_x5 120+0x4 stale"},
            [("6d", "firing", 0)],
        ),
        # One chain was faulty, then a second one: the first alert said it all
        # along, this one says that there is more.
        case(
            "AuditChainDamageGrew-high",
            {faulty: "1+0x5 2+0x20"},
            [("2m", "firing", 0), ("5m", "firing", 1)],
        ),
        # A lasting fault, and one that was repaired, are no new damage.
        case(
            "AuditChainDamageGrew-low",
            {faulty: "2+0x5 1+0x20"},
            [("2m", "firing", 0), ("5m", "firing", 0)],
        ),
        # The worker stopped after the check that found more.
        case(
            "AuditChainDamageGrew-stopped-high",
            {faulty: "1+0x1 2+0x1 stale"},
            [("30m", "firing", 1)],
        ),
        # A week after the count last was lower it is the known damage.
        case(
            "AuditChainDamageGrew-week-low",
            {faulty: "1+0x1 2+0x200"},
            [("6d", "firing", 1), ("8d", "firing", 0)],
            interval="1h",
        ),
        # The worker stopped after one check: 36 h after it, then the pending time.
        case(
            "AuditChainCheckStale-high",
            {intact: "0+0x10 stale"},
            [("36h", "firing", 0), ("36h15m", "pending", 1), ("36h31m", "firing", 1)],
        ),
        case(
            "AuditChainCheckStale-never",
            {f"up{{{worker}}}": "1+0x80"},
            [("29m", "firing", 0), ("31m", "firing", 1)],
        ),
        case(
            "AuditChainCheckStale-low",
            {intact: "0+0x10 stale"},
            [("35h", "pending", 0), ("35h", "firing", 0)],
        ),
    ]


def fixture() -> dict[str, object]:
    cases: list[tuple[str, dict[str, int | str], dict[str, int | str], str, str]] = [
        (
            "OutboxStagnant",
            {"outbox_pending_events_total": 101},
            {"outbox_pending_events_total": 100},
            "4m30s",
            "5m",
        ),
        (
            "DatabasePoolSaturation",
            {"db_pool_checkedout": 9, "db_pool_size": 10},
            {"db_pool_checkedout": 8, "db_pool_size": 10},
            "4m30s",
            "5m",
        ),
        (
            "DatabasePoolExhausted",
            {"db_pool_checkedout": 10, "db_pool_size": 10},
            {"db_pool_checkedout": 9, "db_pool_size": 10},
            "30s",
            "1m",
        ),
        (
            "WsHubDown",
            {'up{job="ws-hub"}': "0+0x12"},
            {'up{job="ws-hub"}': "1+0x12"},
            "30s",
            "1m",
        ),
        (
            "WsHubBroadcastDrops",
            {"ws_hub_broadcast_drops_total": "0+1x12"},
            {"ws_hub_broadcast_drops_total": "5+0x12"},
            "1m",
            "1m30s",
        ),
    ]
    tests = []
    for alert, high, low, pending_time, firing_time in cases:
        for label, series in (("high", high), ("low", low)):
            checks = []
            if label == "high":
                for time, pending, firing in (
                    (pending_time, 1, 0),
                    (firing_time, 0, 1),
                ):
                    checks.extend(
                        [
                            state_check(alert, "pending", time, pending),
                            state_check(alert, "firing", time, firing),
                        ]
                    )
            else:
                checks.extend(
                    [
                        state_check(alert, "pending", "6m", 0),
                        state_check(alert, "firing", "6m", 0),
                    ]
                )
            input_series = [
                {
                    "series": name,
                    "values": value if isinstance(value, str) else f"{value}+0x12",
                }
                for name, value in series.items()
            ]
            tests.append(
                {
                    "name": f"{alert}-{label}",
                    "interval": "30s",
                    "input_series": input_series,
                    "promql_expr_test": checks,
                }
            )
    return {
        "rule_files": ["rules.json"],
        "evaluation_interval": "30s",
        "tests": [*tests, *backup_cases(), *audit_cases()],
    }


def main() -> None:
    args = sys.argv[1:]
    if args == ["image"]:
        print(image())
    elif args == ["rules"]:
        print(json.dumps(rules()))
    elif args == ["fixture"]:
        print(json.dumps(fixture()))
    else:
        raise SystemExit("Expected image, rules, or fixture")


if __name__ == "__main__":
    main()
