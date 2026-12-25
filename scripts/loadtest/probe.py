"""Scrape ws-hub's Prometheus endpoint and turn the samples into probe metrics.

The hub exposes memory and goroutine figures only on its scrape-only listener
(``WS_HUB_METRICS_ADDR``, ``127.0.0.1:9108`` inside the container by default).
The load overlay in ``tests/performance/ws_load/compose.metrics.yml`` publishes
that listener on the loopback interface of the disposable stack. The sampler
stops when a stop file appears or its hard time limit passes, so a lost runner
cannot leave it behind.
"""

from __future__ import annotations

import http.client
import json
import math
import os
import re
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from pathlib import Path
from statistics import median
from typing import Any
from urllib.parse import urlsplit

from scripts.loadtest import targets

WANTED_SERIES = (
    "process_resident_memory_bytes",
    "process_open_fds",
    "go_goroutines",
    "go_memstats_heap_inuse_bytes",
    "ws_hub_active_connections",
    "ws_hub_active_goroutines",
    "ws_hub_broadcast_queue_depth",
    "ws_hub_broadcast_drops_total",
    "ws_hub_messages_delivered_total",
    "ws_hub_sessions_revoked_total",
)
_LINE_RE = re.compile(
    r"^(?P<name>[a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+"
    r"(?P<value>[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)(?:\s+-?\d+)?$"
)
DEFAULT_TIMEOUT_S = 5.0
# The hub does not answer for a moment after `docker restart` returns.
RESTART_GRACE_S = 10.0
MIN_WINDOW_SAMPLES = 5


class ProbeError(RuntimeError):
    """The metrics endpoint could not be read or understood."""


def parse_prometheus_text(text: str) -> dict[str, float]:
    """Sum every series of each wanted metric name; ignore the rest."""
    totals: dict[str, float] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = _LINE_RE.match(line)
        if match is None or match["name"] not in WANTED_SERIES:
            continue
        value = float(match["value"])
        if not math.isfinite(value):
            continue
        totals[match["name"]] = totals.get(match["name"], 0.0) + value
    return totals


def make_fetcher(url: str, timeout_s: float = DEFAULT_TIMEOUT_S) -> Callable[[], str]:
    """Return a function that reads the metrics text over plain HTTP."""
    try:
        targets.require_local_url(
            url, targets.TARGET_SCHEMES["WS_LOAD_METRICS_URL"], "the metrics URL"
        )
    except targets.TargetError as exc:
        raise ProbeError(str(exc)) from exc
    parts = urlsplit(url)
    host = str(parts.hostname)
    path = (parts.path or "/metrics") + (f"?{parts.query}" if parts.query else "")

    def fetch() -> str:
        connection = http.client.HTTPConnection(
            host, parts.port or 80, timeout=timeout_s
        )
        try:
            connection.request("GET", path)
            response = connection.getresponse()
            body = response.read(8_000_000)
            if response.status != 200:
                raise ProbeError(f"metrics endpoint answered HTTP {response.status}")
            return body.decode("utf-8", errors="replace")
        except (OSError, http.client.HTTPException) as exc:
            raise ProbeError(
                f"metrics endpoint unreachable: {type(exc).__name__}"
            ) from exc
        finally:
            connection.close()

    return fetch


def sample_once(
    fetch: Callable[[], str], clock: Callable[[], float] = time.time
) -> dict[str, Any]:
    """One JSON-ready record; a failed scrape is recorded, never raised."""
    stamp = clock()
    try:
        values = parse_prometheus_text(fetch())
    except ProbeError as exc:
        return {"t": stamp, "ok": False, "error": str(exc)}
    return {"t": stamp, "ok": True, "values": values}


def run_sampler(
    fetch: Callable[[], str],
    *,
    interval_s: float,
    out_path: Path,
    stop_file: Path,
    max_seconds: float,
    clock: Callable[[], float] = time.time,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    """Append one record per interval until the stop file exists or time runs out."""
    if interval_s <= 0 or max_seconds <= 0:
        raise ProbeError("interval and max_seconds must be positive")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = clock() + max_seconds
    written = 0
    with out_path.open("a", encoding="utf-8", newline="\n") as handle:
        while True:
            record = sample_once(fetch, clock)
            handle.write(json.dumps(record, separators=(",", ":")) + "\n")
            handle.flush()
            written += 1
            if os.path.exists(stop_file) or clock() >= deadline:
                return written
            sleep(interval_s)


def load_samples(path: Path) -> list[dict[str, Any]]:
    samples: list[dict[str, Any]] = []
    for number, line in enumerate(
        path.read_text(encoding="utf-8").splitlines(), start=1
    ):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError as exc:
            raise ProbeError(f"probe line {number} is not JSON") from exc
        if not isinstance(record, dict) or not isinstance(record.get("t"), int | float):
            raise ProbeError(f"probe line {number} lacks a timestamp")
        samples.append(record)
    return sorted(samples, key=lambda record: record["t"])


def _ok(samples: Iterable[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    return [sample for sample in samples if sample.get("ok") and sample.get("values")]


def _series(samples: Sequence[Mapping[str, Any]], name: str) -> list[float]:
    return [sample["values"][name] for sample in samples if name in sample["values"]]


def counter_delta(values: Sequence[float]) -> float | None:
    """Total increase of a counter, treating a drop as a process restart."""
    if len(values) < 2:
        return None
    total = 0.0
    previous = values[0]
    for value in values[1:]:
        total += value - previous if value >= previous else value
        previous = value
    return total


def _edge_medians(values: Sequence[float]) -> tuple[float, float] | None:
    if len(values) < MIN_WINDOW_SAMPLES:
        return None
    edge = max(1, len(values) // 5)
    return float(median(values[:edge])), float(median(values[-edge:]))


def summarize(
    samples: Sequence[Mapping[str, Any]],
    *,
    run_started_at: float,
    run_ended_at: float,
    steady_start_at: float,
    steady_end_at: float,
    expected_connections: int,
    planned_outage: tuple[float, float] | None = None,
) -> dict[str, float | None]:
    """Reduce the samples to the ``probe.*`` metrics the report rules name."""
    during = [s for s in samples if run_started_at <= s["t"] <= run_ended_at]
    # A lost sample before or after the run damages the report as much as one during it.
    scrape_errors = sum(
        1
        for sample in samples
        if not (sample.get("ok") and sample.get("values"))
        and not (
            planned_outage
            and planned_outage[0] <= sample["t"] <= planned_outage[1] + RESTART_GRACE_S
        )
    )
    before = _ok(s for s in samples if s["t"] < run_started_at - 1)
    after = _ok(s for s in samples if s["t"] > run_ended_at)
    run = _ok(during)
    steady = _ok(s for s in during if steady_start_at <= s["t"] <= steady_end_at)

    result: dict[str, float | None] = {
        "probe.scrape_errors": float(scrape_errors),
        "probe.restart_s": planned_outage[1] - planned_outage[0]
        if planned_outage
        else None,
    }
    rss = _series(run, "process_resident_memory_bytes")
    result["probe.rss_peak_bytes"] = max(rss) if rss else None
    edges = _edge_medians(_series(steady, "process_resident_memory_bytes"))
    result["probe.rss_steady_growth_ratio"] = (
        edges[1] / edges[0] if edges and edges[0] > 0 else None
    )
    goroutines = _series(run, "ws_hub_active_goroutines")
    result["probe.goroutines_peak"] = max(goroutines) if goroutines else None
    ratios = [
        sample["values"]["ws_hub_active_goroutines"]
        / sample["values"]["ws_hub_active_connections"]
        for sample in steady
        if sample["values"].get("ws_hub_active_connections", 0) > 0
        and "ws_hub_active_goroutines" in sample["values"]
    ]
    result["probe.goroutines_per_connection"] = (
        float(median(ratios)) if ratios else None
    )
    connections = _series(run, "ws_hub_active_connections")
    result["probe.connections_peak_ratio"] = (
        max(connections) / expected_connections
        if connections and expected_connections
        else None
    )
    depth = _series(run, "ws_hub_broadcast_queue_depth")
    result["probe.queue_depth_max"] = max(depth) if depth else None
    result["probe.broadcast_drops_delta"] = counter_delta(
        _series(run, "ws_hub_broadcast_drops_total")
    )
    final = _series(after, "ws_hub_active_connections")
    result["probe.connections_after_stop"] = final[-1] if final else None
    base = _series(before, "ws_hub_active_goroutines")
    tail = _series(after, "ws_hub_active_goroutines")[-3:]
    result["probe.goroutines_after_stop_delta"] = (
        float(median(tail)) - float(median(base)) if base and tail else None
    )
    return result
