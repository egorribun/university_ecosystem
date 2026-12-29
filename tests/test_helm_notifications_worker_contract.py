"""The chart must run the reminder scheduler that only Compose ran.

``python -m app.workers.notifications`` is the only periodic producer of the
schedule reminders. A chart without it delivers none, so these contracts render
the chart and hold the workload to the same rules as the other workers.
"""

from __future__ import annotations

import asyncio
import http.server
import ipaddress
import json
import os
import re
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any, ClassVar

import pytest
import yaml
from cryptography.fernet import Fernet

from tests.test_helm_network_egress_guards import _render as _render_unchecked
from tests.test_helm_staging_contract import (
    _existing_secret_command,
    _render_staging,
)

ROOT = Path(__file__).resolve().parents[1]
RELEASE = "reminders"
COMPONENT = "notifications-worker"
KEY = "notifications-database-url"
SECRET_DIR = "/run/secrets/"


def _render(*extra: str) -> list[dict[str, Any]]:
    return _render_staging(*extra, release_name=RELEASE)


def _of_component(
    resources: list[dict[str, Any]], kind: str, component: str = COMPONENT
) -> list[dict[str, Any]]:
    return [
        item
        for item in resources
        if item.get("kind") == kind
        and item["metadata"].get("labels", {}).get("app.kubernetes.io/component")
        == component
    ]


def _policies(resources: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        item
        for item in resources
        if item.get("kind") == "NetworkPolicy"
        and item["metadata"]["name"] == f"{RELEASE}-{COMPONENT}-policy"
    ]


def _deployment(resources: list[dict[str, Any]]) -> dict[str, Any]:
    matches = _of_component(resources, "Deployment")
    assert len(matches) == 1, "the chart must render one reminder scheduler"
    return matches[0]


def _pod(resources: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, Any]]:
    pod = _deployment(resources)["spec"]["template"]["spec"]
    (container,) = pod["containers"]
    return pod, container


def _env(container: dict[str, Any]) -> dict[str, str]:
    names = [item["name"] for item in container["env"]]
    assert len(names) == len(set(names)), "duplicate environment names"
    return {item["name"]: item["value"] for item in container["env"]}


def _projected(pod: dict[str, Any], secret: str) -> set[str]:
    volume = next(
        item
        for item in pod["volumes"]
        if item.get("secret", {}).get("secretName") == secret
    )
    return {item["key"] for item in volume["secret"]["items"]}


async def _python(
    *arguments: str, env: dict[str, str] | None = None
) -> tuple[int, str]:
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        *arguments,
        cwd=ROOT,
        env=env,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    _stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=120)
    assert process.returncode is not None
    return process.returncode, stderr.decode("utf-8", errors="replace")


def test_every_compose_worker_module_has_a_chart_workload() -> None:
    compose = (ROOT / "docker-compose.yml").read_text(encoding="utf-8")
    modules = set(re.findall(r"python -m (app\.workers\.\w+)", compose))
    assert "app.workers.notifications" in modules
    commands = [
        " ".join([*container.get("command", []), *container.get("args", [])])
        for item in _render()
        if item.get("kind") == "Deployment"
        for container in item["spec"]["template"]["spec"]["containers"]
    ]
    for module in sorted(modules):
        assert any(f"python -m {module}" in command for command in commands), module


def test_chart_runs_exactly_one_reminder_scheduler() -> None:
    resources = _render()
    deployment = _deployment(resources)

    assert deployment["spec"]["replicas"] == 1
    # A rollout stops the old scheduler before it starts the new one.
    assert deployment["spec"]["strategy"] == {"type": "Recreate"}
    name = deployment["metadata"]["name"]
    assert not [
        item
        for item in resources
        if item.get("kind") in {"HorizontalPodAutoscaler", "ScaledObject"}
        and item["spec"]["scaleTargetRef"]["name"] == name
    ]


def test_the_replica_count_is_not_configurable() -> None:
    result = _render_unchecked("--set", "notificationsWorker.replicaCount=2")

    assert result.returncode != 0
    assert "replicaCount" in result.stderr


def test_scheduler_logs_in_as_the_cross_tenant_worker_role() -> None:
    resources = _render()
    pod, container = _pod(resources)
    env = _env(container)

    # ue_app is bound by row level security and would scan zero schedules.
    assert env["DATABASE_URL_FILE"] == f"{SECRET_DIR}university-connections/{KEY}"
    assert "DATABASE_URL" not in env
    projected = _projected(pod, "university-connections")
    assert KEY in projected
    assert not projected & {
        "database-url",
        "migration-database-url",
        "redis-gateway-url",
        "redis-revocation-url",
    }
    for other in ("backend", "outbox-worker"):
        (deployment,) = _of_component(resources, "Deployment", other)
        other_pod = deployment["spec"]["template"]["spec"]
        assert KEY not in _projected(other_pod, "university-connections")


@pytest.mark.parametrize(
    "reused", ["database-url", "migration-database-url", "rate-limit-storage-uri"]
)
def test_scheduler_login_key_cannot_reuse_another_connection(reused: str) -> None:
    result = _render_unchecked(
        "--set-string", f"connections.notificationsDatabaseURLKey={reused}"
    )

    assert result.returncode != 0
    assert (
        "connections.notificationsDatabaseURLKey must use a dedicated" in result.stderr
    )


@pytest.mark.parametrize("enabled", [True, False])
def test_deployment_contract_requires_the_login_only_when_enabled(
    enabled: bool,
) -> None:
    resources = _render(
        "--set",
        "deploymentContract.enabled=true",
        "--set",
        f"notificationsWorker.enabled={str(enabled).lower()}",
    )
    (contract,) = _of_component(resources, "ConfigMap", "deployment-contract")
    keys = json.loads(contract["data"]["connection-secret-keys.json"])

    assert (KEY in keys) is enabled


def test_disabled_scheduler_renders_no_workload_or_policy() -> None:
    resources = _render("--set", "notificationsWorker.enabled=false")

    assert not _of_component(resources, "Deployment")
    assert not _policies(resources)


def test_scheduler_pod_is_hardened_like_the_other_workers() -> None:
    resources = _render()
    pod, container = _pod(resources)

    assert container["command"] == ["python", "-m", "app.workers.notifications"]
    (backend,) = _of_component(resources, "Deployment", "backend")
    assert (
        container["image"]
        == backend["spec"]["template"]["spec"]["containers"][0]["image"]
    )
    assert pod["serviceAccountName"] == f"{RELEASE}-{COMPONENT}"
    accounts = _of_component(resources, "ServiceAccount")
    assert [item["metadata"]["name"] for item in accounts] == [f"{RELEASE}-{COMPONENT}"]
    assert pod["automountServiceAccountToken"] is False
    assert pod["enableServiceLinks"] is False
    assert pod["securityContext"] == {
        "runAsNonRoot": True,
        "runAsUser": 10001,
        "runAsGroup": 10001,
        "fsGroup": 10001,
        "seccompProfile": {"type": "RuntimeDefault"},
    }
    assert container["securityContext"] == {
        "allowPrivilegeEscalation": False,
        "readOnlyRootFilesystem": True,
        "capabilities": {"drop": ["ALL"]},
    }
    assert set(container["resources"]) == {"requests", "limits"}
    for bound in container["resources"].values():
        assert set(bound) == {"cpu", "memory"}


class _Health(http.server.BaseHTTPRequestHandler):
    payload: ClassVar[dict[str, Any]] = {}

    def do_GET(self) -> None:
        body = json.dumps(self.payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args: object) -> None:
        return None


@pytest.fixture
def health_port() -> Iterator[int]:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Health)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_address[1]
    finally:
        server.shutdown()
        server.server_close()


async def _probe(container: dict[str, Any], probe: str, port: int) -> int:
    command = container[probe]["exec"]["command"]
    assert command[:2] == ["python", "-c"]
    assert "http://127.0.0.1:9101/healthz" in command[2]
    script = command[2].replace("127.0.0.1:9101", f"127.0.0.1:{port}")
    returncode, _stderr = await _python("-c", script)
    return returncode


@pytest.mark.parametrize(
    ("probe", "field"),
    [("livenessProbe", "last_run"), ("readinessProbe", "last_success")],
)
async def test_probes_follow_the_scan_heartbeat(
    health_port: int, probe: str, field: str
) -> None:
    _pod_spec, container = _pod(_render())
    longest_backoff_seconds = 300

    _Health.payload = {field: time.time() - longest_backoff_seconds - 60}
    assert await _probe(container, probe, health_port) == 0, "a backoff is healthy"
    _Health.payload = {field: time.time() - 3600}
    assert await _probe(container, probe, health_port) != 0, "a stalled loop is not"
    _Health.payload = {field: None}
    assert await _probe(container, probe, health_port) != 0


async def test_startup_probe_waits_for_the_monitoring_listener(
    health_port: int,
) -> None:
    _pod_spec, container = _pod(_render())

    assert await _probe(container, "startupProbe", health_port) == 0
    env = _env(container)
    assert env["NOTIFICATIONS_WORKER_METRICS_HOST"] == str(ipaddress.IPv4Address(0))
    assert env["NOTIFICATIONS_WORKER_METRICS_PORT"] == "9101"


def _port(number: int, protocol: str = "TCP") -> dict[str, Any]:
    return {"protocol": protocol, "port": number}


def _named(name: str) -> dict[str, Any]:
    return {"podSelector": {"matchLabels": {"app.kubernetes.io/name": name}}}


def _peer(selectors: dict[str, dict[str, str]]) -> dict[str, Any]:
    return {
        kind: {"matchLabels": selectors[kind]}
        for kind in ("namespaceSelector", "podSelector")
    }


def test_scheduler_network_is_postgres_telemetry_dns_and_prometheus_only() -> None:
    resources = _render()
    (policy,) = _policies(resources)
    spec = policy["spec"]
    labels = _deployment(resources)["spec"]["template"]["metadata"]["labels"]

    assert spec["podSelector"]["matchLabels"].items() <= labels.items()
    assert spec["policyTypes"] == ["Ingress", "Egress"]
    values = yaml.safe_load(
        (ROOT / "charts" / "university-ecosystem" / "values.yaml").read_text(
            encoding="utf-8"
        )
    )["networkPolicy"]
    # Who may be reached matters as much as the port: a database rule that
    # selects no database leaves the worker without one.
    assert spec["ingress"] == [
        {"from": [_peer(values["prometheus"])], "ports": [_port(9101)]}
    ]
    assert spec["egress"] == [
        {"to": [_named("postgresql")], "ports": [_port(5432)]},
        {"to": [_named("otel-collector")], "ports": [_port(4317)]},
        {"to": [_peer(values["dns"])], "ports": [_port(53, "UDP"), _port(53)]},
    ]
    assert not [name for name in labels if name.endswith("-client")]


def test_operator_env_cannot_override_chart_managed_variables() -> None:
    managed = (
        "DATABASE_URL",
        "database_url",
        "DATABASE_URL_FILE",
        "APP_PROCESS_ROLE",
        "REVOCATION_REDIS_URL",
        "SECRET_KEY",
        "CAMPUS_TIMEZONE",
        "MVP_TENANT_ID",
        "NOTIFICATIONS_WORKER_METRICS_PORT",
        "cache_backend",
    )
    overrides = [
        argument
        for name in managed
        for argument in ("--set-string", f"notificationsWorker.env.{name}=untrusted")
    ]
    # Only development accepts inline values at all.
    result = _render_unchecked(
        *overrides,
        "--set-string",
        "notificationsWorker.env.NOTIFICATIONS_SCHEDULER_POLL_SECONDS=60",
    )
    assert result.returncode == 0, result.stderr
    resources = [item for item in yaml.safe_load_all(result.stdout) if item]
    _pod_spec, container = _pod(resources)
    env = _env(container)

    assert env["NOTIFICATIONS_SCHEDULER_POLL_SECONDS"] == "60"
    assert "untrusted" not in env.values()
    assert env["APP_PROCESS_ROLE"] == "notifications-worker"
    assert env["REVOCATION_REDIS_ACCESS_ENABLED"] == "false"


def test_scheduler_reads_lesson_times_in_the_campus_zone_of_the_release() -> None:
    zoned = _render("--set-string", "backend.config.campusTimezone=Europe/Moscow")
    _pod_spec, container = _pod(zoned)
    assert _env(container)["CAMPUS_TIMEZONE"] == "Europe/Moscow"

    _pod_spec, default_container = _pod(_render())
    assert "CAMPUS_TIMEZONE" not in _env(default_container)


@pytest.mark.parametrize("environment", ["staging", "production"])
async def test_release_environments_reject_inline_scheduler_env(
    environment: str,
) -> None:
    helm, *arguments = _existing_secret_command(
        environment,
        "--set-string",
        "notificationsWorker.env.SMTP_PASSWORD=exposed-worker-value",
    )
    process = await asyncio.create_subprocess_exec(
        helm,
        *arguments,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=120)

    assert process.returncode != 0
    message = stderr.decode("utf-8", errors="replace")
    assert "must be empty in staging/production" in message


def _secret_text(key: str) -> str:
    if key == KEY:
        return "postgresql+asyncpg://ue_worker:x@postgres:5432/university"
    if key == "rate-limit-storage-uri":
        return "redis://:x@redis:6379/1"
    if "kek" in key:
        return "kid1:" + Fernet.generate_key().decode().rstrip("=")
    return "0123456789abcdef" * 4


@pytest.mark.parametrize("environment", ["staging", "production"])
async def test_rendered_environment_satisfies_the_worker_settings(
    environment: str, tmp_path: Path
) -> None:
    """The pod would otherwise restart forever on a settings validation error."""
    pod, container = _pod(_render())
    env = _env(container)
    env["ENVIRONMENT"] = environment
    for name, value in list(env.items()):
        if not value.startswith(SECRET_DIR):
            continue
        secret, key = value.removeprefix(SECRET_DIR).split("/")
        assert key in _projected(pod, secret), f"{name} is not mounted"
        target = tmp_path / key
        target.write_text(_secret_text(key), encoding="utf-8")
        env[name] = str(target)
    inherited = {
        name: value
        for name, value in os.environ.items()
        if name.upper() in {"PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE"}
    }

    returncode, stderr = await _python(
        "-c",
        "import app.workers.notifications",
        # An empty ENV_FILE_PATH keeps a developer's .env out of the check.
        env={**inherited, **env, "ENV_FILE_PATH": "", "PYTHONPATH": str(ROOT)},
    )

    assert returncode == 0, stderr[-2000:]


def test_kind_stand_provides_the_worker_login_and_database_path() -> None:
    script = (ROOT / "deploy" / "kind" / "ue-kind.sh").read_text(encoding="utf-8")
    assert re.search(
        r"postgresql\+asyncpg://ue_worker:\$\{worker\}@postgres:5432/university\""
        rf" > \"\$\{{dir\}}/connections/{KEY}\"",
        script,
    )
    documents = yaml.safe_load_all(
        (ROOT / "deploy" / "kind" / "deps" / "10-postgres.yaml").read_text(
            encoding="utf-8"
        )
    )
    (policy,) = [
        item
        for item in documents
        if item and item["metadata"]["name"] == "ue-kind-postgres-clients"
    ]
    (expression,) = policy["spec"]["ingress"][0]["from"][0]["podSelector"][
        "matchExpressions"
    ]
    assert COMPONENT in expression["values"]


def test_mutual_tls_proof_leaves_the_scheduler_out_like_the_outbox_worker() -> None:
    script = (ROOT / "scripts" / "kind" / "internal_mtls_proof.sh").read_text(
        encoding="utf-8"
    )

    assert "outboxWorker:\n  enabled: false\n" in script
    assert "notificationsWorker:\n  enabled: false\n" in script
