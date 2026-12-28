"""Every workload that starts the Python application accepts its own environment.

The chart writes each pod's environment by hand, so a setting that the
application requires outside development can be missing from one workload and
only show as a pod that never starts. These contracts render the chart for
staging and production, give every projected Secret file a synthetic value and
run the workload's own startup, in a separate interpreter, up to the first use
of a database or broker.

A container that runs the backend image and has no probe here fails the test.
"""

from __future__ import annotations

import asyncio
import base64
import os
import secrets
import sys
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import yaml
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from tests.test_helm_mvp_tenant_contract import _PRODUCTION_OVERRIDES
from tests.test_helm_staging_contract import (
    CHART,
    MFA_TOTP_ACTIVE_KEY_ID,
    _render_staging,
)

ROOT = Path(__file__).resolve().parents[1]
RELEASE = "settings"
BACKEND_IMAGE = "ghcr.io/example/university/backend@"
SECRET_DIR = "/run/secrets/"
ENVIRONMENTS = ("staging", "production")
# The chart of this branch renders no mail settings, and the API does not start
# in staging or production without them. They arrive with
# topic/v11-platform-all (values smtp.*, whose staging arguments name a server):
# from then on nothing is supplied here and a missing setting fails the probe.
CHART_DECLARES_MAIL = "smtp" in yaml.safe_load(
    (CHART / "values.yaml").read_text(encoding="utf-8")
)
_MAIL_UNTIL_THE_CHART_HAS_IT = {
    "SMTP_HOST": "smtp.staging.internal",
    "SMTP_PORT": "587",
    "SMTP_SECURITY": "starttls",
    "MAIL_FROM": "no-reply@university.staging.example.org",
}
# Workloads that the release does not turn on by itself.
OPTIONAL_WORKLOADS = (
    "--set",
    "backup.enabled=true",
    "--set-string",
    "backup.minioEndpoint=https://minio.staging.internal",
)

_PREAMBLE = """
import asyncio

class ResourcesReached(BaseException):
    pass

async def stop(*args, **kwargs):
    raise ResourcesReached

def run_until_resources(start):
    reached = False
    try:
        asyncio.run(start())
    except* ResourcesReached:
        reached = True
    if not reached:
        raise SystemExit("the startup never reached its first resource")
"""
# gunicorn imports the application, its worker class reads the mutual TLS
# settings, and the lifespan runs its checks before it opens anything.
_API = """
import os
import app.core.lifespan as lifecycle
import app.main as main
from app.server.internal_mtls import load_internal_http_mtls

load_internal_http_mtls(os.environ)
main.app.build_middleware_stack()
lifecycle._startup_database_and_di = stop

async def start():
    async with main.app.router.lifespan_context(main.app):
        pass

run_until_resources(start)
"""
_OUTBOX = """
import app.core.database as database
import app.workers.outbox as worker

database.wait_db = stop
run_until_resources(worker.main)
"""
_NOTIFICATIONS = """
import app.workers.notifications as worker

async def no_server(*args, **kwargs):
    return None

worker.start_worker_monitoring_server = no_server
worker.wait_db = stop
run_until_resources(worker.main)
"""
# alembic/env.py loads the migration view of the settings and the models.
_ALEMBIC = """
import app.models
from app.core.migration_settings import load_migration_settings

assert load_migration_settings().source == "configured"
"""
_MAINTENANCE = """
import app.services.partition_manager as manager

manager.ensure_partitions_exist = stop
run_until_resources(manager.run_maintenance)
"""
# (kind, component, container) -> (what its command must run, startup probes)
PYTHON_WORKLOADS: dict[tuple[str, str, str], tuple[str, tuple[str, ...]]] = {
    ("Deployment", "backend", "backend"): ("gunicorn app.main:app", (_API,)),
    ("Deployment", "outbox-worker", "outbox-worker"): (
        "python -m app.workers.outbox",
        (_OUTBOX,),
    ),
    ("Deployment", "notifications-worker", "notifications-worker"): (
        "python -m app.workers.notifications",
        (_NOTIFICATIONS,),
    ),
    ("Job", "migration", "migrate"): (
        "alembic upgrade head && python -m app.services.partition_manager",
        (_ALEMBIC, _MAINTENANCE),
    ),
    ("CronJob", "partition-maintenance", "partition-maintenance"): (
        "python -m app.services.partition_manager",
        (_MAINTENANCE,),
    ),
}
_API_WORKLOAD = ("Deployment", "backend", "backend")
_OUTBOX_WORKLOAD = ("Deployment", "outbox-worker", "outbox-worker")
# Runs the backend image as a bare interpreter: -I -S, nothing of the
# application is importable, so no setting applies to it.
ISOLATED_CONTAINER = "redis-exporter-password-file"

_RSA_KEY = (
    rsa.generate_private_key(public_exponent=65537, key_size=2048)
    .private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    .decode()
)


def _key32() -> str:
    return base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("=")


def _database_url(login: str) -> str:
    return (
        f"postgresql+asyncpg://{login}:{secrets.token_hex(8)}@postgres:5432/university"
    )


def _redis_url(host: str) -> str:
    return f"redis://:{secrets.token_hex(8)}@{host}:6379/0"


def _secret_value(key: str) -> str:
    """A synthetic value of the shape the application expects for a Secret key."""
    values = {
        "database-url": _database_url("ue_app"),
        "migration-database-url": _database_url("ue_migrator"),
        "notifications-database-url": _database_url("ue_worker"),
        "redis-backend-url": _redis_url("redis"),
        "redis-revocation-url": _redis_url("revocation-redis"),
        "rate-limit-storage-uri": _redis_url("rate-redis"),
        "nats-url": "nats://nats:4222",
        "jwt-rsa-private-key": _RSA_KEY,
        "mfa-totp-encryption-keys": (
            f"{MFA_TOTP_ACTIVE_KEY_ID}:{Fernet.generate_key().decode()}"
        ),
        "mfa-email-otp-hmac-keys": f"otp1:{_key32()}",
        "mfa-email-otp-active-hmac-key-id": "otp1",
        "mfa-email-delivery-keks": f"kek1:{_key32()}",
        "mfa-email-delivery-active-kek-id": "kek1",
        "mfa-trusted-device-hmac-keys": f"trusted1:{_key32()}",
        "mfa-trusted-device-active-hmac-key-id": "trusted1",
        "cwv-manual-tester-user-ids": ",".join(str(uuid.uuid4()) for _ in range(25)),
    }
    return values.get(key, secrets.token_hex(32))


def _render(environment: str, *extra: str) -> list[dict[str, Any]]:
    """The chart as deploy-helm.sh renders that environment."""
    release = (
        (*_PRODUCTION_OVERRIDES, "--set", "cwv.rumEnabled=false")
        if environment == "production"
        else ()
    )
    return _render_staging(
        "--set-string",
        f"global.environment={environment}",
        *release,
        *OPTIONAL_WORKLOADS,
        *extra,
        release_name=RELEASE,
    )


def _pod_spec(resource: dict[str, Any]) -> dict[str, Any] | None:
    spec = resource.get("spec", {})
    if resource["kind"] == "CronJob":
        spec = spec["jobTemplate"]["spec"]
    if resource["kind"] == "Pod":
        return spec
    return spec.get("template", {}).get("spec")


def _python_containers(
    resources: list[dict[str, Any]],
) -> Iterator[tuple[tuple[str, str, str], dict[str, Any], dict[str, Any]]]:
    for resource in resources:
        pod = _pod_spec(resource)
        if pod is None:
            continue
        labels = resource["metadata"].get("labels", {})
        component = labels.get("app.kubernetes.io/component", "")
        for container in (*pod.get("initContainers", []), *pod["containers"]):
            if container["image"].startswith(BACKEND_IMAGE):
                yield (resource["kind"], component, container["name"]), pod, container


def _workloads(
    resources: list[dict[str, Any]],
) -> dict[tuple[str, str, str], tuple[dict[str, Any], dict[str, Any]]]:
    found: dict[tuple[str, str, str], tuple[dict[str, Any], dict[str, Any]]] = {}
    for key, pod, container in _python_containers(resources):
        if key[2] == ISOLATED_CONTAINER:
            argv = [*container.get("command", []), *container.get("args", [])]
            assert argv[:3] == ["python", "-I", "-S"], key
            continue
        assert key not in found, key
        found[key] = (pod, container)
    return found


def _environment(
    pod: dict[str, Any], container: dict[str, Any], directory: Path
) -> dict[str, str]:
    """The container's environment with each projected Secret file on disk."""
    assert not container.get("envFrom"), "read envFrom here before using it"
    mounted: set[str] = set()
    volumes = {volume["name"]: volume for volume in pod.get("volumes", [])}
    for mount in container.get("volumeMounts", []):
        secret = volumes[mount["name"]].get("secret")
        if secret is None:
            continue
        for item in secret["items"]:
            mounted.add(f"{mount['mountPath'].rstrip('/')}/{item['path']}")

    env: dict[str, str] = {}
    for entry in container.get("env", []):
        name, value = entry["name"], entry["value"]
        if value.startswith(SECRET_DIR):
            assert value in mounted, f"{name} names a file the pod does not mount"
            path = directory / value.removeprefix(SECRET_DIR)
            path.parent.mkdir(parents=True, exist_ok=True)
            if not path.exists():
                path.write_text(_secret_value(path.name), encoding="utf-8")
            value = str(path)
        env[name] = value
    return env


async def _start(probe: str, env: dict[str, str]) -> tuple[int, str]:
    inherited = {
        name: value
        for name, value in os.environ.items()
        if name.upper() in {"PATH", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE"}
    }
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        _PREAMBLE + probe,
        cwd=ROOT,
        env={**inherited, **env, "ENV_FILE_PATH": "", "PYTHONPATH": str(ROOT)},
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
    )
    _stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=180)
    assert process.returncode is not None
    return process.returncode, stderr.decode("utf-8", errors="replace")


def _start_environment(
    key: tuple[str, str, str], environment: str, directory: Path
) -> dict[str, str]:
    pod, container = _workloads(_render(environment))[key]
    env = _environment(pod, container, directory)
    assert env["ENVIRONMENT"] == environment
    if key == _API_WORKLOAD and not CHART_DECLARES_MAIL:
        env = {**_MAIL_UNTIL_THE_CHART_HAS_IT, **env}
    return env


@pytest.mark.parametrize("environment", ENVIRONMENTS)
def test_every_python_workload_has_a_startup_probe(environment: str) -> None:
    found = _workloads(_render(environment))

    assert set(found) == set(PYTHON_WORKLOADS)
    for key, (_pod, container) in found.items():
        command = " ".join([*container.get("command", []), *container.get("args", [])])
        assert PYTHON_WORKLOADS[key][0] in command, key


@pytest.mark.parametrize("environment", ENVIRONMENTS)
@pytest.mark.parametrize("key", sorted(PYTHON_WORKLOADS), ids="/".join)
async def test_workload_starts_with_the_rendered_environment(
    key: tuple[str, str, str], environment: str, tmp_path: Path
) -> None:
    env = _start_environment(key, environment, tmp_path)

    for probe in PYTHON_WORKLOADS[key][1]:
        status, stderr = await _start(probe, env)

        assert status == 0, stderr[-4000:]


async def test_a_probe_reports_a_missing_setting(tmp_path: Path) -> None:
    env = _start_environment(_OUTBOX_WORKLOAD, "staging", tmp_path)
    del env["INTERNAL_AUTH_TOKEN_FILE"]

    status, stderr = await _start(_OUTBOX, env)

    assert status != 0
    assert "INTERNAL_AUTH_TOKEN must be configured" in stderr


def test_mail_is_supplied_only_while_the_chart_cannot_render_it() -> None:
    templates = "".join(
        path.read_text(encoding="utf-8")
        for path in (CHART / "templates").iterdir()
        if path.is_file()
    )

    assert ("SMTP_HOST" in templates) is CHART_DECLARES_MAIL


def test_the_outbox_worker_reads_the_internal_token_the_api_reads() -> None:
    # An operator env map is accepted in development only.
    found = _workloads(
        _render_staging(
            "--set-string",
            "global.environment=development",
            "--set-string",
            "outboxWorker.env.INTERNAL_AUTH_TOKEN=inline",
            "--set-string",
            "outboxWorker.env.INTERNAL_AUTH_TOKEN_FILE=/tmp/other",
            release_name=RELEASE,
        )
    )
    env = {
        key: {entry["name"]: entry["value"] for entry in found[key][1]["env"]}
        for key in (_API_WORKLOAD, _OUTBOX_WORKLOAD)
    }
    names = [entry["name"] for entry in found[_OUTBOX_WORKLOAD][1]["env"]]

    assert len(names) == len(set(names))
    assert "INTERNAL_AUTH_TOKEN" not in env[_OUTBOX_WORKLOAD]
    assert (
        env[_OUTBOX_WORKLOAD]["INTERNAL_AUTH_TOKEN_FILE"]
        == env[_API_WORKLOAD]["INTERNAL_AUTH_TOKEN_FILE"]
    )
