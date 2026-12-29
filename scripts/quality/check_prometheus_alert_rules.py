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
# The alert rules of the gateway L1 cache and event image cleanup, loaded by the
# same Prometheus.
GATEWAY_RULES = "infrastructure/observability/alerts/gateway.yaml"

# Series of the backup alert cases.
BACKUP_TARGET = 'instance="10.0.0.2:9103",job="backup-agent"'
BACKUP_LIMIT = f"ue_backup_max_age_seconds{{{BACKUP_TARGET}}}"
# Served for five minutes, then gone for good.
BACKUP_GONE = {BACKUP_LIMIT: "46800+0x10 stale"}

# Series of the audit chain alert cases. The value of a check series is the time
# of that check, in seconds from the first sample.
AUDIT_WORKER = 'instance="notifications-worker:9101",job="notifications-worker"'
AUDIT_METRIC = "ue_audit_chain_check_timestamp_seconds"
AUDIT_INTACT = f'{AUDIT_METRIC}{{{AUDIT_WORKER},result="intact"}}'
AUDIT_DAMAGED = f'{AUDIT_METRIC}{{{AUDIT_WORKER},result="damaged"}}'
AUDIT_FAULTY = f'ue_audit_chain_faulty_chains{{{AUDIT_WORKER},part="records"}}'
OLD_THEN_GONE = "60+0x4 stale"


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
    gateway = yaml.safe_load((ROOT / GATEWAY_RULES).read_text(encoding="utf-8"))
    if not isinstance(gateway["groups"], list) or not gateway["groups"]:
        raise ValueError("Expected nonempty gateway alert groups")
    return {
        "groups": [
            *k8s_groups,
            *backup["groups"],
            *ws_hub["groups"],
            *audit["groups"],
            *gateway["groups"],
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


def alert_case(
    name: str,
    series: dict[str, str],
    checks: list[tuple[str, str, int]],
    interval: str = "30s",
) -> dict[str, object]:
    """A case of the alert that its name starts with."""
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


def backup_cases() -> list[dict[str, object]]:
    """Stale and failed parts fire, and so do metrics that disappear for good."""
    age = f'ue_backup_last_success_age_seconds{{{BACKUP_TARGET},part="files"}}'
    result = f'ue_backup_last_result{{{BACKUP_TARGET},part="files"}}'
    # The same service after it was recreated with another address.
    recreated = 'ue_backup_max_age_seconds{instance="10.0.0.3:9103",job="backup-agent"}'

    steady = {BACKUP_LIMIT: "46800+0x120"}
    return [
        alert_case(
            "BackupStale-high",
            {**steady, age: "46900+0x120"},
            [("4m30s", "pending", 1), ("4m30s", "firing", 0), ("5m", "firing", 1)],
        ),
        alert_case(
            "BackupStale-low",
            {**steady, age: "46700+0x120"},
            [("10m", "pending", 0), ("10m", "firing", 0)],
        ),
        alert_case(
            "BackupFailed-high",
            {result: "0+0x60"},
            [("14m30s", "pending", 1), ("14m30s", "firing", 0), ("15m", "firing", 1)],
        ),
        alert_case(
            "BackupFailed-low",
            # One failed attempt that the retry repairs within ten minutes.
            {result: "1+0x10 0+0x19 1+0x40"},
            [("10m", "pending", 1), ("10m", "firing", 0), ("30m", "firing", 0)],
        ),
        alert_case(
            "BackupMetricsMissing-high",
            BACKUP_GONE,
            [("30m", "pending", 1), ("30m", "firing", 0), ("50m", "firing", 1)],
        ),
        alert_case(
            "BackupMetricsMissing-recreated",
            {**BACKUP_GONE, recreated: "_x11 46800+0x110"},
            [("50m", "pending", 0), ("50m", "firing", 0)],
        ),
        alert_case(
            "BackupMetricsMissing-low",
            steady,
            [("50m", "pending", 0), ("50m", "firing", 0)],
        ),
    ]


def audit_cases() -> list[dict[str, object]]:
    """Damage fires until a later intact check; more damage and no check fire too."""
    newer_later = "_x5 120+0x20"
    return [
        alert_case(
            "AuditChainDamaged-high",
            {AUDIT_INTACT: OLD_THEN_GONE, AUDIT_DAMAGED: newer_later},
            [("5m", "firing", 1)],
        ),
        # The worker restarted and has not finished its check yet.
        alert_case(
            "AuditChainDamaged-restarted",
            {AUDIT_DAMAGED: OLD_THEN_GONE},
            [("30m", "firing", 1)],
        ),
        alert_case(
            "AuditChainDamaged-low",
            {AUDIT_DAMAGED: OLD_THEN_GONE, AUDIT_INTACT: newer_later},
            [("5m", "firing", 0)],
        ),
        # One chain was faulty, then a second one: the first alert said it all
        # along, this one says that there is more.
        alert_case(
            "AuditChainDamageGrew-high",
            {AUDIT_FAULTY: "1+0x5 2+0x20"},
            [("2m", "firing", 0), ("5m", "firing", 1)],
        ),
        # A lasting fault, and one that was repaired, are no new damage.
        alert_case(
            "AuditChainDamageGrew-low",
            {AUDIT_FAULTY: "2+0x5 1+0x20"},
            [("2m", "firing", 0), ("5m", "firing", 0)],
        ),
        # The worker stopped after the check that found more.
        alert_case(
            "AuditChainDamageGrew-stopped-high",
            {AUDIT_FAULTY: "1+0x1 2+0x1 stale"},
            [("30m", "firing", 1)],
        ),
        # The worker stopped after one check: 36 h after it, then the pending
        # time. The check was 35 h before the first sample, so its 36th hour ends
        # one hour into the case.
        alert_case(
            "AuditChainCheckStale-high",
            {AUDIT_INTACT: "-126000+0x10 stale"},
            [("1h", "firing", 0), ("1h15m", "pending", 1), ("1h31m", "firing", 1)],
        ),
        alert_case(
            "AuditChainCheckStale-never",
            {f"up{{{AUDIT_WORKER}}}": "1+0x80"},
            [("29m", "firing", 0), ("31m", "firing", 1)],
        ),
    ]


def gateway_cases() -> list[dict[str, object]]:
    """High L1 cache eviction rate and refused image cleanup both fire."""
    evictions = 'gateway_l1_cache_evictions_total{job="gateway"}'
    hits = 'gateway_l1_cache_hits_total{job="gateway"}'
    misses = 'gateway_l1_cache_misses_total{job="gateway"}'
    cleanup_errors = 'periodic_task_event_image_cleanup_errors_total{job="backend"}'
    return [
        alert_case(
            "GatewayL1CacheEfficiencyLow-high",
            {evictions: "0+3x20", hits: "0+2x20", misses: "0+2x20"},
            [
                ("5m", "pending", 1),
                ("5m", "firing", 0),
                ("5m30s", "pending", 0),
                ("5m30s", "firing", 1),
            ],
        ),
        alert_case(
            "GatewayL1CacheEfficiencyLow-low",
            {evictions: "0+1x20", hits: "0+2x20", misses: "0+2x20"},
            [("6m", "pending", 0), ("6m", "firing", 0)],
        ),
        alert_case(
            "EventImageCleanupRefused-high",
            {cleanup_errors: "0 1+0x36"},
            [
                ("15m", "pending", 1),
                ("15m", "firing", 0),
                ("15m30s", "pending", 0),
                ("15m30s", "firing", 1),
            ],
        ),
        alert_case(
            "EventImageCleanupRefused-low",
            {cleanup_errors: "5+0x36"},
            [("16m", "pending", 0), ("16m", "firing", 0)],
        ),
    ]


def long_cases() -> list[dict[str, object]]:
    """Checks hours and days ahead: how far back the rules still see a sample.

    promtool evaluates every rule at every step up to the last check of a case,
    so these cases have a file of their own that steps once an hour. A check has
    to lie on a step: between two steps an expected 0 passes without looking.
    """
    return [
        # Still firing days after the metrics went away.
        alert_case(
            "BackupMetricsMissing-days-later-high",
            BACKUP_GONE,
            [("3d1h", "firing", 1)],
        ),
        alert_case(
            "AuditChainDamaged-days-later-high",
            {AUDIT_DAMAGED: OLD_THEN_GONE},
            [("6d", "firing", 1)],
        ),
        # Days later the newer intact check still counts.
        alert_case(
            "AuditChainDamaged-repaired-low",
            {AUDIT_DAMAGED: OLD_THEN_GONE, AUDIT_INTACT: "_x5 120+0x4 stale"},
            [("6d", "firing", 0)],
        ),
        # A week after the count last was lower it is the known damage.
        alert_case(
            "AuditChainDamageGrew-week-low",
            {AUDIT_FAULTY: "1+0x1 2+0x200"},
            [("6d", "firing", 1), ("8d", "firing", 0)],
            interval="1h",
        ),
        # A check 35 or 36 hours old is still seen and is not yet too old.
        alert_case(
            "AuditChainCheckStale-low",
            {AUDIT_INTACT: "0+0x10 stale"},
            [("35h", "pending", 0), ("35h", "firing", 0)],
        ),
        alert_case(
            "AuditChainCheckStale-old-high",
            {AUDIT_INTACT: "0+0x10 stale"},
            [("36h", "firing", 0), ("38h", "firing", 1)],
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
        "tests": [*tests, *backup_cases(), *audit_cases(), *gateway_cases()],
    }


def long_fixture() -> dict[str, object]:
    return {
        "rule_files": ["rules.json"],
        "evaluation_interval": "1h",
        "tests": long_cases(),
    }


def main() -> None:
    args = sys.argv[1:]
    if args == ["image"]:
        print(image())
    elif args == ["rules"]:
        print(json.dumps(rules()))
    elif args == ["fixture"]:
        print(json.dumps(fixture()))
    elif args == ["long-fixture"]:
        print(json.dumps(long_fixture()))
    else:
        raise SystemExit("Expected image, rules, fixture, or long-fixture")


if __name__ == "__main__":
    main()
