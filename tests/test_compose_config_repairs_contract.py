"""Contract tests for Compose overlay networking, Tempo TLS/volume, and OTEL names."""

from __future__ import annotations

import asyncio
import json
import sys
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from tests.test_production_compose_env_contract import _ComposeLoader

ROOT = Path(__file__).resolve().parents[1]


def _compose(relative_path: str) -> dict[str, Any]:
    source = (ROOT / relative_path).read_text(encoding="utf-8").replace("!override", "")
    loader = _ComposeLoader(source)
    try:
        return loader.get_single_data()
    finally:
        loader.dispose()


def test_ci_loadtest_ws_hub_declares_revocation_net() -> None:
    networks = set(
        _compose("docker-compose.ci-loadtest.yml")["services"]["ws-hub"]["networks"]
    )

    assert {"internal", "public", "revocation_net", "cache_net"} <= networks


def test_ci_loadtest_backend_depends_on_healthy_spicedb_for_healthz() -> None:
    layers = (
        "docker-compose.yml",
        "docker-compose.infra.yml",
        "docker-compose.go.yml",
        "docker-compose.ci-loadtest.yml",
    )
    merged_depends_on: dict[str, dict[str, Any]] = {}
    merged_networks: dict[str, set[str]] = {}
    merged_env: dict[str, dict[str, Any]] = {}

    for relative_path in layers:
        services = _compose(relative_path).get("services", {})
        for service_name, service in services.items():
            if not isinstance(service, dict):
                continue

            depends_on = service.get("depends_on")
            deps_map = merged_depends_on.setdefault(service_name, {})
            if isinstance(depends_on, dict):
                for dep_name, dep_spec in depends_on.items():
                    if isinstance(dep_spec, dict) and isinstance(
                        deps_map.get(dep_name), dict
                    ):
                        deps_map[dep_name] = {**deps_map[dep_name], **dep_spec}
                    else:
                        deps_map[dep_name] = dep_spec
            elif isinstance(depends_on, list):
                for dep_name in depends_on:
                    deps_map.setdefault(dep_name, {})

            networks = service.get("networks")
            nets = merged_networks.setdefault(service_name, set())
            if isinstance(networks, dict):
                nets.update(networks.keys())
            elif isinstance(networks, list):
                nets.update(networks)

            environment = service.get("environment")
            env = merged_env.setdefault(service_name, {})
            if isinstance(environment, dict):
                env.update(environment)
            elif isinstance(environment, list):
                for item in environment:
                    if isinstance(item, str) and "=" in item:
                        key, value = item.split("=", 1)
                        env[key] = value

    roots = ("backend", "gateway", "ws-hub", "outbox-worker")
    closure: set[str] = set()
    queue: deque[str] = deque(roots)
    while queue:
        current = queue.popleft()
        if current in closure:
            continue
        closure.add(current)
        for dependency in merged_depends_on.get(current, {}):
            if dependency not in closure:
                queue.append(dependency)

    assert {"spicedb", "spicedb-migrate"} <= closure

    ci_loadtest = _compose("docker-compose.ci-loadtest.yml")
    assert (
        ci_loadtest["services"]["backend"]["depends_on"]["spicedb"]["condition"]
        == "service_healthy"
    )

    assert "service_net" in merged_networks["backend"]
    assert "service_net" in merged_networks["spicedb"]
    assert merged_env["backend"].get("SPICEDB_INSECURE") == "true"
    assert merged_env["spicedb"].get("SPICEDB_GRPC_NO_TLS") == "true"


def test_prod_outbox_worker_shares_service_net_with_minio() -> None:
    prod_worker = _compose("docker-compose.prod.yml")["services"]["outbox-worker"]
    base_minio = _compose("docker-compose.yml")["services"]["minio"]

    assert "minio" in str(prod_worker["environment"]["STORAGE_S3_ENDPOINT_URL"])
    assert "service_net" in base_minio["networks"]
    assert "service_net" in prod_worker.get("networks", [])


def test_observability_tempo_preserves_tls_config_path_and_base_volume() -> None:
    observability = _compose("docker-compose.observability.yml")
    tempo = observability["services"]["tempo"]

    # The command, the configuration mount and the tempo_data volume all come
    # from the base file; a mount here could replace the TLS configuration.
    assert "command" not in tempo
    assert "volumes" not in tempo
    assert "tempo-data" not in observability.get("volumes", {})


def test_observability_notifications_worker_matches_loki_compose_service() -> None:
    for relative_path in (
        "docker-compose.observability.yml",
        "docker-compose.prod.yml",
    ):
        services = _compose(relative_path)["services"]
        assert (
            services.get("notifications-worker", {})
            .get("environment", {})
            .get("OTEL_SERVICE_NAME")
            == "notifications-worker"
        )


def test_observability_backend_matches_loki_compose_service() -> None:
    assert (
        _compose("docker-compose.observability.yml")["services"]["backend"][
            "environment"
        ].get("OTEL_SERVICE_NAME")
        == "backend"
    )


def test_full_notifications_worker_sets_otel_exporters_and_service_name() -> None:
    env = _compose("docker-compose.full.yml")["services"]["notifications-worker"].get(
        "environment", {}
    )

    assert env.get("OTEL_TRACES_EXPORTER") == "none"
    assert env.get("OTEL_METRICS_EXPORTER") == "none"
    assert env.get("OTEL_LOGS_EXPORTER") == "none"
    assert env.get("OTEL_SERVICE_NAME") == "notifications-worker"


def test_full_backend_and_outbox_worker_set_otel_service_names() -> None:
    services = _compose("docker-compose.full.yml")["services"]

    assert (
        services["backend"].get("environment", {}).get("OTEL_SERVICE_NAME") == "backend"
    )
    assert (
        services["outbox-worker"].get("environment", {}).get("OTEL_SERVICE_NAME")
        == "outbox-worker"
    )


def test_base_backend_disables_otel_logs_and_metrics() -> None:
    env = _compose("docker-compose.yml")["services"]["backend"].get("environment", {})

    assert env.get("ENABLE_OTEL_LOGS") == "false"
    assert env.get("ENABLE_OTEL_METRICS") == "false"


def test_base_notifications_worker_configures_otel_endpoint_and_exporters() -> None:
    env = _compose("docker-compose.yml")["services"]["notifications-worker"].get(
        "environment", {}
    )

    assert env.get("OTEL_EXPORTER_OTLP_ENDPOINT") == "http://tempo:4317"
    assert env.get("OTEL_SERVICE_NAME") == "notifications-worker"
    assert env.get("ENABLE_OTEL_LOGS") == "false"
    assert env.get("ENABLE_OTEL_METRICS") == "false"
    assert env.get("OTEL_TRACES_EXPORTER") == "none"
    assert env.get("OTEL_METRICS_EXPORTER") == "none"
    assert env.get("OTEL_LOGS_EXPORTER") == "none"


async def _run_probe(args: list[str]) -> tuple[int, str, str]:
    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=15)
    except TimeoutError:
        process.kill()
        await process.wait()
        raise
    assert process.returncode is not None
    return process.returncode, stdout.decode("utf-8"), stderr.decode("utf-8")


def _notifications_healthcheck_test(compose_spec: str) -> list[str]:
    healthcheck = _compose(compose_spec)["services"]["notifications-worker"][
        "healthcheck"
    ]
    test_cmd = healthcheck["test"]
    assert isinstance(test_cmd, list)
    return test_cmd


def _run_healthcheck_probe(
    script: str, payload: dict[str, Any]
) -> tuple[int, str, str]:
    body = json.dumps(payload).encode("utf-8")

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path != "/healthz":
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        patched_script = script.replace(
            "127.0.0.1:9101", f"127.0.0.1:{server.server_port}"
        )
        args = [sys.executable, "-c", patched_script]
        if sys.platform == "win32":
            return asyncio.run(_run_probe(args), loop_factory=asyncio.ProactorEventLoop)
        return asyncio.run(_run_probe(args))
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.mark.parametrize(
    "compose_spec",
    [
        "docker-compose.yml",
        "docker-compose.full.yml",
        "docker-compose.prod.yml",
    ],
)
@pytest.mark.parametrize(
    ("case", "expected_rc"),
    [
        ("degraded_no_success", 1),
        ("stale_success", 1),
        ("healthy", 0),
    ],
)
def test_notifications_worker_healthcheck_validates_payload(
    compose_spec: str,
    case: str,
    expected_rc: int,
) -> None:
    probe_cmd = _notifications_healthcheck_test(compose_spec)
    assert len(probe_cmd) == 4
    assert probe_cmd[:3] == ["CMD", "python", "-c"]
    script = probe_cmd[3]
    assert "127.0.0.1:9101" in script

    now = time.time()
    payloads: dict[str, dict[str, Any]] = {
        "degraded_no_success": {
            "status": "degraded",
            "last_run": now,
            "last_success": None,
        },
        "stale_success": {
            "status": "ok",
            "last_run": now,
            "last_success": now - 1000,
        },
        "healthy": {
            "status": "ok",
            "last_run": now,
            "last_success": now,
        },
    }
    rc, _, stderr = _run_healthcheck_probe(script, payloads[case])
    assert rc == expected_rc, f"{compose_spec} {case}: rc={rc}, stderr={stderr!r}"
