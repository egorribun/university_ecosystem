"""The Grafana boards query exported series and Compose Grafana loads them."""

from __future__ import annotations

import importlib
import json
import re
from pathlib import Path, PurePosixPath

import pytest
import yaml
from prometheus_client import REGISTRY, CollectorRegistry

from app.core.observability import create_worker_metrics
from app.services.audit_chain_check import AuditChainCheck

ROOT = Path(__file__).resolve().parents[2]
PLATFORM_BOARD = "docs/observability/grafana-dashboard.json"
BOARDS = (PLATFORM_BOARD, "docs/observability/ws-hub-dashboard.json")
PROVIDER = (
    "infrastructure/observability/grafana/provisioning/dashboards/dashboards.yaml"
)
COMPOSE_FILES = ("docker-compose.full.yml", "docker-compose.observability.yml")
# Importing one of these registers its collectors in the default registry.
METRIC_MODULES = (
    "app.auth.rbac",
    "app.core.metrics",
    "app.core.nats_broker",
    "app.core.ratelimit.circuit_breaker",
    "app.core.ratelimit.middleware",
    "app.services.privacy_cleanup",
    "app.services.ws_hub_client",
)

_GO_GATEWAY_NAME_RE = re.compile(r'Name:\s*"(gateway_[a-z0-9_]+)"')
# Everything in an expression that names something other than a series.
_PROMQL_NOISE_RE = re.compile(
    r'"(?:\\.|[^"\\])*"|\{[^}]*\}|\[[^\]]*\]|\b(?:by|without)\s*\([^)]*\)'
)
_PROMQL_SERIES_RE = re.compile(r"\b[a-zA-Z_:][a-zA-Z0-9_:]*\b(?!\s*\()")


def _grafana_volumes(compose_file: str) -> list[str]:
    # ``compose`` builds the node tree only, so Compose's ``!override`` tags stay
    # harmless.
    source = (ROOT / compose_file).read_text(encoding="utf-8")
    node = yaml.compose(source, Loader=yaml.SafeLoader)
    for name in ("services", "grafana", "volumes"):
        [node] = [value for key, value in node.value if key.value == name]
    return [item.value for item in node.value]


def _series(registry: CollectorRegistry) -> set[str]:
    suffixes = {"counter": ("_total",), "histogram": ("_bucket", "_count", "_sum")}
    return {
        family.name + suffix
        for family in registry.collect()
        for suffix in suffixes.get(family.type, ("",))
    }


def _exported_series() -> set[str]:
    for module in METRIC_MODULES:
        importlib.import_module(module)
    scheduler = create_worker_metrics("notifications_scheduler")
    # The notifications worker serves the metric of its audit check too.
    AuditChainCheck(registry=scheduler.registry)
    gateway = {
        name
        for source in (ROOT / "services/gateway").rglob("*.go")
        if not source.name.endswith("_test.go")
        for name in _GO_GATEWAY_NAME_RE.findall(source.read_text(encoding="utf-8"))
    }
    return _series(REGISTRY) | _series(scheduler.registry) | gateway


def _unknown_series(expressions: list[str], exported: set[str]) -> list[str]:
    referenced = {
        name
        for expression in expressions
        for name in _PROMQL_SERIES_RE.findall(_PROMQL_NOISE_RE.sub("", expression))
    }
    return sorted(referenced - exported)


def test_the_platform_board_queries_only_exported_series() -> None:
    board = json.loads((ROOT / PLATFORM_BOARD).read_text(encoding="utf-8"))
    expressions = [
        target["expr"] for panel in board["panels"] for target in panel["targets"]
    ]
    exported = _exported_series()

    assert expressions
    assert _unknown_series(expressions, exported) == []
    assert _unknown_series(
        ["sum by (kind) (rate(removed_metric_total[5m])) / db_health"], exported
    ) == ["removed_metric_total"]


@pytest.mark.parametrize("path", BOARDS)
def test_no_two_panels_of_a_board_overlap(path: str) -> None:
    panels = json.loads((ROOT / path).read_text(encoding="utf-8"))["panels"]
    cells = [
        (x, y)
        for panel in panels
        for grid in [panel["gridPos"]]
        for x in range(grid["x"], grid["x"] + grid["w"])
        for y in range(grid["y"], grid["y"] + grid["h"])
    ]

    assert len(cells) == len(set(cells))
    assert max(x for x, _ in cells) < 24


@pytest.mark.parametrize("compose_file", COMPOSE_FILES)
def test_compose_grafana_loads_every_board(compose_file: str) -> None:
    mounts = {
        source.removeprefix("./"): PurePosixPath(target)
        for source, target, mode in (
            volume.rsplit(":", 2)
            for volume in _grafana_volumes(compose_file)
            if volume.startswith("./")
        )
        if mode == "ro"
    }
    [provider] = yaml.safe_load((ROOT / PROVIDER).read_text(encoding="utf-8"))[
        "providers"
    ]
    directory = PurePosixPath(provider["options"]["path"])

    assert mounts[PROVIDER].parent == PurePosixPath(
        "/etc/grafana/provisioning/dashboards"
    )
    assert {mounts[board].parent for board in BOARDS} == {directory}
    assert len({mounts[board].name for board in BOARDS}) == len(BOARDS)


def test_notifications_scheduler_last_success_age_guards_zero_timestamp() -> None:
    board = json.loads((ROOT / PLATFORM_BOARD).read_text(encoding="utf-8"))
    [panel] = [
        item
        for item in board["panels"]
        if item.get("title") == "Notifications Scheduler Age (seconds)"
    ]
    [target] = [
        item
        for item in panel["targets"]
        if item.get("legendFormat") == "since last success"
    ]

    assert re.search(
        r"\bnotifications_scheduler_last_success_timestamp_seconds\s*>\s*0\b",
        target["expr"],
    )
