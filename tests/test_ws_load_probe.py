"""Hub metric probing for the ws-hub load tooling; runs without a stand."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from scripts.loadtest import probe

EXPOSITION = """\
# HELP ws_hub_active_connections Number of currently connected WebSocket clients.
# TYPE ws_hub_active_connections gauge
ws_hub_active_connections 42
ws_hub_active_goroutines 130
process_resident_memory_bytes 1.5e+08
go_goroutines 160
ws_hub_auth_failures_total{reason="invalid_token"} 3
ws_hub_broadcast_drops_total 7
unrelated_metric{a="b"} 9
ws_hub_broadcast_queue_depth NaN
go_memstats_heap_inuse_bytes 2048 1700000000000
"""


def _sample(t: float, **values: float) -> dict[str, Any]:
    return {"t": t, "ok": True, "values": values}


def test_exposition_parser_keeps_only_wanted_series() -> None:
    parsed = probe.parse_prometheus_text(EXPOSITION)
    assert parsed == {
        "ws_hub_active_connections": 42.0,
        "ws_hub_active_goroutines": 130.0,
        "process_resident_memory_bytes": 150_000_000.0,
        "go_goroutines": 160.0,
        "ws_hub_broadcast_drops_total": 7.0,
        "go_memstats_heap_inuse_bytes": 2048.0,
    }


def test_labelled_series_of_one_name_are_summed() -> None:
    text = 'ws_hub_sessions_revoked_total{a="1"} 2\nws_hub_sessions_revoked_total{a="2"} 3\n'
    assert probe.parse_prometheus_text(text) == {"ws_hub_sessions_revoked_total": 5.0}


def test_counter_delta_survives_a_process_restart() -> None:
    assert probe.counter_delta([10, 15, 20]) == 10
    assert probe.counter_delta([10, 15, 2, 6]) == 5 + 2 + 4
    assert probe.counter_delta([10]) is None
    assert probe.counter_delta([]) is None


def test_fetcher_accepts_only_plain_http() -> None:
    for bad in (
        "https://127.0.0.1:19108/metrics",
        "ftp://x/metrics",
        "127.0.0.1:19108",
        "http://",
    ):
        with pytest.raises(probe.ProbeError, match="local stand"):
            probe.make_fetcher(bad)


def test_a_failed_scrape_is_recorded_not_raised() -> None:
    def broken() -> str:
        raise probe.ProbeError("metrics endpoint unreachable: ConnectionRefusedError")

    record = probe.sample_once(broken, clock=lambda: 12.5)
    assert record == {
        "t": 12.5,
        "ok": False,
        "error": "metrics endpoint unreachable: ConnectionRefusedError",
    }
    assert (
        probe.sample_once(lambda: EXPOSITION, clock=lambda: 1.0)["values"][
            "go_goroutines"
        ]
        == 160.0
    )


def test_sampler_stops_on_the_stop_file(tmp_path: Path) -> None:
    out, stop = tmp_path / "probe.jsonl", tmp_path / "stop"
    now = {"t": 0.0}
    calls = {"n": 0}

    def clock() -> float:
        return now["t"]

    def sleep(seconds: float) -> None:
        now["t"] += seconds
        calls["n"] += 1
        if calls["n"] == 3:
            stop.write_text("", encoding="utf-8")

    written = probe.run_sampler(
        lambda: EXPOSITION,
        interval_s=5,
        out_path=out,
        stop_file=stop,
        max_seconds=1000,
        clock=clock,
        sleep=sleep,
    )
    lines = out.read_text(encoding="utf-8").splitlines()
    assert written == len(lines) == 4
    assert [json.loads(line)["t"] for line in lines] == [0.0, 5.0, 10.0, 15.0]


def test_sampler_has_a_hard_time_limit(tmp_path: Path) -> None:
    now = {"t": 0.0}

    def sleep(seconds: float) -> None:
        now["t"] += seconds

    written = probe.run_sampler(
        lambda: EXPOSITION,
        interval_s=10,
        out_path=tmp_path / "p.jsonl",
        stop_file=tmp_path / "never",
        max_seconds=35,
        clock=lambda: now["t"],
        sleep=sleep,
    )
    assert written == 5
    with pytest.raises(probe.ProbeError, match="positive"):
        probe.run_sampler(
            lambda: "",
            interval_s=0,
            out_path=tmp_path / "q",
            stop_file=tmp_path / "s",
            max_seconds=1,
        )


def test_samples_load_sorted_and_reject_garbage(tmp_path: Path) -> None:
    path = tmp_path / "p.jsonl"
    path.write_text(
        '{"t": 2, "ok": false}\n\n{"t": 1, "ok": false}\n', encoding="utf-8"
    )
    assert [s["t"] for s in probe.load_samples(path)] == [1, 2]
    path.write_text("not json\n", encoding="utf-8")
    with pytest.raises(probe.ProbeError, match="not JSON"):
        probe.load_samples(path)
    path.write_text('{"ok": true}\n', encoding="utf-8")
    with pytest.raises(probe.ProbeError, match="timestamp"):
        probe.load_samples(path)


def _run_samples() -> list[dict[str, Any]]:
    samples = [
        _sample(
            float(t),
            ws_hub_active_goroutines=20.0,
            ws_hub_active_connections=0.0,
            process_resident_memory_bytes=50e6,
        )
        for t in range(0, 10, 5)
    ]
    for t in range(100, 400, 10):
        grow = 100e6 + (t - 100) * 1e4
        samples.append(
            _sample(
                float(t),
                ws_hub_active_goroutines=3 * 20.0 + 20,
                ws_hub_active_connections=20.0,
                process_resident_memory_bytes=grow,
                ws_hub_broadcast_queue_depth=float(t % 7),
                ws_hub_broadcast_drops_total=0.0,
            )
        )
    samples.append({"t": 250.5, "ok": False, "error": "x"})
    for t in (420.0, 430.0, 440.0):
        samples.append(
            _sample(
                t,
                ws_hub_active_goroutines=22.0,
                ws_hub_active_connections=0.0,
                process_resident_memory_bytes=110e6,
            )
        )
    return sorted(samples, key=lambda s: s["t"])


def test_summary_reduces_the_run_to_probe_metrics() -> None:
    summary = probe.summarize(
        _run_samples(),
        run_started_at=100.0,
        run_ended_at=400.0,
        steady_start_at=130.0,
        steady_end_at=380.0,
        expected_connections=20,
    )
    assert summary["probe.scrape_errors"] == 1
    assert summary["probe.connections_peak_ratio"] == 1.0
    assert summary["probe.goroutines_peak"] == 80.0
    assert summary["probe.goroutines_per_connection"] == 4.0
    assert summary["probe.queue_depth_max"] == 6.0
    assert summary["probe.broadcast_drops_delta"] == 0.0
    assert summary["probe.connections_after_stop"] == 0.0
    assert summary["probe.goroutines_after_stop_delta"] == 2.0
    assert summary["probe.rss_peak_bytes"] == pytest.approx(100e6 + 290 * 1e4)
    growth = summary["probe.rss_steady_growth_ratio"]
    assert growth is not None and 1.0 < growth < 1.1


def test_missing_data_yields_none_not_zero() -> None:
    summary = probe.summarize(
        [],
        run_started_at=0.0,
        run_ended_at=10.0,
        steady_start_at=2.0,
        steady_end_at=8.0,
        expected_connections=20,
    )
    assert summary["probe.scrape_errors"] == 0
    for name in (
        "probe.rss_peak_bytes",
        "probe.rss_steady_growth_ratio",
        "probe.goroutines_peak",
        "probe.connections_peak_ratio",
        "probe.connections_after_stop",
        "probe.goroutines_after_stop_delta",
        "probe.broadcast_drops_delta",
    ):
        assert summary[name] is None, name


def test_a_short_steady_window_gives_no_growth_ratio() -> None:
    samples = [
        _sample(float(t), process_resident_memory_bytes=1e8)
        for t in range(100, 130, 10)
    ]
    summary = probe.summarize(
        samples,
        run_started_at=100.0,
        run_ended_at=200.0,
        steady_start_at=100.0,
        steady_end_at=200.0,
        expected_connections=1,
    )
    assert summary["probe.rss_steady_growth_ratio"] is None
